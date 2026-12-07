import { isMobilePhone } from 'class-validator';

const PLACEHOLDER_SECRETS = new Set([
  'change-me-in-production',
  'change-me-refresh-in-production',
  'secret',
  'changeme',
  // Exact values published in the repository's .env.example (A05): long and
  // distinct from each other, so length/equality checks alone accept them.
  'replace-with-at-least-32-random-characters',
  'replace-with-a-different-32-character-secret',
]);

// Catches published/example placeholder wording even if the exact string changes.
const PLACEHOLDER_SECRET_PATTERN =
  /replace[-_ ]?with|change[-_ ]?me|your[-_ ]?secret|placeholder|example|sample/i;

function isPlaceholderValue(value: string): boolean {
  return (
    PLACEHOLDER_SECRETS.has(value.toLowerCase()) ||
    PLACEHOLDER_SECRET_PATTERN.test(value)
  );
}

function requirePort(name: string, value: string | undefined): void {
  if (value === undefined) return;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
}

function requireSecret(name: string, value: string | undefined): void {
  if (!value || value.length < 32 || isPlaceholderValue(value)) {
    throw new Error(
      `${name} must be set to a non-placeholder value of at least 32 characters`,
    );
  }
}

function requireNonPlaceholder(name: string, value: string | undefined): void {
  if (!value?.trim() || isPlaceholderValue(value)) {
    throw new Error(`${name} must be set to a non-placeholder value`);
  }
}

function requireCorsOrigins(value: string | undefined): void {
  if (value === undefined) return;

  const origins = value.split(',').map((origin) => origin.trim());
  if (origins.length === 0 || origins.some((origin) => !origin)) {
    throw new Error('CORS_ORIGINS must be a comma-separated list of origins');
  }

  for (const origin of origins) {
    if (origin === '*') {
      throw new Error('CORS_ORIGINS must not contain a wildcard');
    }

    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`CORS_ORIGINS contains an invalid origin: ${origin}`);
    }

    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.origin !== origin ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error(
        `CORS_ORIGINS entries must be exact http(s) origins: ${origin}`,
      );
    }
  }
}

export function validateEnvironment(
  environment: Record<string, unknown>,
): Record<string, unknown> {
  const env = environment as Record<string, string | undefined>;
  const appEnv = env.APP_ENV ?? 'development';
  if (!['development', 'test', 'production'].includes(appEnv)) {
    throw new Error('APP_ENV must be development, test, or production');
  }

  requirePort('APP_PORT', env.APP_PORT);
  requirePort('DB_PORT', env.DB_PORT);
  requirePort('REDIS_PORT', env.REDIS_PORT);

  if (env.APP_HOST !== undefined && !env.APP_HOST.trim()) {
    throw new Error('APP_HOST must not be empty');
  }
  requireCorsOrigins(env.CORS_ORIGINS);
  if (env.TRUST_PROXY !== undefined && !/^[1-9]$/.test(env.TRUST_PROXY))
    throw new Error('TRUST_PROXY must be the reverse-proxy hop count (1-9)');
  if (appEnv === 'production')
    requireNonPlaceholder('REDIS_PASSWORD', env.REDIS_PASSWORD);

  if (appEnv !== 'test') {
    for (const name of ['DB_HOST', 'DB_NAME', 'DB_USER']) {
      if (!env[name]?.trim()) throw new Error(`${name} is required`);
    }
    requireNonPlaceholder('DB_PASSWORD', env.DB_PASSWORD);
    requireSecret('JWT_ACCESS_SECRET', env.JWT_ACCESS_SECRET);
    requireSecret('JWT_REFRESH_SECRET', env.JWT_REFRESH_SECRET);
    if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
      throw new Error('JWT access and refresh secrets must be different');
    }
  }

  for (const name of ['JWT_ACCESS_EXPIRATION', 'JWT_REFRESH_EXPIRATION']) {
    if (env[name] && !/^\d+[mhd]$/.test(env[name])) {
      throw new Error(
        `${name} must use an m, h, or d duration (for example 15m)`,
      );
    }
  }

  if (env.OTP_STATE && !['memory', 'redis'].includes(env.OTP_STATE)) {
    throw new Error("OTP_STATE must be 'memory' or 'redis'");
  }

  if (
    env.SMS_PROVIDER !== undefined &&
    !['memory', 'twilio'].includes(env.SMS_PROVIDER)
  )
    throw new Error("SMS_PROVIDER must be 'memory' or 'twilio'");
  if (env.SMS_PROVIDER === 'twilio') {
    if (
      env.OTP_STATE === 'memory' ||
      (appEnv === 'test' && env.OTP_STATE !== 'redis')
    )
      throw new Error('Twilio SMS requires Redis OTP state');
    for (const [name, pattern] of [
      ['TWILIO_ACCOUNT_SID', /^AC[0-9a-f]{32}$/i],
      ['TWILIO_API_KEY_SID', /^SK[0-9a-f]{32}$/i],
      ['TWILIO_MESSAGING_SERVICE_SID', /^MG[0-9a-f]{32}$/i],
      ['SMS_BRAND', /^(?=.*[a-z])[a-z0-9 ]{1,11}$/i],
      ['SMS_DAILY_LIMIT', /^[1-9]\d{0,5}$/],
    ] as const) {
      if (!pattern.test(env[name] ?? '')) throw new Error(`${name} is invalid`);
    }
    requireNonPlaceholder('TWILIO_API_KEY_SECRET', env.TWILIO_API_KEY_SECRET);
    const recipients = env.SMS_TEST_RECIPIENTS?.split(',').map((number) =>
      number.trim(),
    );
    if (
      (appEnv !== 'production' && !recipients?.length) ||
      recipients?.some(
        (number) =>
          !number.startsWith('+961') ||
          !isMobilePhone(number, 'ar-LB', { strictMode: true }),
      )
    )
      throw new Error(
        'SMS_TEST_RECIPIENTS must list authorized +961 mobile numbers outside production',
      );
  }
  if (env.TRACKING_SMS_ORIGIN || env.TRACKING_SMS_ENCRYPTION_KEY) {
    if (
      env.SMS_PROVIDER !== 'twilio' ||
      !env.TRACKING_SMS_ORIGIN ||
      !/^[a-f0-9]{64}$/i.test(env.TRACKING_SMS_ENCRYPTION_KEY ?? '')
    )
      throw new Error(
        'Tracking SMS requires Twilio, an HTTPS origin and a 32-byte hex encryption key',
      );
    let origin: URL;
    try {
      origin = new URL(env.TRACKING_SMS_ORIGIN);
    } catch {
      throw new Error('TRACKING_SMS_ORIGIN is invalid');
    }
    if (
      origin.protocol !== 'https:' ||
      origin.origin !== env.TRACKING_SMS_ORIGIN ||
      !/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/i.test(origin.origin) ||
      `${env.SMS_BRAND} delivery: ${origin.origin}/track#${'0'.repeat(64)} Stop texts on the tracking page.`
        .length > 160
    )
      throw new Error(
        'TRACKING_SMS_ORIGIN must be an HTTPS origin short enough for one SMS segment',
      );
  }

  if (env.POD_S3_BUCKET && !env.POD_S3_REGION?.trim())
    throw new Error('POD_S3_REGION is required when storage is configured');
  if (env.POD_S3_ENDPOINT) {
    const endpoint = new URL(env.POD_S3_ENDPOINT);
    if (
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      (endpoint.pathname !== '/' && endpoint.pathname !== '')
    )
      throw new Error('POD_S3_ENDPOINT must be an http(s) origin');
    if (appEnv === 'production' && endpoint.protocol !== 'https:')
      throw new Error('Production POD storage requires HTTPS');
  }
  return environment;
}
