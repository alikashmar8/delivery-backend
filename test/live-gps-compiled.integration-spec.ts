import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, it } from 'vitest';

const load = createRequire(__filename);
const { gpsFixture } = load('../../e2e-harness/live-gps-fixture.cjs');

describe('Live GPS through the compiled API, PostGIS, Redis and WebSockets', () => {
  let f: Awaited<ReturnType<typeof gpsFixture>>;
  beforeAll(async () => {
    f = await gpsFixture();
  });
  afterAll(async () => {
    await f?.close();
  });

  it('requires an eligible current driver and rejects stale, malformed and unauthorized fixes', async () => {
    const created = await f.createDelivery();
    const assigned = await f.assign(created, 'foreign');
    await f.report(assigned, 'foreign', {}, 403);
    const unassigned = await f.transition(
      assigned,
      'CREATED',
      'Driver unavailable',
    );
    const reassigned = await f.assign(unassigned, 'member');
    const journey = await f.startJourney(reassigned, 'member');
    await f.report(journey, undefined, {}, 401);
    await f.report(journey, 'foreign', {}, 403);
    await f.report(journey, 'member', { accuracy: 120 }, 400);
    await f.report(journey, 'member', { latitude: '33.9' }, 400);
    await f.report(journey, 'member', { capturedAt: Date.now() - 16_000 }, 400);
    await f.report(journey, 'member', { capturedAt: Date.now() + 8_000 }, 400);
    await f.report(
      journey,
      'member',
      { expectedVersion: assigned.version },
      409,
    );
    await f.report(journey, 'member', { capturedAt: Date.now() - 5_000 }, 400);
    await f.report(journey, 'member');
    await f.transition(journey, 'CANCELLED', 'operational');
    await f.report(journey, 'member', {}, 403);
  });

  it('scopes snapshots to senders and dispatch, handles expiry, restores on reconnect and revokes on cancellation', async () => {
    const job = await f.startJourney(
      await f.assign(await f.createDelivery(), 'foreign'),
      'foreign',
    );
    const scope = { deliveryId: job.id };
    const opsScope = { take: 20, skip: 0 };
    await f.subscribe('recipient', scope).closed(4003);
    await f.subscribe('member', scope).closed(4003);
    await f.subscribe('support', opsScope).closed(4003);
    await f.subscribe('admin', { take: 101, skip: 0 }).closed(1008);
    await f.subscribe('sender', scope, 'http://untrusted.example').closed(1006);
    const sender = f.subscribe('sender', scope);
    const admin = f.subscribe('admin', opsScope);
    const item = (message: any) =>
      message.type === 'snapshot' &&
      message.items.find((row: any) => row.id === job.id);
    const atState = (state: string) => (message: any) =>
      item(message)?.state === state;
    assert.ok(item(await sender.next(atState('unavailable'))));
    assert.ok(item(await admin.next(atState('unavailable'))));
    await Promise.all([
      f.report(job, 'foreign'),
      f.report(job, 'foreign', { latitude: 33.88 }),
    ]);
    const fresh = item(await sender.next(atState('fresh')));
    assert.ok(fresh.position);
    assert.equal(fresh.driverId, undefined);
    assert.ok(item(await admin.next(atState('fresh'))).driverId);
    sender.close();
    const recovered = f.subscribe('sender', scope);
    assert.deepEqual(
      item(await recovered.next(atState('fresh'))).position,
      fresh.position,
    );
    const { token } = await f.post(
      '/deliveries/' + job.id + '/tracking',
      f.tokens.sender,
      {
        action: 'rotate',
        expectedVersion: 0,
      },
    );
    const publicStatus = await f.call('/track/' + token);
    assert.deepEqual(Object.keys(publicStatus).sort(), [
      'items',
      'skip',
      'status',
      'take',
    ]);
    assert.equal(publicStatus.status, 'IN_TRANSIT');
    const stale = item(await recovered.next(atState('stale'), 31_000));
    assert.equal(stale.position, null);
    assert.equal(stale.updatedAt, fresh.updatedAt);
    await f.report(job, 'foreign', { latitude: 33.912345 });
    assert.equal(
      item(await recovered.next(atState('fresh'))).position.latitude,
      33.912345,
    );
    const before = Date.now();
    await f.transition(job, 'CANCELLED', 'operational');
    await recovered.next(
      (message: any) => message.type === 'clear' && message.id === job.id,
    );
    assert.equal(
      item(
        await recovered.next(
          (message: any) => item(message)?.status === 'CANCELLED',
        ),
      ).position,
      null,
    );
    await admin.next(
      (message: any) => message.type === 'snapshot' && !item(message),
    );
    assert.ok(Date.now() - before < 2_500);
    assert.equal(f.logs().includes('33.912345'), false);
    assert.equal(f.logs().includes(f.tokens.sender), false);
  }, 40_000);

  it('keeps business locations scoped to active members and a live business', async () => {
    const business = await f.post(
      '/businesses',
      f.tokens.admin,
      {
        ownerUserId: f.users.sender.id,
        name: 'GPS fixture business',
        slug: 'gps-fixture-business',
        contactPhone: f.users.sender.phone,
      },
      201,
    );
    const job = await f.startJourney(
      await f.assign(await f.createDelivery(business.id), 'member'),
      'member',
    );
    await f.db.query(
      `INSERT INTO business_members ("businessId", "userId", role, status) VALUES ($1,$2,'operator','active')`,
      [business.id, f.users.foreign.id],
    );
    const scope = { deliveryId: job.id };
    const member = f.subscribe('foreign', scope);
    await member.next((message: any) => message.type === 'snapshot');
    await f.report(job, 'member');
    await member.next((message: any) => message.items?.[0]?.state === 'fresh');
    await f.db.query(
      `UPDATE businesses SET status = 'suspended' WHERE id = $1`,
      [business.id],
    );
    await f.subscribe('sender', scope).closed(4003);
    await f.subscribe('foreign', scope).closed(4003);
    await member.closed(4003, 12_000);
  });

  it('withdraws the live marker at the physical handover and completed cash boundary', async () => {
    let job = await f.startJourney(
      await f.assign(await f.createDelivery(), 'foreign'),
      'foreign',
    );
    job = await f.act(job, 'foreign', 'ARRIVED');
    const socket = f.subscribe('sender', { deliveryId: job.id });
    await socket.next(
      (message: any) => message.items?.[0]?.status === 'ARRIVED',
    );
    await f.report(job, 'foreign');
    await socket.next((message: any) => message.items?.[0]?.state === 'fresh');
    const completed = await f.finishJourney(job, 'foreign');
    assert.equal(completed.status, 'COMPLETED');
    await socket.next((message: any) => message.type === 'clear');
    const snapshot = await socket.next(
      (message: any) => message.items?.[0]?.status === 'COMPLETED',
    );
    assert.equal(snapshot.items[0].position, null);
    await f.report(completed, 'foreign', {}, 403);
  });
});
