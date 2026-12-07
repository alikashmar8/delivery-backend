import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, it } from 'vitest';

const load = createRequire(__filename);
const { gpsFixture } = load('../../e2e-harness/live-gps-fixture.cjs');

type Sent = {
  token: string;
  title: string;
  body: string;
  data: Record<string, string>;
};

// ADR-48: delivery push notifications through the compiled API to a local FCM stand-in.
describe('Push notifications through the compiled API and an FCM stand-in', () => {
  let f: Awaited<ReturnType<typeof gpsFixture>>;
  let fcm: Server;
  const sent: Sent[] = [];
  const stale = new Set(['stale-token']);
  let assertionValid = true;
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dir = mkdtempSync(join(tmpdir(), 'adr48-'));

  beforeAll(async () => {
    fcm = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/token') {
          const assertion = new URLSearchParams(body).get('assertion') ?? '';
          const [head, claims, signature] = assertion.split('.');
          assertionValid &&= createVerify('RSA-SHA256')
            .update(`${head}.${claims}`)
            .verify(keys.publicKey, Buffer.from(signature, 'base64url'));
          return res.end(
            JSON.stringify({ access_token: 'fcm-access', expires_in: 3600 }),
          );
        }
        assert.equal(req.headers.authorization, 'Bearer fcm-access');
        assert.equal(req.url, '/v1/projects/delivery-test/messages:send');
        const { message } = JSON.parse(body);
        if (stale.has(message.token)) {
          res.statusCode = 404;
          return res.end('{}');
        }
        sent.push({
          token: message.token,
          ...message.notification,
          data: message.data,
        });
        res.end('{"name":"projects/delivery-test/messages/1"}');
      });
    });
    await new Promise<void>((resolve) => fcm.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(fcm.address() as { port: number }).port}`;
    const account = join(dir, 'service-account.json');
    writeFileSync(
      account,
      JSON.stringify({
        project_id: 'delivery-test',
        client_email: 'push@delivery-test.iam.gserviceaccount.com',
        private_key: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
        token_uri: `${base}/token`,
      }),
      { mode: 0o600 },
    );
    process.env.FCM_SERVICE_ACCOUNT_FILE = account;
    process.env.FCM_BASE_URL = base;
    f = await gpsFixture();
  });
  afterAll(async () => {
    await f?.close();
    fcm?.close();
    rmSync(dir, { recursive: true, force: true });
    delete process.env.FCM_SERVICE_ACCOUNT_FILE;
    delete process.env.FCM_BASE_URL;
  });

  const register = (token: string, app: string, user?: string, status = 204) =>
    f.call('/push-devices', {
      method: 'POST',
      token: user ? f.tokens[user] : undefined,
      body: { token, app },
      status,
    });
  async function waitFor(count: number) {
    for (let i = 0; i < 100 && sent.length < count; i++) await delay(100);
    assert.equal(sent.length, count, JSON.stringify(sent));
  }

  it('registers devices for signed-in users with valid tokens only', async () => {
    await register('cust-token', 'customer', undefined, 401);
    await register('bad token!', 'customer', 'sender', 400);
    await register('cust-token', 'admin', 'sender', 400);
    await register('cust-token', 'customer', 'sender');
    await register('cust-token', 'customer', 'sender');
    await register('stale-token', 'customer', 'sender');
    await register('member-token', 'driver', 'member');
    await register('foreign-token', 'driver', 'foreign');
    const rows = await f.db.query(
      `SELECT token, app FROM push_devices ORDER BY token`,
    );
    assert.equal(rows.length, 4);
  });

  it('notifies the driver and customer on assignment and the driver on removal', async () => {
    const job = await f.createDelivery();
    const assigned = await f.assign(job, 'member');
    await waitFor(2);
    assert.ok(assertionValid);
    const byToken = Object.fromEntries(sent.map((m) => [m.token, m]));
    assert.equal(byToken['member-token'].title, 'New delivery assigned');
    assert.equal(byToken['cust-token'].title, 'A driver is assigned');
    assert.equal(byToken['cust-token'].body, job.trackingCode);
    assert.deepEqual(byToken['cust-token'].data, {
      deliveryId: job.id,
      status: 'ASSIGNED',
    });
    assert.equal(
      sent.some((m) => m.token === 'foreign-token'),
      false,
    );
    // FCM rejected the stale token, so it is forgotten.
    assert.deepEqual(
      await f.db.query(
        `SELECT token FROM push_devices WHERE token = 'stale-token'`,
      ),
      [],
    );

    await f.db.query(`UPDATE users SET locale = 'ar' WHERE id = $1`, [
      f.users.sender.id,
    ]);
    sent.length = 0;
    const unassigned = await f.transition(
      assigned,
      'CREATED',
      'Driver unavailable',
    );
    await waitFor(1);
    assert.deepEqual(
      sent.map((m) => [m.token, m.title]),
      [['member-token', 'A delivery was removed from your queue']],
    );

    sent.length = 0;
    const reassigned = await f.assign(unassigned, 'member');
    await waitFor(2);
    assert.equal(
      sent.find((m) => m.token === 'cust-token')!.title,
      'تم تعيين سائق',
    );
    sent.length = 0;
    // ACCEPTED is driver-only; the customer hears about pickup and the trip.
    await f.startJourney(reassigned, 'member');
    await waitFor(2);
    assert.deepEqual(
      sent.map((m) => m.data.status),
      ['PICKED_UP', 'IN_TRANSIT'],
    );
    assert.ok(sent.every((m) => m.token === 'cust-token'));
  });

  it('stops notifications for a device only for its own user', async () => {
    await f.call('/push-devices/unregister', {
      method: 'POST',
      token: f.tokens.foreign,
      body: { token: 'cust-token' },
      status: 204,
    });
    assert.equal(
      (
        await f.db.query(
          `SELECT 1 FROM push_devices WHERE token = 'cust-token'`,
        )
      ).length,
      1,
    );
    await f.call('/push-devices/unregister', {
      method: 'POST',
      token: f.tokens.sender,
      body: { token: 'cust-token' },
      status: 204,
    });
    assert.equal(
      (
        await f.db.query(
          `SELECT 1 FROM push_devices WHERE token = 'cust-token'`,
        )
      ).length,
      0,
    );
  });
});
