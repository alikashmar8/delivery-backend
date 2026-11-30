import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const { start } = createRequire(__filename)(
  '../../e2e-harness/p01-fixture.cjs',
);
type RecordedSms = {
  to: string;
  body: string;
  validity: string;
  sid: string;
  status: number | 'disconnect';
};

describe('Compiled OTP and tracking SMS with PostGIS, Redis, BullMQ and a local provider HTTP boundary', () => {
  let f: Awaited<ReturnType<typeof start>>;
  const messages = () => f.messages as RecordedSms[];
  beforeAll(async () => {
    f = await start(0, { twilio: true });
  });
  afterAll(async () => {
    await f?.close();
  });

  async function status(path: string, expected: string) {
    for (let i = 0; i < 75; i++) {
      const response = await f.call(path, 'GET', undefined, f.tokens.admin);
      expect(response.status).toBe(200);
      if (response.body.status === expected) return response.body;
      await delay(250);
    }
    throw new Error('Tracking SMS did not reach ' + expected);
  }

  it('submits one app registration code under concurrent requests and fails closed when the provider rejects', async () => {
    expect(await f.call('/health')).toMatchObject({
      status: 200,
      body: { details: { database: { status: 'up' } } },
    });
    expect((await f.call('/users/me')).status).toBe(401);
    expect(
      (await f.call('/users/me', 'GET', undefined, f.tokens.admin)).status,
    ).toBe(200);
    const phone = '+96171999697';
    const send = () => f.call('/auth/otp/send', 'POST', { phone });
    const responses = await Promise.all([send(), send(), send()]);
    expect(
      responses.map(({ status }: { status: number }) => status).sort(),
    ).toEqual([201, 429, 429]);
    const registration = messages().filter((message) => message.to === phone);
    expect(registration).toHaveLength(1);
    expect(registration[0]).toMatchObject({ validity: '240', status: 201 });
    const code = registration[0].body.match(/\d{6}/)![0];
    const payload = {
      phone,
      otpCode: code,
      displayName: 'Isolated new customer',
    };
    expect((await f.call('/auth/register', 'POST', payload)).status).toBe(201);
    expect(
      (await f.call('/auth/login/otp', 'POST', { phone, code })).status,
    ).toBe(401);
    const senderPhone = f.users.sender.phone;
    await f.call('/auth/otp/send', 'POST', { phone: senderPhone });
    const login = messages().find((message) => message.to === senderPhone)!;
    expect(
      (
        await f.call('/auth/login/otp', 'POST', {
          phone: senderPhone,
          code: login.body.match(/\d{6}/)![0],
        })
      ).status,
    ).toBe(200);
    const foreignPhone = f.users.foreign.phone;
    f.failTwilio(400);
    expect(
      (await f.call('/auth/otp/send', 'POST', { phone: foreignPhone })).status,
    ).toBe(503);
    const rejected = messages().find((message) => message.to === foreignPhone)!;
    expect(
      (
        await f.call('/auth/login/otp', 'POST', {
          phone: foreignPhone,
          code: rejected.body.match(/\d{6}/)![0],
        })
      ).status,
    ).toBe(401);
    const before = messages().length;
    expect(
      (await f.call('/auth/otp/send', 'POST', { phone: 'invalid' })).status,
    ).toBe(400);
    expect(
      (await f.call('/auth/otp/send', 'POST', { phone: '+96171999887' }))
        .status,
    ).toBe(503);
    expect(messages()).toHaveLength(before);
    expect(f.logs()).not.toContain(registration[0].body);
  });

  it('records consent under dispatch authority, sends once under competing requests and supports opt out after rotation', async () => {
    const job = await f.createDelivery();
    const path = '/deliveries/' + job.id + '/tracking-sms';
    const request = (suffix = '', body?: object, actor = f.tokens.admin) =>
      f.call(path + suffix, 'POST', body, actor);
    expect((await f.call(path)).status).toBe(401);
    expect(
      (await request('/consent', { reference: 'FORM-001' }, f.tokens.support))
        .status,
    ).toBe(403);
    expect(
      (await request('/consent', { reference: 'FORM-001' }, f.tokens.sender))
        .status,
    ).toBe(403);
    expect((await request()).status).toBe(409);
    expect(
      (await request('/consent', { reference: 'invalid reference' })).status,
    ).toBe(400);
    expect(
      (await request('/consent', { reference: 'FORM-001' })).body.status,
    ).toBe('ready');
    f.failTwilio(429);
    await f.pauseSms();
    try {
      const pair = await Promise.all([request(), request()]);
      expect(pair.map(({ status }: { status: number }) => status)).toEqual([
        200, 200,
      ]);
      await f.restartApi();
      expect((await status(path, 'pending')).messageSid).toBeNull();
    } finally {
      await f.resumeSms();
    }
    const sent = await status(path, 'submitted');
    const attempts = messages().filter(
      (message) =>
        message.to === f.users.recipient.phone &&
        message.body.includes('/track#'),
    );
    expect(attempts.map(({ status }) => status)).toEqual([429, 201]);
    expect(attempts[0].body).toBe(attempts[1].body);
    expect(sent.messageSid).toBe(attempts[1].sid);
    const token = attempts[1].body.match(/#([0-9a-f]{64})/)![1];
    const route = '/track/' + token;
    expect((await f.call(route)).body).toMatchObject({ status: 'CREATED' });
    expect(
      (
        await f.call(
          '/recipient-tracking/' + token,
          'GET',
          undefined,
          f.tokens.recipient,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await f.call(
          route + '/claim-code',
          'POST',
          undefined,
          f.tokens.recipient,
        )
      ).status,
    ).toBe(200);
    const proof = messages().findLast(
      (message) => message.to === f.users.recipient.phone,
    )!;
    expect(
      (
        await f.call(
          route + '/claim',
          'POST',
          { consent: true, code: proof.body.match(/\d{6}/)![0] },
          f.tokens.recipient,
        )
      ).status,
    ).toBe(200);
    const [stored] = await f.db.query(
      'SELECT "linkHash", "encryptedToken" FROM delivery_tracking_sms WHERE "deliveryId"=$1',
      [job.id],
    );
    expect(stored.encryptedToken).toBeNull();
    expect(stored.linkHash).not.toBe(token);
    expect((await request()).body.status).toBe('submitted');
    expect(
      (
        await f.call(
          '/deliveries/' + job.id + '/tracking',
          'POST',
          { expectedVersion: 1, action: 'revoke' },
          f.tokens.admin,
        )
      ).status,
    ).toBe(200);
    expect((await f.call(route)).status).toBe(404);
    expect((await f.call(route + '/sms-opt-out', 'POST')).status).toBe(200);
    const next = await f.createDelivery();
    expect(
      (
        await f.call(
          '/deliveries/' + next.id + '/tracking-sms/consent',
          'POST',
          { reference: 'FORM-002' },
          f.tokens.admin,
        )
      ).status,
    ).toBe(409);
    expect(f.logs()).not.toContain(token);
  });

  it('holds a submission with a lost provider response without repeating it', async () => {
    const job = await f.createDelivery(undefined, f.users.member.phone);
    const path = '/deliveries/' + job.id + '/tracking-sms';
    expect(
      (
        await f.call(
          path + '/consent',
          'POST',
          { reference: 'FORM-003' },
          f.tokens.admin,
        )
      ).status,
    ).toBe(200);
    f.failTwilio('disconnect');
    expect((await f.call(path, 'POST', undefined, f.tokens.admin)).status).toBe(
      200,
    );
    expect((await status(path, 'unknown')).messageSid).toBeNull();
    expect(
      (await f.call(path, 'POST', undefined, f.tokens.admin)).body.status,
    ).toBe('unknown');
    expect(
      messages().filter((message) => message.to === f.users.member.phone),
    ).toHaveLength(1);
  });
});
