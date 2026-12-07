import {
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker } from 'bullmq';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import type { AuditRequestContext } from '../audit/audit-request-context';
import type {
  DriverChargeListQueryDto,
  DriverChargeResolutionDto,
  DriverChargeResponseDto,
} from './dto/driver-charges.dto';
import { LedgerService } from './ledger.service';

const queueName = 'driver-charges';
const columns = `c.id, c."driverId", u."displayName" AS "driverName", c."chargeType",
  c."periodStart"::text AS "periodStart", c.amount::text AS amount, c.currency, c.status,
  c.version, c.reference, c."resolvedAt", c."createdAt"`;

// Creates the current Beirut period's charge for active drivers on a plan of this type.
// The assignment in effect at period start wins; a driver whose first plan starts within
// the period pays that period in full (ADR-23, no proration). A daily day already covered
// by a monthly charge is skipped, so a mid-month switch never charges twice.
const generateSql = `
  WITH clock AS (
    SELECT $1::timestamptz AS now, ($1::timestamptz AT TIME ZONE 'Asia/Beirut')::date AS today
  ), period AS (
    SELECT CASE WHEN $2 = 'monthly' THEN date_trunc('month', today)::date ELSE today END AS start, now
    FROM clock
  ), candidates AS (
    SELECT gen_random_uuid() AS id, dp.id AS "driverId", a.id AS "planAssignmentId",
      p.start AS "periodStart", (pl.components->'recurringCharge'->>'amountMinorUnits')::bigint AS amount
    FROM period p
    JOIN driver_profiles dp ON dp.active
    JOIN users u ON u.id = dp."userId" AND u.status = 'active' AND u."deletedAt" IS NULL
    JOIN LATERAL (
      SELECT a.id, a."planId" FROM driver_plan_assignments a
      WHERE a."driverId" = dp.id AND a."effectiveFrom" <= p.now
        AND (a."effectiveTo" IS NULL OR a."effectiveTo" > (p.start::timestamp AT TIME ZONE 'Asia/Beirut'))
      ORDER BY a."effectiveFrom" LIMIT 1
    ) a ON true
    JOIN driver_compensation_plans pl ON pl.id = a."planId"
    WHERE pl.components->'recurringCharge'->>'type' = upper($2)
      AND (pl.components->'recurringCharge'->>'amountMinorUnits')::bigint > 0
      AND NOT ($2 = 'daily' AND EXISTS (
        SELECT 1 FROM driver_charges m WHERE m."driverId" = dp.id AND m."chargeType" = 'monthly'
          AND m."periodStart" = date_trunc('month', p.start)::date))
  )
  INSERT INTO driver_charges (id, "driverId", "planAssignmentId", "chargeType", "periodStart", amount)
  SELECT id, "driverId", "planAssignmentId", $2, "periodStart", amount FROM candidates
  ON CONFLICT ("driverId", "chargeType", "periodStart") DO NOTHING
  RETURNING id, "driverId", "chargeType", "periodStart"::text AS "periodStart", amount::text AS amount`;

type Created = {
  id: string;
  driverId: string;
  chargeType: 'daily' | 'monthly';
  periodStart: string;
  amount: string;
};

@Injectable()
export class DriverChargesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DriverChargesService.name);
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    private readonly source: DataSource,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit() {
    if (this.config.get<string>('DRIVER_CHARGES_SCHEDULER') === 'off') return;
    const connection = {
      host: this.config.getOrThrow<string>('redis.host'),
      port: Number(this.config.getOrThrow('redis.port')),
      password: this.config.get<string>('redis.password'),
    };
    this.queue = new Queue(queueName, { connection });
    this.queue.on('error', () =>
      this.logger.error('Driver charge queue unavailable'),
    );
    // Hourly, so a restart or a driver activated later in the day is still charged.
    await this.queue.upsertJobScheduler(
      queueName,
      { every: 3_600_000, immediately: true },
      { opts: { removeOnComplete: true, removeOnFail: 10 } },
    );
    this.worker = new Worker(queueName, async () => this.generate(), {
      connection,
    });
    this.worker.on('error', () =>
      this.logger.error('Driver charge worker unavailable'),
    );
    this.worker.on('failed', () =>
      this.logger.error('Driver charge generation failed'),
    );
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
  }

  async generate(now = new Date()) {
    return await this.source.transaction(async (manager) => {
      await manager.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('driver-charges', 0))",
      );
      let created = 0;
      // Monthly first so the daily pass sees a month that is already covered.
      for (const type of ['monthly', 'daily'] as const) {
        const rows: Created[] = await manager.query(generateSql, [
          now.toISOString(),
          type,
        ]);
        for (const row of rows)
          await this.ledger.postWithManager(manager, {
            kind: 'charge',
            sourceId: row.id,
            createdById: null,
            occurredAt: now.toISOString(),
            entries: [
              {
                entryType:
                  type === 'daily'
                    ? 'DRIVER_DAILY_CHARGE'
                    : 'DRIVER_MONTHLY_CHARGE',
                amount: row.amount,
                currency: 'USD',
                beneficiaryType: 'platform',
                driverId: row.driverId,
                periodStart: row.periodStart,
              },
            ],
          });
        created += rows.length;
      }
      return { created };
    });
  }

  async list(query: DriverChargeListQueryDto, userId?: string) {
    const params: unknown[] = [query.take, query.skip];
    const where: string[] = [];
    if (query.status) where.push(`c.status = $${params.push(query.status)}`);
    if (query.driverId)
      where.push(`c."driverId" = $${params.push(query.driverId)}::uuid`);
    if (userId) where.push(`dp."userId" = $${params.push(userId)}::uuid`);
    const items: DriverChargeResponseDto[] = await this.source.query(
      `SELECT ${columns} FROM driver_charges c
        JOIN driver_profiles dp ON dp.id = c."driverId" JOIN users u ON u.id = dp."userId"
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY (c.status = 'pending') DESC, c."periodStart" DESC, c.id
        LIMIT $1 OFFSET $2`,
      params,
    );
    return { items, take: query.take, skip: query.skip };
  }

  async resolve(
    id: string,
    outcome: 'paid' | 'waived',
    dto: DriverChargeResolutionDto,
    actorId: string,
    context?: AuditRequestContext,
  ): Promise<DriverChargeResponseDto> {
    try {
      return await this.source.transaction(async (manager) => {
        const [charge] = await manager.query(
          `SELECT id, "driverId", status, version, amount::text AS amount
            FROM driver_charges WHERE id = $1 FOR UPDATE`,
          [id],
        );
        if (!charge) throw new NotFoundException('Driver charge not found');
        if (
          charge.status !== 'pending' ||
          charge.version !== dto.expectedVersion
        )
          throw new ConflictException(
            'Driver charge changed. Refresh and review it again.',
          );
        if (outcome === 'waived')
          await this.reverse(manager, id, actorId, dto.reference.trim());
        await manager.query(
          `UPDATE driver_charges SET status = $2, reference = $3, "resolvedById" = $4,
            "resolvedAt" = now(), version = version + 1 WHERE id = $1`,
          [id, outcome, dto.reference.trim(), actorId],
        );
        await this.audit.recordWithManager(
          manager,
          actorId,
          `driver-charge.${outcome === 'paid' ? 'paid' : 'waived'}`,
          'DriverCharge',
          id,
          {
            before: { status: 'pending', version: charge.version },
            after: {
              status: outcome,
              amount: charge.amount,
              reference: dto.reference.trim(),
            },
            ipAddress: context?.ipAddress,
            userAgent: context?.userAgent,
          },
        );
        const [row] = await manager.query(
          `SELECT ${columns} FROM driver_charges c JOIN driver_profiles dp ON dp.id = c."driverId"
            JOIN users u ON u.id = dp."userId" WHERE c.id = $1`,
          [id],
        );
        return row;
      });
    } catch (error) {
      if (
        error instanceof QueryFailedError &&
        (error.driverError as { code?: string }).code === '23505'
      )
        throw new ConflictException('This cash reference is already in use');
      throw error;
    }
  }

  // A waiver forgoes the receivable: reverse the charge row, never delete it (ADR-28).
  private async reverse(
    manager: EntityManager,
    chargeId: string,
    actorId: string,
    reason: string,
  ) {
    const [entry] = await manager.query(
      `SELECT id, "entryType", amount::text AS amount, "driverId", "periodStart"::text AS "periodStart"
        FROM ledger_entries WHERE "referenceId" = $1
          AND "entryType" IN ('DRIVER_DAILY_CHARGE','DRIVER_MONTHLY_CHARGE')`,
      [chargeId],
    );
    if (!entry) throw new ConflictException('Charge ledger entry is missing');
    await this.ledger.postWithManager(manager, {
      kind: 'reversal',
      sourceId: entry.id,
      createdById: actorId,
      occurredAt: new Date().toISOString(),
      entries: [
        {
          entryType: 'REVERSAL',
          amount: entry.amount,
          currency: 'USD',
          beneficiaryType: 'platform',
          driverId: entry.driverId,
          periodStart: entry.periodStart,
          reversesEntryId: entry.id,
          description: `Driver charge waived: ${reason}`,
        },
      ],
    });
  }
}
