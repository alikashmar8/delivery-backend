import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

type Account = {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri: string;
};
export type PushMessage = {
  title: string;
  body: string;
  data: Record<string, string>;
};
export type SendResult = 'sent' | 'unregistered' | 'retry';

const base64url = (value: string | Buffer) =>
  Buffer.from(value).toString('base64url');

// ADR-48: Firebase Cloud Messaging HTTP v1 with a service-account OAuth token.
@Injectable()
export class FcmClient {
  private readonly logger = new Logger(FcmClient.name);
  private readonly account?: Account;
  private readonly base: string;
  private token?: { value: string; expires: number };

  constructor(config: ConfigService) {
    const file = config.get<string>('FCM_SERVICE_ACCOUNT_FILE')?.trim();
    this.base =
      config.get<string>('FCM_BASE_URL')?.trim() ||
      'https://fcm.googleapis.com';
    if (!file) return;
    try {
      this.account = JSON.parse(readFileSync(file, 'utf8')) as Account;
    } catch {
      this.logger.error(
        'FCM service account file is unreadable; push is disabled',
      );
    }
  }

  get enabled() {
    return !!this.account;
  }

  private async accessToken() {
    if (this.token && this.token.expires > Date.now() + 60_000)
      return this.token.value;
    const account = this.account!;
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
      JSON.stringify({
        iss: account.client_email,
        scope: 'https://www.googleapis.com/auth/firebase.messaging',
        aud: account.token_uri,
        iat: now,
        exp: now + 3600,
      }),
    )}`;
    const signature = createSign('RSA-SHA256')
      .update(unsigned)
      .sign(account.private_key);
    const response = await fetch(account.token_uri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: `${unsigned}.${base64url(signature)}`,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok)
      throw new Error(`FCM token exchange failed with ${response.status}`);
    const body = (await response.json()) as {
      access_token: string;
      expires_in: number;
    };
    this.token = {
      value: body.access_token,
      expires: Date.now() + body.expires_in * 1000,
    };
    return this.token.value;
  }

  async send(token: string, message: PushMessage): Promise<SendResult> {
    const response = await fetch(
      `${this.base}/v1/projects/${this.account!.project_id}/messages:send`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${await this.accessToken()}`,
        },
        body: JSON.stringify({
          message: {
            token,
            notification: { title: message.title, body: message.body },
            data: message.data,
            android: {
              priority: 'high',
              notification: { channel_id: 'deliveries' },
            },
          },
        }),
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (response.ok) return 'sent';
    // FCM reports a stale or foreign token as 404 UNREGISTERED or 400 INVALID_ARGUMENT.
    if (response.status === 404 || response.status === 400)
      return 'unregistered';
    if (response.status === 401) this.token = undefined;
    return 'retry';
  }
}
