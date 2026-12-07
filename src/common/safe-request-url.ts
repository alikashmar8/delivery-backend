/** Capability paths and all query strings must never reach application logs. */
export function safeRequestUrl(url: string): string {
  return redactCapabilityPaths(url.split('?')[0]);
}

export function redactCapabilityPaths(value: string): string {
  return value.replace(
    /(\/(?:track|recipient-tracking)\/)[^/\s?]+/gi,
    '$1[REDACTED]',
  );
}
