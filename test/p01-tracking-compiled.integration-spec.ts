import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, it } from 'vitest';

// JavaScript fixture owns a real compiled child application and isolated dependencies.
const load = createRequire(__filename);
const { start } = load('../../e2e-harness/p01-fixture.cjs');
const { cases } = load('../../e2e-harness/p01-acceptance.cjs');

describe('P01 compiled HTTP/PostGIS/Redis acceptance', () => {
  let fixture: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    fixture = await start();
  });
  afterAll(async () => {
    await fixture?.close();
  });
  for (const [name, check] of Object.entries(cases)) {
    it(name, async () => {
      await fixture.resetLimits();
      await (check as (fixture: unknown) => Promise<void>)(fixture);
    });
  }
});
