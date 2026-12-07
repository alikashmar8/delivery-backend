import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it } from 'vitest';

const load = createRequire(__filename);
const { start } = load('../../e2e-harness/p01-fixture.cjs');
const dist = (path: string) => load(join(__dirname, '../dist/modules', path));

type Charge = {
  id: string;
  driverId: string;
  chargeType: 'daily' | 'monthly';
  periodStart: string;
  amount: string;
  status: string;
  version: number;
};

// B01 under ADR-23/28/47: hourly generation, cash payment at closeout, audited waiver.
describe('Recurring driver charges through the compiled API and PostGIS', () => {
  let f: Awaited<ReturnType<typeof start>>;
  const drivers: Record<string, string> = {};
  const plans: Record<string, string> = {};
  let charges: { generate(now?: Date): Promise<{ created: number }> };

  async function ok(
    route: string,
    method: string,
    body: unknown,
    token: string,
    status = 200,
  ) {
    const reply = await f.call(route, method, body, token);
    assert.equal(
      reply.status,
      status,
      `${method} ${route}: ${JSON.stringify(reply.body)}`,
    );
    return reply.body;
  }
  async function plan(
    type: 'DAILY' | 'MONTHLY' | 'PER_DELIVERY',
    amount: string,
  ) {
    return (
      await ok(
        '/driver-compensation-plans',
        'POST',
        {
          name: `B01 ${type} ${amount}`,
          type,
          effectiveFrom: '2020-01-01T00:00:00Z',
          components: {
            deliveryAllocation: { platformFixedAmount: '100' },
            recurringCharge: {
              type: type === 'PER_DELIVERY' ? 'NONE' : type,
              currency: 'USD',
              ...(type === 'PER_DELIVERY' ? {} : { amountMinorUnits: amount }),
            },
          },
        },
        f.tokens.admin,
        201,
      )
    ).id as string;
  }
  async function driver(
    name: string,
    planId: string,
    from = '2020-01-01T00:00:00Z',
  ) {
    const profile = await ok(
      `/users/${f.users[name].id}/driver-profile`,
      'POST',
      { vehicleType: 'motorcycle' },
      f.tokens.admin,
      201,
    );
    await ok(
      `/drivers/${profile.id}/activation`,
      'PATCH',
      { active: true, expectedVersion: profile.version },
      f.tokens.admin,
    );
    await ok(
      `/drivers/${profile.id}/plan-assignments`,
      'POST',
      { planId, effectiveFrom: from },
      f.tokens.admin,
      201,
    );
    drivers[name] = profile.id;
  }
  const rows = async (driverId: string) =>
    (await f.db.query(
      `SELECT "chargeType", "periodStart"::text AS "periodStart", amount::text AS amount
        FROM driver_charges WHERE "driverId" = $1 AND "periodStart" >= '2030-01-01' ORDER BY "periodStart", "chargeType"`,
      [driverId],
    )) as { chargeType: string; periodStart: string; amount: string }[];

  beforeAll(async () => {
    f = await start(0);
    await f.db.query(
      `UPDATE admin_role_assignments SET role = 'super_admin' WHERE "userId" = $1`,
      [f.users.admin.id],
    );
    plans.daily = await plan('DAILY', '300');
    plans.monthly = await plan('MONTHLY', '5000');
    plans.none = await plan('PER_DELIVERY', '0');
    await driver('foreign', plans.daily);
    await driver('member', plans.monthly);
    await driver('recipient', plans.none);
    const { LedgerService } = dist('finance/ledger.service.js');
    const { AuditService } = dist('audit/audit.service.js');
    const { DriverChargesService } = dist('finance/driver-charges.service.js');
    const { LedgerEvent } = dist('finance/entities/ledger-event.entity.js');
    const { AuditLog } = dist('audit/entities/audit-log.entity.js');
    const audit = new AuditService(f.db.getRepository(AuditLog));
    charges = new DriverChargesService(
      f.db,
      new LedgerService(f.db.getRepository(LedgerEvent), audit),
      audit,
      {},
    );
  });
  afterAll(async () => {
    await f?.close();
  });

  it('generates each period exactly once under concurrent runs and denies non-admins', async () => {
    for (const token of [undefined, f.tokens.sender, f.tokens.support]) {
      assert.equal(
        (await f.call('/driver-charges/generate', 'POST', {}, token)).status,
        token ? 403 : 401,
      );
      assert.equal(
        (await f.call('/driver-charges', 'GET', undefined, token)).status,
        token ? 403 : 401,
      );
    }
    const runs = await Promise.all(
      [1, 2, 3].map(() =>
        ok('/driver-charges/generate', 'POST', {}, f.tokens.admin),
      ),
    );
    const created = runs.reduce((sum, run) => sum + run.created, 0);
    // The hourly job may have run first; together they create one charge per driver.
    assert.ok(created <= 2);
    assert.equal(
      (await ok('/driver-charges/generate', 'POST', {}, f.tokens.admin))
        .created,
      0,
    );
    const list = await ok(
      '/driver-charges?status=pending',
      'GET',
      undefined,
      f.tokens.admin,
    );
    assert.deepEqual(
      list.items
        .map((c: Charge) => [c.driverId, c.chargeType, c.amount])
        .sort(),
      [
        [drivers.foreign, 'daily', '300'],
        [drivers.member, 'monthly', '5000'],
      ].sort(),
    );
    const ledger = await f.db.query(
      `SELECT "entryType", amount::text AS amount, "beneficiaryType" FROM ledger_entries
        WHERE "entryType" LIKE 'DRIVER_%_CHARGE' ORDER BY "entryType"`,
    );
    assert.deepEqual(ledger, [
      {
        entryType: 'DRIVER_DAILY_CHARGE',
        amount: '300',
        beneficiaryType: 'platform',
      },
      {
        entryType: 'DRIVER_MONTHLY_CHARGE',
        amount: '5000',
        beneficiaryType: 'platform',
      },
    ]);
    const mine = await ok(
      '/drivers/me/charges',
      'GET',
      undefined,
      f.tokens.foreign,
    );
    assert.deepEqual(
      mine.items.map((c: Charge) => c.driverId),
      [drivers.foreign],
    );
    assert.equal(
      (await ok('/drivers/me/charges', 'GET', undefined, f.tokens.sender)).items
        .length,
      0,
    );
  });

  it('records cash payment once, waives with a reversal and reports the day', async () => {
    const list = await ok(
      '/driver-charges?status=pending',
      'GET',
      undefined,
      f.tokens.admin,
    );
    const daily = list.items.find(
      (c: Charge) => c.chargeType === 'daily',
    ) as Charge;
    const monthly = list.items.find(
      (c: Charge) => c.chargeType === 'monthly',
    ) as Charge;
    const pay = (
      charge: Charge,
      reference: string,
      version = charge.version,
      token = f.tokens.admin,
    ) =>
      f.call(
        `/driver-charges/${charge.id}/payment`,
        'POST',
        { expectedVersion: version, reference },
        token,
      );

    assert.equal(
      (await pay(daily, 'B01-CASH-1', 1, f.tokens.foreign)).status,
      403,
    );
    assert.equal((await pay(daily, '   ')).status, 400);
    assert.equal((await pay(daily, 'B01-CASH-1', 2)).status, 409);
    const paid = await pay(daily, 'B01-CASH-1');
    assert.equal(paid.status, 200);
    assert.equal(paid.body.status, 'paid');
    assert.equal((await pay(daily, 'B01-CASH-1')).status, 409);
    // A cash reference identifies one payment.
    assert.equal((await pay(monthly, 'B01-CASH-1')).status, 409);

    const waive = (token: string) =>
      f.call(
        `/driver-charges/${monthly.id}/waiver`,
        'POST',
        { expectedVersion: 1, reference: 'Onboarding month' },
        token,
      );
    await f.db.query(
      `INSERT INTO admin_role_assignments ("userId", role, active) VALUES ($1, 'admin', true)`,
      [f.users.member.id],
    );
    const operationsLogin = await f.call('/auth/login/password', 'POST', {
      email: f.users.member.email,
      password: f.password,
    });
    assert.equal((await waive(operationsLogin.body.accessToken)).status, 403);
    const waived = await waive(f.tokens.admin);
    assert.equal(waived.status, 200);
    assert.equal(waived.body.status, 'waived');
    const [reversal] = await f.db.query(
      `SELECT r.amount::text AS amount, r."driverId" FROM ledger_entries r
        JOIN ledger_entries c ON c.id = r."reversesEntryId" WHERE c."referenceId" = $1`,
      [monthly.id],
    );
    assert.deepEqual(reversal, { amount: '5000', driverId: drivers.member });
    const actions = await f.db.query(
      `SELECT action FROM audit_logs WHERE "entityType" = 'DriverCharge' ORDER BY action`,
    );
    assert.deepEqual(
      actions.map((a: { action: string }) => a.action),
      ['driver-charge.paid', 'driver-charge.waived'],
    );

    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Beirut',
    }).format(new Date());
    const day = await ok(
      `/finance/cod/daily?date=${today}`,
      'GET',
      undefined,
      f.tokens.admin,
    );
    assert.equal(day.driverChargePayments, '300');
    assert.equal(day.closingPlatformCash, '300');
  });

  it('follows Beirut periods, plan switches and driver eligibility over time', async () => {
    await f.db.query(`DELETE FROM driver_charges WHERE status = 'pending'`);
    await f.db.query(
      `UPDATE driver_profiles SET active = false WHERE id = $1`,
      [drivers.foreign],
    );
    // 2030-03-31 23:30 UTC is already 1 April in Beirut.
    await charges.generate(new Date('2030-03-31T23:30:00Z'));
    assert.deepEqual(await rows(drivers.member), [
      { chargeType: 'monthly', periodStart: '2030-04-01', amount: '5000' },
    ]);
    assert.deepEqual(await rows(drivers.foreign), []);
    assert.deepEqual(await rows(drivers.recipient), []);

    // Monthly → daily on 15 April: April stays monthly, daily starts with May.
    await f.db.query(
      `UPDATE driver_plan_assignments SET "effectiveTo" = '2030-04-15T00:00:00Z' WHERE "driverId" = $1`,
      [drivers.member],
    );
    await f.db.query(
      `INSERT INTO driver_plan_assignments ("driverId", "planId", "effectiveFrom", "createdById") VALUES ($1, $2, '2030-04-15T00:00:00Z', $3)`,
      [drivers.member, plans.daily, f.users.admin.id],
    );
    await charges.generate(new Date('2030-04-20T09:00:00Z'));
    await charges.generate(new Date('2030-05-02T09:00:00Z'));
    await charges.generate(new Date('2030-05-03T09:00:00Z'));
    assert.deepEqual(await rows(drivers.member), [
      { chargeType: 'monthly', periodStart: '2030-04-01', amount: '5000' },
      { chargeType: 'daily', periodStart: '2030-05-02', amount: '300' },
      { chargeType: 'daily', periodStart: '2030-05-03', amount: '300' },
    ]);
  });
});
