import { describe, expect, it } from 'vitest';
import { safeRequestUrl } from './safe-request-url';

describe('capability path log redaction', () => {
  it('redacts tracking tokens, aliases, extra segments and all query parameters', () => {
    for (const route of ['track', 'recipient-tracking', 'TRACK']) {
      expect(safeRequestUrl(`/${route}/secret/claim?code=123456`)).toBe(
        `/${route}/[REDACTED]/claim`,
      );
    }
    expect(safeRequestUrl('/health?token=secret')).toBe('/health');
    expect(safeRequestUrl('/deliveries/id/tracking')).toBe(
      '/deliveries/id/tracking',
    );
  });
});
