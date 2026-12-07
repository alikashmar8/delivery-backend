import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, it } from 'vitest';

const load = createRequire(__filename);
const { start } = load('../../e2e-harness/p01-fixture.cjs');

// Read-only activity log for platform staff.
describe('Audit log reads through the compiled API', () => {
  let f: Awaited<ReturnType<typeof start>>;
  let customerId: string;
  beforeAll(async () => {
    f = await start(0);
    const created = await f.call(
      '/users',
      'POST',
      { phone: '+96171555700', displayName: 'Audited customer' },
      f.tokens.admin,
    );
    customerId = created.body.id;
  });
  afterAll(async () => {
    await f?.close();
  });
  const get = (query: string, token?: string) =>
    f.call(`/audit-logs${query}`, 'GET', undefined, token);

  it('lets staff filter by record, action prefix and day; denies customers', async () => {
    assert.equal((await get('')).status, 401);
    assert.equal((await get('', f.tokens.sender)).status, 403);
    const byRecord = await get(`?entityId=${customerId}`, f.tokens.support);
    assert.equal(byRecord.status, 200);
    assert.deepEqual(
      byRecord.body.items.map((e: { action: string; actorName: string }) => [
        e.action,
        e.actorName,
      ]),
      [['user.create', 'Private admin']],
    );
    assert.equal(byRecord.body.items[0].ipAddress, undefined);
    const prefix = await get('?action=user.', f.tokens.admin);
    assert.ok(prefix.body.items.length >= 1);
    assert.ok(
      prefix.body.items.every((e: { action: string }) =>
        e.action.startsWith('user.'),
      ),
    );
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
    assert.equal(
      (await get(`?entityId=${customerId}&from=${tomorrow}`, f.tokens.admin))
        .body.items.length,
      0,
    );
    assert.equal((await get('?take=101', f.tokens.admin)).status, 400);
    assert.equal((await get('?action=user%25', f.tokens.admin)).status, 400);
  });
});
