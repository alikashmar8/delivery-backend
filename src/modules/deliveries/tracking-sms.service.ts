import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker } from 'bullmq';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import { sha256Hex } from '../auth/otp/otp-state';
import { SmsSubmissionError, TwilioSms } from '../auth/otp/twilio-sms';
import type {
  TrackingSmsResponseDto,
  TrackingSmsStatus,
} from './dto/tracking.dto';
import { TrackingService } from './tracking.service';

const queueName = 'recipient-tracking-sms';

type SendAttempt = {
  deliveryId: string;
  phone: string;
  phoneHash: string;
  trackingVersion: number;
  encryptedToken: Buffer;
  attempts: number;
};

@Injectable()
export class TrackingSmsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TrackingSmsService.name);
  private readonly origin: string | undefined;
  private readonly key: Buffer | undefined;
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    private readonly db: DataSource,
    private readonly tracking: TrackingService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    @Inject(TwilioSms) private readonly twilio: TwilioSms | null,
  ) {
    this.origin = config.get<string>('TRACKING_SMS_ORIGIN');
    const key = config.get<string>('TRACKING_SMS_ENCRYPTION_KEY');
    this.key = key ? Buffer.from(key, 'hex') : undefined;
  }

  async onModuleInit() {
    if (!this.origin) return;
    const connection = {
      host: this.config.getOrThrow<string>('redis.host'),
      port: Number(this.config.getOrThrow('redis.port')),
      password: this.config.get<string>('redis.password'),
    };
    this.queue = new Queue(queueName, { connection });
    this.queue.on('error', () =>
      this.logger.error('Tracking SMS queue unavailable'),
    );
    await this.queue.upsertJobScheduler(
      queueName,
      { every: 5000 },
      {
        opts: { removeOnComplete: true, removeOnFail: 10 },
      },
    );
    this.worker = new Worker(queueName, async () => this.drain(), {
      connection,
    });
    this.worker.on('error', () =>
      this.logger.error('Tracking SMS worker unavailable'),
    );
    this.worker.on('failed', () =>
      this.logger.error('Tracking SMS drain failed'),
    );
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
  }

  async state(deliveryId: string): Promise<TrackingSmsResponseDto> {
    if (!this.origin)
      return {
        enabled: false,
        status: 'unrecorded',
        optedOut: false,
        messageSid: null,
      };
    await this.recipient(this.db.manager, deliveryId);
    return this.readState(this.db.manager, deliveryId);
  }

  async recordConsent(
    deliveryId: string,
    actor: string,
    reference: string,
  ): Promise<TrackingSmsResponseDto> {
    this.requireEnabled();
    return await this.db.transaction(async (m) => {
      const phone = await this.recipient(m, deliveryId, true);
      if (await this.isOptedOut(m, sha256Hex(phone)))
        throw new ConflictException(
          'Recipient has opted out of tracking texts',
        );
      const inserted: unknown[] = await m.query(
        `INSERT INTO delivery_tracking_sms ("deliveryId","phoneHash","consentRecordedBy","consentReference")
          VALUES ($1,$2,$3,$4) ON CONFLICT ("deliveryId") DO NOTHING RETURNING "deliveryId"`,
        [deliveryId, sha256Hex(phone), actor, reference],
      );
      if (inserted.length)
        await this.audit.recordWithManager(
          m,
          actor,
          'tracking.sms-consent',
          'Delivery',
          deliveryId,
          {
            after: { recorded: true },
          },
        );
      return this.readState(m, deliveryId);
    });
  }

  async enqueue(
    deliveryId: string,
    actor: string,
  ): Promise<TrackingSmsResponseDto> {
    this.requireEnabled();
    return await this.db.transaction(async (m) => {
      await this.recipient(m, deliveryId, true);
      const current = await this.readState(m, deliveryId);
      if (current.optedOut)
        throw new ConflictException(
          'Recipient has opted out of tracking texts',
        );
      if (current.status === 'unrecorded')
        throw new ConflictException('Record the recipient’s consent first');
      if (current.status !== 'ready') return current;
      const link = await this.tracking.issueSmsLink(m, deliveryId, actor);
      const token = link.token!;
      await m.query(
        `UPDATE delivery_tracking_sms SET status='pending', "linkHash"=$2, "trackingVersion"=$3,
          "encryptedToken"=$4, "availableAt"=clock_timestamp(), "sendUntil"=clock_timestamp()+interval '1 hour'
          WHERE "deliveryId"=$1`,
        [
          deliveryId,
          sha256Hex(token),
          link.version,
          this.encrypt(deliveryId, token),
        ],
      );
      await this.audit.recordWithManager(
        m,
        actor,
        'tracking.sms-queued',
        'Delivery',
        deliveryId,
        {
          after: { version: link.version },
        },
      );
      return this.readState(m, deliveryId);
    });
  }

  async optOut(token: string) {
    if (/^[a-f0-9]{64}$/.test(token))
      await this.db.query(
        `UPDATE delivery_tracking_sms SET "optedOutAt"=clock_timestamp()
          WHERE "linkHash"=$1 AND "optedOutAt" IS NULL`,
        [sha256Hex(token)],
      );
    return { message: 'Tracking text opt-out request recorded' };
  }

  private requireEnabled() {
    if (!this.origin)
      throw new ServiceUnavailableException('Tracking SMS is unavailable');
  }

  private async recipient(m: EntityManager, deliveryId: string, write = false) {
    const [result]: { phone: string; eligible: boolean }[] = await m.query(
      `SELECT r.phone, (d.status NOT IN ('CANCELLED','RETURNED','COMPLETED') AND
          (d."businessId" IS NULL OR b.status='active')) AS eligible
        FROM deliveries d JOIN recipients r ON r."deliveryId"=d.id
        LEFT JOIN businesses b ON b.id=d."businessId" WHERE d.id=$1
        ${write ? 'FOR UPDATE OF d' : ''}`,
      [deliveryId],
    );
    if (!result) throw new NotFoundException('Delivery unavailable');
    const phone = result.phone.replace(/[\s()-]/g, '');
    if (write && !result.eligible)
      throw new ConflictException('Delivery is ineligible for tracking SMS');
    if (write && !this.twilio?.permits(phone))
      throw new BadRequestException('Recipient phone is unavailable for SMS');
    return phone;
  }

  private async readState(
    m: EntityManager,
    deliveryId: string,
  ): Promise<TrackingSmsResponseDto> {
    const [record]: {
      status: TrackingSmsStatus;
      messageSid: string | null;
      phoneHash: string;
    }[] = await m.query(
      'SELECT status, "messageSid", "phoneHash" FROM delivery_tracking_sms WHERE "deliveryId"=$1',
      [deliveryId],
    );
    return {
      enabled: true,
      status: record?.status ?? 'unrecorded',
      messageSid: record?.messageSid ?? null,
      optedOut: record ? await this.isOptedOut(m, record.phoneHash) : false,
    };
  }

  private async isOptedOut(m: EntityManager, phoneHash: string) {
    const rows: unknown[] = await m.query(
      'SELECT 1 FROM delivery_tracking_sms WHERE "phoneHash"=$1 AND "optedOutAt" IS NOT NULL LIMIT 1',
      [phoneHash],
    );
    return rows.length > 0;
  }

  private encrypt(deliveryId: string, token: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key!, nonce);
    cipher.setAAD(Buffer.from(deliveryId));
    const encrypted = Buffer.concat([
      cipher.update(token, 'utf8'),
      cipher.final(),
    ]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]);
  }

  private decrypt(job: SendAttempt) {
    const data = job.encryptedToken;
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.key!,
      data.subarray(0, 12),
    );
    decipher.setAAD(Buffer.from(job.deliveryId));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([
      decipher.update(data.subarray(28)),
      decipher.final(),
    ]).toString('utf8');
  }

  private async take(): Promise<SendAttempt | 'processed' | undefined> {
    return await this.db.transaction(async (m) => {
      const [job]: (SendAttempt & {
        status: TrackingSmsStatus;
        eligible: boolean;
      })[] = await m.query(`
        SELECT n."deliveryId", n.status, n."phoneHash", n."encryptedToken", n.attempts, n."trackingVersion", r.phone,
          (NOT l.revoked AND l.version=n."trackingVersion" AND l."expiresAt">clock_timestamp()
            AND n."sendUntil">clock_timestamp() AND d.status NOT IN ('CANCELLED','RETURNED','COMPLETED')
            AND (d."businessId" IS NULL OR b.status='active')) AS eligible
        FROM delivery_tracking_sms n
        JOIN deliveries d ON d.id=n."deliveryId" JOIN recipients r ON r."deliveryId"=d.id
        JOIN delivery_tracking_links l ON l."deliveryId"=d.id LEFT JOIN businesses b ON b.id=d."businessId"
        WHERE n.status IN ('pending','sending') AND n."availableAt"<=clock_timestamp()
        ORDER BY n."availableAt", n."deliveryId" LIMIT 1 FOR UPDATE OF n SKIP LOCKED
      `);
      if (!job) return undefined;
      if (job.status === 'sending') {
        await this.finish(m, job.deliveryId, 'unknown');
        return 'processed';
      }
      if (!job.eligible || (await this.isOptedOut(m, job.phoneHash))) {
        await this.finish(m, job.deliveryId, 'suppressed');
        return 'processed';
      }
      await m.query(
        `UPDATE delivery_tracking_sms SET status='sending', attempts=attempts+1,
            "availableAt"=clock_timestamp()+interval '1 minute' WHERE "deliveryId"=$1`,
        [job.deliveryId],
      );
      return { ...job, attempts: job.attempts + 1 };
    });
  }

  private async drain() {
    for (let i = 0; i < 10; i++) {
      const job = await this.take();
      if (!job) return;
      if (job === 'processed') continue;
      if (await this.isOptedOut(this.db.manager, job.phoneHash)) {
        await this.finish(this.db.manager, job.deliveryId, 'suppressed');
        continue;
      }
      let result: { sid: string };
      try {
        const token = this.decrypt(job);
        result = await this.twilio!.sendTracking(
          job.phone.replace(/[\s()-]/g, ''),
          `${this.origin}/track#${token}`,
        );
      } catch (error) {
        if (
          error instanceof SmsSubmissionError &&
          error.outcome === 'retry' &&
          job.attempts < 3
        ) {
          await this.db.query(
            `UPDATE delivery_tracking_sms SET status='pending', "availableAt"=clock_timestamp()+($2 * interval '1 second')
              WHERE "deliveryId"=$1 AND status='sending'`,
            [job.deliveryId, job.attempts === 1 ? 5 : 15],
          );
        } else {
          await this.finish(
            this.db.manager,
            job.deliveryId,
            error instanceof SmsSubmissionError && error.outcome !== 'unknown'
              ? 'failed'
              : 'unknown',
          );
        }
        continue;
      }
      await this.finish(
        this.db.manager,
        job.deliveryId,
        'submitted',
        result.sid,
      );
    }
  }

  private async finish(
    m: EntityManager,
    deliveryId: string,
    status: TrackingSmsStatus,
    sid: string | null = null,
  ) {
    await m.query(
      `UPDATE delivery_tracking_sms SET status=$2, "messageSid"=$3, "encryptedToken"=NULL, "availableAt"=NULL
         WHERE "deliveryId"=$1 AND status IN ('pending','sending')`,
      [deliveryId, status, sid],
    );
  }
}
