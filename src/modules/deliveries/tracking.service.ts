import {
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { randomBytes, randomInt } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { AuditService } from '../audit/audit.service';
import { OTP_PROVIDER, type OtpProvider } from '../auth/otp/otp-provider';
import { OTP_STATE, sha256Hex, type OtpState } from '../auth/otp/otp-state';
import { TwilioSms } from '../auth/otp/twilio-sms';
import {
  OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
  RATE_LIMIT_WINDOW_MS,
} from '../auth/auth.service';
import { Delivery, DeliveryStatus } from './entities/delivery.entity';
import {
  ClaimTrackingDto,
  ManageTrackingDto,
  TrackingLinkResponseDto,
  TrackingResponseDto,
} from './dto/tracking.dto';

interface Link {
  deliveryId: string;
  tokenHash: string;
  expiresAt: Date;
  version: number;
  revoked: boolean;
}

@Injectable()
export class TrackingService {
  constructor(
    private readonly db: DataSource,
    private readonly audit: AuditService,
    @Inject(OTP_STATE) private readonly state: OtpState,
    @Inject(OTP_PROVIDER) private readonly provider: OtpProvider,
  ) {}

  async management(
    deliveryId: string,
    userId: string,
  ): Promise<TrackingLinkResponseDto> {
    return this.db.transaction(async (m) => {
      await this.authorizeManagement(m, deliveryId, userId, false);
      return this.linkState(m, deliveryId);
    });
  }

  async manage(deliveryId: string, userId: string, dto: ManageTrackingDto) {
    return this.db.transaction(async (m) => {
      await this.authorizeManagement(m, deliveryId, userId, true);
      const current = await this.linkState(m, deliveryId);
      if (current.version !== dto.expectedVersion)
        throw new ConflictException(
          'Tracking link changed; reload before retrying',
        );
      if (dto.action === 'revoke' && current.revoked)
        return { ...current, token: null };
      return this.replaceLink(
        m,
        deliveryId,
        userId,
        current.version + 1,
        dto.action === 'revoke',
        current.revoked,
      );
    });
  }

  async issueSmsLink(m: EntityManager, deliveryId: string, userId: string) {
    await this.authorizeManagement(m, deliveryId, userId, true);
    const current = await this.linkState(m, deliveryId);
    if (
      !current.revoked &&
      current.expiresAt &&
      current.expiresAt.getTime() > Date.now()
    )
      throw new ConflictException(
        'Revoke the existing tracking link before sending a new one by SMS',
      );
    return await this.replaceLink(
      m,
      deliveryId,
      userId,
      current.version + 1,
      false,
      current.revoked,
    );
  }

  private async replaceLink(
    m: EntityManager,
    deliveryId: string,
    userId: string,
    version: number,
    revoked: boolean,
    wasRevoked: boolean,
  ) {
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60_000);
    await m.query(
      `INSERT INTO delivery_tracking_links ("deliveryId","tokenHash","expiresAt",version,revoked)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT ("deliveryId") DO UPDATE SET
        "tokenHash"=EXCLUDED."tokenHash", "expiresAt"=EXCLUDED."expiresAt", version=EXCLUDED.version, revoked=EXCLUDED.revoked`,
      [deliveryId, sha256Hex(token), expiresAt, version, revoked],
    );
    await m.query(
      'DELETE FROM delivery_recipient_access WHERE "deliveryId"=$1',
      [deliveryId],
    );
    await this.audit.recordWithManager(
      m,
      userId,
      revoked ? 'tracking.revoke' : 'tracking.rotate',
      'Delivery',
      deliveryId,
      {
        before: { version: version - 1, revoked: wasRevoked },
        after: { version, revoked },
      },
    );
    return {
      version,
      expiresAt,
      revoked,
      claimed: false,
      token: revoked ? null : token,
    };
  }

  async read(
    token: string,
    page: PaginationQueryDto,
    ip: string,
    userId?: string,
  ): Promise<TrackingResponseDto> {
    const fingerprint = sha256Hex(token);
    try {
      await this.limit(`tracking:read:${ip}`, 120, 60_000);
    } catch (error) {
      await this.accessLog(
        fingerprint,
        error instanceof HttpException && error.getStatus() === 429
          ? 'rate_limited'
          : 'denied',
      );
      throw error;
    }
    const result = await this.db.transaction(async (m) => {
      const link = await this.findLink(m, token, 'SHARE');
      if (!link) return null;
      if (userId) {
        const grant: { userId: string }[] = await m.query(
          'SELECT "userId" FROM delivery_recipient_access WHERE "deliveryId"=$1 AND "userId"=$2',
          [link.deliveryId, userId],
        );
        if (!grant.length) return null;
      }
      const delivery = await m
        .getRepository(Delivery)
        .findOneByOrFail({ id: link.deliveryId });
      const events: { status: DeliveryStatus; occurredAt: Date }[] =
        await m.query(
          `SELECT "toStatus" AS status, "occurredAt" FROM delivery_status_history
         WHERE "deliveryId"=$1 ORDER BY "occurredAt" DESC,id DESC LIMIT $2 OFFSET $3`,
          [link.deliveryId, page.take, page.skip],
        );
      return {
        status: delivery.status,
        items: events,
        take: page.take,
        skip: page.skip,
      };
    });
    await this.accessLog(fingerprint, result ? 'allowed' : 'denied');
    if (!result) throw new NotFoundException('Tracking link unavailable');
    return result;
  }

  async sendClaimCode(token: string, userId: string, ip: string) {
    await this.limit(`tracking:claim-send:ip:${ip}`, 30);
    await this.limit(`tracking:claim-send:user:${userId}`, 5);
    const target = await this.db.transaction(async (m) => {
      const link = await this.requireLink(m, token);
      const [recipient]: { phone: string }[] = await m.query(
        'SELECT phone FROM recipients WHERE "deliveryId"=$1',
        [link.deliveryId],
      );
      const phone = recipient.phone.replace(/[\s()-]/g, '');
      if (this.provider instanceof TwilioSms) {
        const [account]: { phone: string }[] = await m.query(
          'SELECT phone FROM users WHERE id=$1',
          [userId],
        );
        if (account.phone.replace(/[\s()-]/g, '') !== phone) {
          const consent: unknown[] = await m.query(
            `SELECT 1 FROM delivery_tracking_sms s
            WHERE s."deliveryId"=$1 AND NOT EXISTS (SELECT 1 FROM delivery_tracking_sms o
              WHERE o."phoneHash"=s."phoneHash" AND o."optedOutAt" IS NOT NULL)`,
            [link.deliveryId],
          );
          if (consent.length === 0)
            throw new ForbiddenException('Recipient SMS consent is required');
        }
      }
      return { link, phone };
    });
    await this.limit(`tracking:claim-send:phone:${target.phone}`, 5);
    await this.limit('tracking:claim-send:global', 1000);
    const code = String(randomInt(100_000, 1_000_000));
    try {
      await this.provider.send(target.phone, code);
      await this.state.requestChallenge(
        this.challengeKey(target.link, userId, target.phone),
        sha256Hex(code),
        OTP_TTL_MS,
      );
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 429)
        throw error;
      throw new ServiceUnavailableException(
        'Recipient verification unavailable',
      );
    }
    return { message: 'Verification code sent to the delivery recipient' };
  }

  async claim(
    token: string,
    userId: string,
    dto: ClaimTrackingDto,
    ip: string,
  ) {
    await this.limit(`tracking:claim-check:ip:${ip}`, 60);
    await this.limit(`tracking:claim-check:user:${userId}`, 10);
    return this.db.transaction(async (m) => {
      const link = await this.requireLink(m, token);
      await this.activeUser(m, userId);
      const [existing]: { userId: string }[] = await m.query(
        'SELECT "userId" FROM delivery_recipient_access WHERE "deliveryId"=$1',
        [link.deliveryId],
      );
      if (existing?.userId === userId)
        return { message: 'Recipient access linked' };
      if (existing)
        throw new ConflictException(
          'Recipient access already linked; ask the sender to replace the link',
        );
      const [recipient]: { phone: string }[] = await m.query(
        'SELECT phone FROM recipients WHERE "deliveryId"=$1',
        [link.deliveryId],
      );
      let consumed: string;
      try {
        consumed = await this.state.consumeChallenge(
          this.challengeKey(link, userId, recipient.phone),
          sha256Hex(dto.code),
          OTP_MAX_ATTEMPTS,
        );
      } catch {
        throw new ServiceUnavailableException(
          'Recipient verification unavailable',
        );
      }
      if (consumed !== 'ok')
        throw new UnauthorizedException(
          'Invalid or expired recipient verification',
        );
      await m.query(
        'INSERT INTO delivery_recipient_access ("deliveryId","userId") VALUES ($1,$2)',
        [link.deliveryId, userId],
      );
      await this.audit.recordWithManager(
        m,
        userId,
        'tracking.claim',
        'Delivery',
        link.deliveryId,
      );
      return { message: 'Recipient access linked' };
    });
  }

  async removeClaim(token: string, userId: string) {
    return this.db.transaction(async (m) => {
      const link = await this.requireLink(m, token);
      const removed: unknown[] = await m.query(
        'DELETE FROM delivery_recipient_access WHERE "deliveryId"=$1 AND "userId"=$2 RETURNING "deliveryId"',
        [link.deliveryId, userId],
      );
      if (removed.length)
        await this.audit.recordWithManager(
          m,
          userId,
          'tracking.unclaim',
          'Delivery',
          link.deliveryId,
        );
      return { message: 'Recipient account access removed' };
    });
  }

  private challengeKey(link: Link, userId: string, phone: string) {
    return `recipient-claim:${link.deliveryId}:${link.tokenHash}:${userId}:${phone}`;
  }

  private async limit(
    key: string,
    count: number,
    window = RATE_LIMIT_WINDOW_MS,
  ) {
    let allowed: boolean;
    try {
      allowed = await this.state.checkLimit(key, count, window);
    } catch {
      throw new ServiceUnavailableException('Tracking temporarily unavailable');
    }
    if (!allowed)
      throw new HttpException(
        'Too many tracking requests',
        HttpStatus.TOO_MANY_REQUESTS,
      );
  }

  private async accessLog(fingerprint: string, outcome: string) {
    await this.db.query(
      'INSERT INTO tracking_access_logs (fingerprint,outcome) VALUES ($1,$2)',
      [fingerprint, outcome],
    );
  }

  private async findLink(
    m: EntityManager,
    token: string,
    lock: 'SHARE' | 'UPDATE',
  ): Promise<Link | null> {
    if (!/^[0-9a-f]{64}$/.test(token)) return null;
    const rows: Link[] = await m.query(
      `SELECT * FROM delivery_tracking_links WHERE "tokenHash"=$1
      AND NOT revoked AND "expiresAt">clock_timestamp() FOR ${lock}`,
      [sha256Hex(token)],
    );
    return rows[0] ?? null;
  }

  private async requireLink(m: EntityManager, token: string) {
    const link = await this.findLink(m, token, 'UPDATE');
    if (!link) throw new NotFoundException('Tracking link unavailable');
    return link;
  }

  private async linkState(
    m: EntityManager,
    id: string,
  ): Promise<TrackingLinkResponseDto> {
    const [link]: Link[] = await m.query(
      'SELECT * FROM delivery_tracking_links WHERE "deliveryId"=$1',
      [id],
    );
    const grant: unknown[] = await m.query(
      'SELECT 1 FROM delivery_recipient_access WHERE "deliveryId"=$1',
      [id],
    );
    return {
      version: link?.version ?? 0,
      expiresAt: link?.expiresAt ?? null,
      revoked: link?.revoked ?? true,
      claimed: grant.length > 0,
    };
  }

  private async activeUser(m: EntityManager, userId: string) {
    const users: unknown[] = await m.query(
      `SELECT 1 FROM users WHERE id=$1 AND status='active' AND "deletedAt" IS NULL`,
      [userId],
    );
    if (!users.length) throw new UnauthorizedException('Account unavailable');
  }

  private async authorizeManagement(
    m: EntityManager,
    id: string,
    userId: string,
    write: boolean,
  ) {
    const delivery = await m.getRepository(Delivery).findOne({
      where: { id },
      ...(write ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!delivery) throw new NotFoundException('Delivery not found');
    await this.activeUser(m, userId);
    const [rights]: { admin: boolean; member: boolean; active: boolean }[] =
      await m.query(
        `SELECT
      EXISTS(SELECT 1 FROM admin_role_assignments WHERE "userId"=$1 AND active AND role IN ('admin','super_admin')) AS admin,
      EXISTS(SELECT 1 FROM business_members WHERE "businessId"=$2 AND "userId"=$1 AND status='active' AND "deletedAt" IS NULL) AS member,
      EXISTS(SELECT 1 FROM businesses WHERE id=$2 AND status='active') AS active`,
        [userId, delivery.businessId],
      );
    const owner = delivery.businessId
      ? rights.member
      : delivery.createdByUserId === userId;
    if (!(rights.admin || owner))
      throw new NotFoundException(
        'Delivery unavailable for tracking management',
      );
    if (write && delivery.businessId && !rights.active)
      throw new ForbiddenException('Business is suspended');
  }
}
