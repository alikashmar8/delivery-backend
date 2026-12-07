import {
  HttpException,
  HttpStatus,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { isMobilePhone } from 'class-validator';
import { type OtpProvider } from './otp-provider';
import { type OtpState } from './otp-state';

export class SmsSubmissionError extends Error {
  constructor(readonly outcome: 'retry' | 'failed' | 'unknown') {
    super('SMS submission did not return an accepted message');
  }
}

const acceptedStatuses = ['accepted', 'queued', 'sending', 'sent', 'delivered'];

export class TwilioSms implements OtpProvider {
  private readonly logger = new Logger(TwilioSms.name);
  private readonly brand: string;
  private readonly endpoint: string;
  private readonly authorization: string;
  private readonly serviceSid: string;
  private readonly dailyLimit: number;
  private readonly testRecipients: string[] | undefined;

  constructor(
    config: ConfigService,
    private readonly state: OtpState,
  ) {
    this.brand = config.getOrThrow<string>('SMS_BRAND').trim();
    const account = config.getOrThrow<string>('TWILIO_ACCOUNT_SID');
    this.endpoint = `https://api.twilio.com/2010-04-01/Accounts/${account}/Messages.json`;
    const key = config.getOrThrow<string>('TWILIO_API_KEY_SID');
    const secret = config.getOrThrow<string>('TWILIO_API_KEY_SECRET');
    this.authorization =
      'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');
    this.serviceSid = config.getOrThrow<string>('TWILIO_MESSAGING_SERVICE_SID');
    this.dailyLimit = Number(config.getOrThrow('SMS_DAILY_LIMIT'));
    this.testRecipients = config
      .get<string>('SMS_TEST_RECIPIENTS')
      ?.split(',')
      .map((number) => number.trim());
  }

  permits(phone: string): boolean {
    return (
      phone.startsWith('+961') &&
      isMobilePhone(phone, 'ar-LB', { strictMode: true }) &&
      (!this.testRecipients || this.testRecipients.includes(phone))
    );
  }

  async send(phone: string, code: string): Promise<void> {
    if (!this.permits(phone))
      throw new ServiceUnavailableException(
        'SMS delivery unavailable for this number',
      );
    try {
      if (
        !(await this.state.checkLimit(`sms:otp-cooldown:${phone}`, 1, 30_000))
      )
        throw new HttpException(
          'Wait before requesting a new code',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      await this.submit(
        phone,
        `${this.brand} code: ${code}. Expires in 5 minutes.`,
        240,
      );
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException('OTP delivery unavailable');
    }
  }

  async sendTracking(phone: string, link: string) {
    const message = `${this.brand} delivery: ${link} Stop texts on the tracking page.`;
    if (!this.permits(phone) || message.length > 160)
      throw new SmsSubmissionError('failed');
    return await this.submit(phone, message, 300);
  }

  private async submit(phone: string, message: string, validity: number) {
    const day = new Date().toISOString().slice(0, 10);
    if (
      !(await this.state.checkLimit(
        `sms:daily:${day}`,
        this.dailyLimit,
        86_400_000,
      ))
    )
      throw new SmsSubmissionError('failed');
    let response: Response;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        headers: { Authorization: this.authorization },
        body: new URLSearchParams({
          To: phone,
          MessagingServiceSid: this.serviceSid,
          Body: message,
          ValidityPeriod: String(validity),
          ContentRetention: 'discard',
          AddressRetention: 'obfuscate',
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new SmsSubmissionError('unknown');
    }
    if (response.status !== 201) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 429) throw new SmsSubmissionError('retry');
      throw new SmsSubmissionError(
        response.status >= 500 ? 'unknown' : 'failed',
      );
    }
    const result: unknown = await response.json().catch(() => undefined);
    if (
      !result ||
      typeof result !== 'object' ||
      !('sid' in result) ||
      !('status' in result) ||
      typeof result.sid !== 'string' ||
      !/^SM[0-9a-f]{32}$/i.test(result.sid) ||
      typeof result.status !== 'string'
    )
      throw new SmsSubmissionError('unknown');
    if (['failed', 'undelivered', 'canceled'].includes(result.status))
      throw new SmsSubmissionError('failed');
    if (!acceptedStatuses.includes(result.status))
      throw new SmsSubmissionError('unknown');
    this.logger.log(`SMS submitted ${result.sid} (${result.status})`);
    return { sid: result.sid, status: result.status };
  }
}
