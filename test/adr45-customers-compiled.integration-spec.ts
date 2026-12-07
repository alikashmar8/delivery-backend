import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, it } from 'vitest';

const load = createRequire(__filename);
const { start } = load('../../e2e-harness/p01-fixture.cjs');

// ADR-45: admins create customers, upgrade them to businesses and order for them.
describe('Admin customer management through the compiled API', () => {
  let f: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    f = await start(0);
  });
  afterAll(async () => {
    await f?.close();
  });

  const parcel = {
    currency: 'USD',
    codAmount: '1000',
    paymentMethod: 'cod',
    pickupAddress: { city: 'Beirut', latitude: 33.89, longitude: 35.5 },
    recipient: {
      name: 'Walk-in recipient',
      phone: '+96171555001',
      city: 'Jounieh',
      latitude: 33.98,
      longitude: 35.62,
    },
  };

  it('creates and finds customers only for platform staff', async () => {
    const customer = {
      phone: '+961 71-555-100',
      displayName: 'Phone customer',
    };
    assert.equal((await f.call('/users', 'POST', customer)).status, 401);
    assert.equal(
      (await f.call('/users', 'POST', customer, f.tokens.sender)).status,
      403,
    );
    assert.equal(
      (await f.call('/users', 'POST', customer, f.tokens.support)).status,
      403,
    );
    assert.equal(
      (await f.call('/users', 'POST', { displayName: 'x' }, f.tokens.admin))
        .status,
      400,
    );
    const created = await f.call('/users', 'POST', customer, f.tokens.admin);
    assert.equal(created.status, 201);
    assert.equal(created.body.phone, '+96171555100');
    assert.equal(created.body.passwordHash, undefined);
    assert.equal(
      (await f.call('/users', 'POST', customer, f.tokens.admin)).status,
      409,
    );

    assert.equal(
      (await f.call('/users?search=555100', 'GET', undefined, f.tokens.sender))
        .status,
      403,
    );
    const found = await f.call(
      '/users?search=555100',
      'GET',
      undefined,
      f.tokens.support,
    );
    assert.equal(found.status, 200);
    assert.deepEqual(
      found.body.items.map((u: { id: string }) => u.id),
      [created.body.id],
    );
    // LIKE wildcards are matched literally rather than returning everyone.
    const wildcard = await f.call(
      '/users?search=%25',
      'GET',
      undefined,
      f.tokens.admin,
    );
    assert.equal(wildcard.body.items.length, 0);
    assert.equal(
      (await f.call('/users?take=101', 'GET', undefined, f.tokens.admin))
        .status,
      400,
    );
    const [audit] = await f.db.query(
      `SELECT "actorId" FROM audit_logs WHERE action = 'user.create' AND "entityId" = $1`,
      [created.body.id],
    );
    assert.equal(audit.actorId, f.users.admin.id);
  });

  it('lets only an admin upgrade a customer to a business', async () => {
    const body = {
      ownerUserId: f.users.member.id,
      name: 'Upgraded shop',
      slug: 'adr45-upgraded-shop',
      contactPhone: '+96171555200',
    };
    assert.equal(
      (await f.call('/businesses', 'POST', body, f.tokens.member)).status,
      403,
    );
    assert.equal(
      (await f.call('/businesses', 'POST', body, f.tokens.support)).status,
      403,
    );
    assert.equal(
      (
        await f.call(
          '/businesses',
          'POST',
          { ...body, ownerUserId: '00000000-0000-4000-8000-000000000000' },
          f.tokens.admin,
        )
      ).status,
      404,
    );
    const created = await f.call('/businesses', 'POST', body, f.tokens.admin);
    assert.equal(created.status, 201);
    const mine = await f.call(
      '/businesses/me',
      'GET',
      undefined,
      f.tokens.member,
    );
    assert.deepEqual(
      mine.body.items.map((b: { id: string; role: string }) => [b.id, b.role]),
      [[created.body.id, 'owner']],
    );
    const listed = await f.call(
      `/businesses?userId=${f.users.member.id}`,
      'GET',
      undefined,
      f.tokens.support,
    );
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items[0].id, created.body.id);
    assert.equal(
      (
        await f.call(
          `/businesses?userId=${f.users.member.id}`,
          'GET',
          undefined,
          f.tokens.member,
        )
      ).status,
      403,
    );
    const [audit] = await f.db.query(
      `SELECT "actorId" FROM audit_logs WHERE action = 'business.create' AND "entityId" = $1`,
      [created.body.id],
    );
    assert.equal(audit.actorId, f.users.admin.id);
  });

  it('places personal and business orders owned by the customer', async () => {
    const customer = f.users.member.id;
    assert.equal(
      (
        await f.call(
          '/deliveries',
          'POST',
          { ...parcel, senderUserId: customer },
          f.tokens.sender,
        )
      ).status,
      403,
    );
    const quote = await f.call(
      '/deliveries/quote',
      'POST',
      { ...parcel, senderUserId: customer },
      f.tokens.admin,
    );
    assert.equal(quote.status, 200);
    const personal = await f.call(
      '/deliveries',
      'POST',
      {
        ...parcel,
        senderUserId: customer,
        quoteFingerprint: quote.body.quoteFingerprint,
      },
      f.tokens.admin,
    );
    assert.equal(personal.status, 201);
    const owned = await f.call(
      `/deliveries/${personal.body.id}`,
      'GET',
      undefined,
      f.tokens.member,
    );
    assert.equal(owned.status, 200);
    const [row] = await f.db.query(
      `SELECT "createdByUserId" FROM deliveries WHERE id = $1`,
      [personal.body.id],
    );
    assert.equal(row.createdByUserId, customer);
    const [history] = await f.db.query(
      `SELECT "actorType", "actorId" FROM delivery_status_history WHERE "deliveryId" = $1`,
      [personal.body.id],
    );
    assert.deepEqual(history, {
      actorType: 'admin',
      actorId: f.users.admin.id,
    });
    const [audit] = await f.db.query(
      `SELECT "actorId" FROM audit_logs WHERE action = 'delivery.create-for-customer' AND "entityId" = $1`,
      [personal.body.id],
    );
    assert.equal(audit.actorId, f.users.admin.id);

    // The customer's own membership governs business scope, not the admin's.
    const [business] = await f.db.query(
      `SELECT "businessId" FROM business_members WHERE "userId" = $1`,
      [customer],
    );
    const forBusiness = await f.call(
      '/deliveries',
      'POST',
      { ...parcel, senderUserId: customer, businessId: business.businessId },
      f.tokens.admin,
    );
    assert.equal(forBusiness.status, 201);
    assert.equal(forBusiness.body.businessId, business.businessId);
    assert.equal(
      (
        await f.call(
          '/deliveries',
          'POST',
          {
            ...parcel,
            senderUserId: f.users.sender.id,
            businessId: business.businessId,
          },
          f.tokens.admin,
        )
      ).status,
      403,
    );
    assert.equal(
      (
        await f.call(
          '/deliveries',
          'POST',
          {
            ...parcel,
            senderUserId: '00000000-0000-4000-8000-000000000000',
          },
          f.tokens.admin,
        )
      ).status,
      404,
    );
  });
});
