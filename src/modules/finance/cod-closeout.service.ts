import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { parseMoney } from '../../common/money/money';
import { paginated } from '../../common/dto/pagination.dto';
import { AuditService } from '../audit/audit.service';
import type { AuditRequestContext } from '../audit/audit-request-context';
import type {
  CloseoutCashDto,
  CloseoutDiscrepancyDto,
  CloseoutLegacyDto,
  CloseoutListQueryDto,
  CloseoutReserveDto,
  PayoutType,
} from './dto/cod-closeout.dto';
import { LedgerService } from './ledger.service';
import type { LedgerEntryInput } from './ledger-event';

const cleared = `status = 'COMPLETED' AND reviewed AND "cashRemaining" = 0 AND NOT disputed`;
const senderDue = `(principal - fee + "feePaid" - "priorSenderPaid" - "senderClaimed")`;
const driverFunded = `(principal - fee + "feePaid" - least("senderApplied", 0) >= 0)`;
const driverDue = `(earning - "priorDriverPaid" - "driverClaimed")`;

type Payout = {
  id: string;
  beneficiaryType: PayoutType;
  beneficiaryId: string;
  amount: string;
  status: 'reserved' | 'paid' | 'void';
  reference: string | null;
};

@Injectable()
export class CodCloseoutService {
  constructor(
    private readonly source: DataSource,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  private async write<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.source.transaction(async (manager) => {
        // One finance desk commits money movements against a consistent set of claims.
        await manager.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('cod-closeout', 0))",
        );
        return await work(manager);
      });
    } catch (error) {
      if (error instanceof QueryFailedError) {
        const code = (error.driverError as { code?: string }).code;
        if (code === '23505')
          throw new ConflictException(
            'This cash or payout reference is already in use',
          );
        if (code === '23514')
          throw new ConflictException('Cash closeout does not reconcile');
      }
      throw error;
    }
  }

  private positive(value: string) {
    const amount = parseMoney(value, 'amount');
    if (amount <= 0n) throw new BadRequestException('Amount must be positive');
    return amount;
  }

  private actualTime(value?: string) {
    if (value && !/(Z|[+-]\d\d:\d\d)$/.test(value))
      throw new BadRequestException('Cash time must include a time zone');
    const time = value ? new Date(value) : new Date();
    if (!Number.isFinite(time.getTime()) || time.getTime() > Date.now())
      throw new BadRequestException('Cash time must be in the past');
    return time;
  }

  private async record(
    manager: EntityManager,
    actor: string,
    action: string,
    id: string,
    context?: AuditRequestContext,
    businessId?: string | null,
  ) {
    await this.audit.recordWithManager(
      manager,
      actor,
      `cod.${action}`,
      'CodCloseout',
      id,
      { ...context, businessId },
    );
  }

  async handIn(
    receiptId: string,
    dto: CloseoutCashDto,
    actor: string,
    context?: AuditRequestContext,
  ) {
    const amount = this.positive(dto.amount);
    const time = this.actualTime(dto.occurredAt);
    return await this.write(async (manager) => {
      const [existing] = await manager.query(
        'SELECT * FROM cod_hand_ins WHERE id=$1',
        [dto.id],
      );
      if (existing) {
        if (
          existing.receiptId !== receiptId ||
          existing.amount !== dto.amount ||
          existing.reference !== dto.reference.trim() ||
          (dto.occurredAt && existing.occurredAt.getTime() !== time.getTime())
        )
          throw new ConflictException('Conflicting hand-in retry');
        return { id: dto.id };
      }
      const [receipt] = await manager.query(
        'SELECT r.remaining, d."businessId" FROM cod_receipt_balances r JOIN deliveries d ON d.id = r."deliveryId" WHERE r.id=$1',
        [receiptId],
      );
      if (!receipt) throw new NotFoundException('Receipt not found');
      if (amount > BigInt(receipt.remaining))
        throw new ConflictException(
          'Hand-in exceeds cash remaining on this receipt',
        );
      await manager.query(
        'INSERT INTO cod_hand_ins (id,"receiptId",amount,reference,"actorUserId","occurredAt") VALUES ($1,$2,$3,$4,$5,$6)',
        [dto.id, receiptId, dto.amount, dto.reference.trim(), actor, time],
      );
      await this.record(
        manager,
        actor,
        'hand-in',
        dto.id,
        context,
        receipt.businessId,
      );
      return { id: dto.id };
    });
  }

  async discrepancy(
    receiptId: string,
    dto: CloseoutDiscrepancyDto,
    actor: string,
    context?: AuditRequestContext,
  ) {
    const amount = this.positive(dto.amount);
    const time = this.actualTime(dto.occurredAt);
    return await this.write(async (manager) => {
      const [existing] = await manager.query(
        'SELECT * FROM cod_discrepancies WHERE id=$1',
        [dto.id],
      );
      if (existing) {
        if (
          existing.receiptId !== receiptId ||
          existing.kind !== dto.kind ||
          existing.amount !== dto.amount ||
          existing.reference !== dto.reference.trim() ||
          (dto.occurredAt && existing.occurredAt.getTime() !== time.getTime())
        )
          throw new ConflictException('Conflicting discrepancy retry');
        return { id: dto.id };
      }
      const [receipt] = await manager.query(
        'SELECT r.remaining, d."businessId" FROM cod_receipt_balances r JOIN deliveries d ON d.id = r."deliveryId" WHERE r.id=$1',
        [receiptId],
      );
      if (!receipt) throw new NotFoundException('Receipt not found');
      if (dto.kind === 'shortage' && amount > BigInt(receipt.remaining))
        throw new ConflictException('Shortage exceeds unremitted cash');
      await manager.query(
        'INSERT INTO cod_discrepancies (id,"receiptId",kind,amount,reference,"actorUserId","occurredAt") VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [
          dto.id,
          receiptId,
          dto.kind,
          dto.amount,
          dto.reference.trim(),
          actor,
          time,
        ],
      );
      await this.record(
        manager,
        actor,
        'discrepancy-open',
        dto.id,
        context,
        receipt.businessId,
      );
      return { id: dto.id };
    });
  }

  async resolveDiscrepancy(
    id: string,
    reference: string,
    actor: string,
    context?: AuditRequestContext,
  ) {
    return await this.write(async (manager) => {
      const [row] = await manager.query(
        'SELECT x.*, r.remaining, d."businessId" FROM cod_discrepancies x JOIN cod_receipt_balances r ON r.id=x."receiptId" JOIN deliveries d ON d.id=r."deliveryId" WHERE x.id=$1',
        [id],
      );
      if (!row) throw new NotFoundException('Discrepancy not found');
      if (row.resolvedAt) {
        if (row.resolutionReference !== reference.trim())
          throw new ConflictException('Discrepancy already resolved');
        return { id };
      }
      if (row.kind === 'shortage' && BigInt(row.remaining) !== 0n)
        throw new ConflictException(
          'Record the missing hand-in before resolving the shortage',
        );
      await manager.query(
        'UPDATE cod_discrepancies SET "resolvedAt"=now(), "resolutionReference"=$2 WHERE id=$1',
        [id, reference.trim()],
      );
      await this.record(
        manager,
        actor,
        'discrepancy-resolved',
        id,
        context,
        row.businessId,
      );
      return { id };
    });
  }

  private async feeEntry(manager: EntityManager, deliveryId: string) {
    const [fee] = await manager.query(
      `SELECT e.* FROM ledger_entries e WHERE e."deliveryId"=$1 AND e."entryType"='DELIVERY_FEE_CHARGED'
      AND NOT EXISTS (SELECT 1 FROM ledger_entries r WHERE r."reversesEntryId"=e.id)`,
      [deliveryId],
    );
    if (!fee) throw new ConflictException('No active sender fee found');
    return fee as LedgerEntryInput & { id: string };
  }

  async feePayment(
    deliveryId: string,
    dto: CloseoutCashDto,
    actor: string,
    context?: AuditRequestContext,
  ) {
    const amount = this.positive(dto.amount);
    const time = this.actualTime(dto.occurredAt);
    return await this.write(async (manager) => {
      const [existing] = await manager.query(
        'SELECT * FROM cod_fee_payments WHERE id=$1',
        [dto.id],
      );
      if (existing) {
        if (
          existing.deliveryId !== deliveryId ||
          existing.amount !== dto.amount ||
          existing.reference !== dto.reference.trim() ||
          (dto.occurredAt && existing.occurredAt.getTime() !== time.getTime())
        )
          throw new ConflictException('Conflicting sender fee payment retry');
        return { id: dto.id };
      }
      const [row] = await manager.query(
        `SELECT c.*, ${senderDue} due FROM cod_closeout_deliveries c WHERE id=$1 AND status='COMPLETED' AND reviewed`,
        [deliveryId],
      );
      if (!row)
        throw new NotFoundException(
          'Completed delivery with reviewed terms not found',
        );
      const [reservation] = await manager.query(
        `SELECT id FROM cod_payouts WHERE "beneficiaryType"=$1 AND "beneficiaryId"=$2 AND status='reserved'`,
        [row.senderType, row.senderId],
      );
      if (reservation || amount > -BigInt(row.due))
        throw new ConflictException(
          'Payment exceeds the open sender fee or the sender has a reserved payout',
        );
      const fee = await this.feeEntry(manager, deliveryId);
      await manager.query(
        'INSERT INTO cod_fee_payments (id,"deliveryId",amount,reference,"actorUserId","occurredAt") VALUES ($1,$2,$3,$4,$5,$6)',
        [dto.id, deliveryId, dto.amount, dto.reference.trim(), actor, time],
      );
      await this.ledger.postWithManager(
        manager,
        {
          kind: 'adjustment',
          sourceId: dto.id,
          createdById: actor,
          occurredAt: time.toISOString(),
          entries: [
            {
              entryType: 'ADJUSTMENT',
              currency: 'USD',
              amount: dto.amount,
              beneficiaryType: fee.beneficiaryType,
              beneficiaryUserId: fee.beneficiaryUserId,
              beneficiaryBusinessId: fee.beneficiaryBusinessId,
              deliveryId,
              adjustsEntryId: fee.id,
              description: 'Verified sender fee payment',
            },
          ],
        },
        context,
      );
      await this.record(
        manager,
        actor,
        'sender-fee-payment',
        dto.id,
        context,
        fee.beneficiaryBusinessId,
      );
      return { id: dto.id };
    });
  }

  private async settlement(
    manager: EntityManager,
    payout: Pick<Payout, 'id' | 'beneficiaryType' | 'beneficiaryId' | 'amount'>,
    actor: string,
    time: Date,
    context?: AuditRequestContext,
  ) {
    let userId =
      payout.beneficiaryType === 'user' ? payout.beneficiaryId : null;
    if (payout.beneficiaryType === 'driver') {
      const [driver] = await manager.query(
        'SELECT "userId" FROM driver_profiles WHERE id=$1',
        [payout.beneficiaryId],
      );
      if (!driver)
        throw new ConflictException('Driver payout beneficiary missing');
      userId = driver.userId;
    }
    await this.ledger.postWithManager(
      manager,
      {
        kind: 'settlement',
        sourceId: payout.id,
        createdById: actor,
        occurredAt: time.toISOString(),
        entries: [
          {
            entryType: 'SETTLEMENT',
            currency: 'USD',
            amount: payout.amount,
            beneficiaryType:
              payout.beneficiaryType === 'business' ? 'business' : 'user',
            beneficiaryUserId: userId,
            beneficiaryBusinessId:
              payout.beneficiaryType === 'business'
                ? payout.beneficiaryId
                : null,
            driverId:
              payout.beneficiaryType === 'driver' ? payout.beneficiaryId : null,
          },
        ],
      },
      context,
    );
  }

  async reviewLegacy(
    deliveryId: string,
    dto: CloseoutLegacyDto,
    actor: string,
    context?: AuditRequestContext,
  ) {
    const senderPaid = parseMoney(dto.senderPaid, 'senderPaid');
    const driverPaid = parseMoney(dto.driverPaid, 'driverPaid');
    if (
      senderPaid > 0n !== !!dto.senderPaidAt ||
      driverPaid > 0n !== !!dto.driverPaidAt
    )
      throw new BadRequestException(
        'Supply a paid date for each positive prior payout',
      );
    const senderPaidAt = dto.senderPaidAt
      ? this.actualTime(dto.senderPaidAt)
      : null;
    const driverPaidAt = dto.driverPaidAt
      ? this.actualTime(dto.driverPaidAt)
      : null;
    return await this.write(async (manager) => {
      const [existing] = await manager.query(
        'SELECT * FROM cod_legacy_reviews WHERE id=$1',
        [dto.id],
      );
      if (existing) {
        if (
          existing.deliveryId !== deliveryId ||
          existing.reference !== dto.reference.trim() ||
          existing.senderPaid !== dto.senderPaid ||
          existing.driverPaid !== dto.driverPaid ||
          existing.senderPaidAt?.getTime() !== senderPaidAt?.getTime() ||
          existing.driverPaidAt?.getTime() !== driverPaidAt?.getTime()
        )
          throw new ConflictException('Conflicting historical review retry');
        return { id: dto.id };
      }
      const [row] = await manager.query(
        `SELECT c.*, d."deliveryFee", d."codAmount", d."businessId",
        (SELECT coalesce(sum(p."feeAmount"),0) FROM delivery_payments p WHERE p."deliveryId"=d.id) AS "feeCash"
        FROM cod_closeout_deliveries c JOIN deliveries d ON d.id=c.id WHERE d.id=$1 AND c.status='COMPLETED' AND NOT c.reviewed`,
        [deliveryId],
      );
      if (
        !row ||
        BigInt(row.feeCash) <= 0n ||
        row.feeCash !== row.deliveryFee ||
        row.principal !== row.codAmount ||
        row.fee !== row.deliveryFee ||
        senderPaid > BigInt(row.principal) ||
        driverPaid > BigInt(row.earning)
      )
        throw new ConflictException(
          'Historical fee and confirmed prior payouts require further review',
        );
      const fee = await this.feeEntry(manager, deliveryId);
      const time = new Date();
      await manager.query(
        'INSERT INTO cod_legacy_reviews (id,"deliveryId",reference,"actorUserId","senderPaid","driverPaid","senderPaidAt","driverPaidAt","occurredAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
        [
          dto.id,
          deliveryId,
          dto.reference.trim(),
          actor,
          dto.senderPaid,
          dto.driverPaid,
          senderPaidAt,
          driverPaidAt,
          time,
        ],
      );
      await this.ledger.postWithManager(
        manager,
        {
          kind: 'reversal',
          sourceId: fee.id,
          createdById: actor,
          occurredAt: time.toISOString(),
          entries: [
            {
              entryType: 'REVERSAL',
              amount: fee.amount,
              currency: 'USD',
              deliveryId,
              beneficiaryType: fee.beneficiaryType,
              beneficiaryUserId: fee.beneficiaryUserId,
              beneficiaryBusinessId: fee.beneficiaryBusinessId,
              reversesEntryId: fee.id,
              description: 'Verified duplicate historical sender fee',
            },
          ],
        },
        context,
      );
      if (senderPaidAt)
        await this.settlement(
          manager,
          {
            id: randomUUID(),
            beneficiaryType: row.senderType,
            beneficiaryId: row.senderId,
            amount: dto.senderPaid,
          },
          actor,
          senderPaidAt,
          context,
        );
      if (driverPaidAt)
        await this.settlement(
          manager,
          {
            id: randomUUID(),
            beneficiaryType: 'driver',
            beneficiaryId: row.driverId,
            amount: dto.driverPaid,
          },
          actor,
          driverPaidAt,
          context,
        );
      await this.record(
        manager,
        actor,
        'historical-fee-review',
        dto.id,
        context,
        row.businessId,
      );
      return { id: dto.id };
    });
  }

  async reserve(
    dto: CloseoutReserveDto,
    actor: string,
    context?: AuditRequestContext,
  ) {
    const expected = parseMoney(dto.expectedAmount, 'expectedAmount');
    return await this.write(async (manager) => {
      const [existing]: Payout[] = await manager.query(
        'SELECT * FROM cod_payouts WHERE id=$1',
        [dto.id],
      );
      if (existing) {
        if (
          existing.beneficiaryType !== dto.beneficiaryType ||
          existing.beneficiaryId !== dto.beneficiaryId ||
          existing.amount !== dto.expectedAmount
        )
          throw new ConflictException('Conflicting payout reservation retry');
        return existing;
      }
      const driver = dto.beneficiaryType === 'driver';
      const [payout]: Payout[] = await manager.query(
        `
        WITH sources AS (
          SELECT id, "createdAt", ${driver ? driverDue : senderDue} due FROM cod_closeout_deliveries
          WHERE ${cleared} AND ${driver ? `"driverId"=$3::uuid AND ${driverFunded} AND ${driverDue}>0` : '"senderType"=$2::text AND "senderId"=$3::uuid'}
        ), credits AS (SELECT coalesce(sum(greatest(due,0)),0) amount FROM sources),
        claims AS (
          SELECT s.id, CASE WHEN due >= 0 THEN due ELSE -least(-due, greatest(c.amount - coalesce(sum(greatest(-due,0)) OVER
            (ORDER BY "createdAt", s.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0),0)) END amount
          FROM sources s CROSS JOIN credits c
        ), reservation AS (
          INSERT INTO cod_payouts (id,"beneficiaryType","beneficiaryId",amount,status,"actorUserId","occurredAt","resolvedAt")
          SELECT $1::uuid,$2::text,$3::uuid,$4::bigint,CASE WHEN $4::bigint=0 THEN 'paid' ELSE 'reserved' END,$5::uuid,now(),CASE WHEN $4::bigint=0 THEN now() END
          WHERE (SELECT amount FROM credits)>0 AND (SELECT sum(amount) FROM claims)=$4::bigint
          AND NOT EXISTS (SELECT 1 FROM cod_payouts WHERE "beneficiaryType"=$2::text AND "beneficiaryId"=$3::uuid AND status='reserved')
          RETURNING *
        ), lines AS (
          INSERT INTO cod_payout_lines ("payoutId","deliveryId",amount)
          SELECT p.id, c.id, c.amount FROM claims c CROSS JOIN reservation p WHERE c.amount<>0
        ) SELECT * FROM reservation`,
        [
          dto.id,
          dto.beneficiaryType,
          dto.beneficiaryId,
          expected.toString(),
          actor,
        ],
      );
      if (!payout)
        throw new ConflictException(
          'Available payout changed, is empty, or already reserved',
        );
      await this.record(
        manager,
        actor,
        expected === 0n ? 'fee-offset' : 'payout-reserved',
        dto.id,
        context,
        dto.beneficiaryType === 'business' ? dto.beneficiaryId : null,
      );
      return payout;
    });
  }

  async finishPayout(
    id: string,
    status: 'paid' | 'void',
    reference: string,
    actor: string,
    context?: AuditRequestContext,
  ) {
    return await this.write(async (manager) => {
      const [payout]: Payout[] = await manager.query(
        'SELECT * FROM cod_payouts WHERE id=$1',
        [id],
      );
      if (!payout) throw new NotFoundException('Payout not found');
      if (payout.status !== 'reserved') {
        if (payout.status !== status || payout.reference !== reference.trim())
          throw new ConflictException('Payout already closed');
        return payout;
      }
      const time = new Date();
      const [saved]: Payout[] = await manager.query(
        'UPDATE cod_payouts SET status=$2, reference=$3, "resolvedAt"=$4 WHERE id=$1 RETURNING *',
        [id, status, reference.trim(), time],
      );
      if (status === 'paid')
        await this.settlement(manager, payout, actor, time, context);
      await this.record(
        manager,
        actor,
        `payout-${status}`,
        id,
        context,
        payout.beneficiaryType === 'business' ? payout.beneficiaryId : null,
      );
      return saved;
    });
  }

  async daily(date: string) {
    const [row] = await this.source.query(
      `
      WITH day AS (SELECT ($1::date::timestamp AT TIME ZONE 'Asia/Beirut') start,
        (($1::date + 1)::timestamp AT TIME ZONE 'Asia/Beirut') finish),
      cash AS (
        SELECT 'collection' kind, amount, "occurredAt" at FROM delivery_payments
        UNION ALL SELECT 'hand-in', amount, "occurredAt" FROM cod_hand_ins
        UNION ALL SELECT 'fee', amount, "occurredAt" FROM cod_fee_payments
        UNION ALL SELECT 'charge', amount, "resolvedAt" FROM driver_charges WHERE status = 'paid'
        UNION ALL SELECT CASE WHEN "driverId" IS NULL THEN 'sender-payout' ELSE 'driver-payout' END, amount, "occurredAt"
          FROM ledger_entries WHERE "entryType"='SETTLEMENT'
      ) SELECT
        coalesce(sum(CASE kind WHEN 'collection' THEN amount WHEN 'hand-in' THEN -amount ELSE 0 END) FILTER (WHERE at<start),0)::text AS "openingDriverCash",
        coalesce(sum(amount) FILTER (WHERE at>=start AND kind='collection'),0)::text AS collected,
        coalesce(sum(amount) FILTER (WHERE at>=start AND kind='hand-in'),0)::text AS "handedIn",
        coalesce(sum(amount) FILTER (WHERE at>=start AND kind='fee'),0)::text AS "senderFeePayments",
        coalesce(sum(amount) FILTER (WHERE at>=start AND kind='charge'),0)::text AS "driverChargePayments",
        coalesce(sum(amount) FILTER (WHERE at>=start AND kind='sender-payout'),0)::text AS "senderPayouts",
        coalesce(sum(amount) FILTER (WHERE at>=start AND kind='driver-payout'),0)::text AS "driverPayouts",
        coalesce(sum(CASE kind WHEN 'collection' THEN amount WHEN 'hand-in' THEN -amount ELSE 0 END),0)::text AS "closingDriverCash",
        coalesce(sum(CASE WHEN kind IN ('hand-in','fee','charge') THEN amount WHEN kind IN ('sender-payout','driver-payout') THEN -amount ELSE 0 END) FILTER (WHERE at<start),0)::text AS "openingPlatformCash",
        coalesce(sum(CASE WHEN kind IN ('hand-in','fee','charge') THEN amount WHEN kind IN ('sender-payout','driver-payout') THEN -amount ELSE 0 END),0)::text AS "closingPlatformCash",
        (SELECT count(*)::int FROM cod_discrepancies x WHERE x."occurredAt"<(SELECT finish FROM day) AND (x."resolvedAt" IS NULL OR x."resolvedAt">=(SELECT finish FROM day))) AS "openDiscrepancies"
      FROM cash CROSS JOIN day WHERE at<finish`,
      [date],
    );
    return row;
  }

  async list(page: CloseoutListQueryDto) {
    const queries = {
      receipts: `SELECT r.*, d."trackingCode", u."displayName" AS driver FROM cod_receipt_balances r
        JOIN driver_profiles p ON p.id=r."driverId" JOIN users u ON u.id=p."userId" JOIN deliveries d ON d.id=r."deliveryId"
        ORDER BY (r.remaining>0) DESC,r."occurredAt" DESC, r.id`,
      custody: `SELECT r."driverId" AS id,u."displayName" AS name,sum(r.amount)::text AS amount,
        sum(r.amount-r.remaining)::text AS "handedIn",sum(r.remaining)::text AS remaining
        FROM cod_receipt_balances r JOIN driver_profiles p ON p.id=r."driverId" JOIN users u ON u.id=p."userId"
        GROUP BY r."driverId",u."displayName" ORDER BY sum(r.remaining) DESC,r."driverId"`,
      balances: `WITH balances AS (
        SELECT "senderType" AS "beneficiaryType", "senderId" AS "beneficiaryId",
          ${senderDue} AS due, principal-fee+"feePaid"-"priorSenderPaid"-"senderApplied" AS balance,
          (${cleared}) AS available FROM cod_closeout_deliveries
        UNION ALL SELECT 'driver', "driverId", ${driverDue}, earning-"priorDriverPaid"-"driverApplied",
          (${cleared} AND ${driverFunded}) FROM cod_closeout_deliveries WHERE "driverId" IS NOT NULL
      ), grouped AS (
        SELECT "beneficiaryType", "beneficiaryId", sum(balance)::text AS balance,
        greatest(coalesce(sum(due) FILTER (WHERE available),0),0)::text AS available,
        coalesce(sum(greatest(due,0)) FILTER (WHERE available),0)>0 AS "hasClearedCredit"
        FROM balances GROUP BY "beneficiaryType", "beneficiaryId" HAVING bool_or(balance<>0)
      ) SELECT g."beneficiaryType",g."beneficiaryId",g.balance,
        CASE WHEN p.id IS NULL THEN g.available ELSE '0' END AS available,
        (p.id IS NULL AND g."hasClearedCredit") AS "hasClearedCredit",coalesce(p.amount,0)::text AS reserved,
        coalesce(b.name,u."displayName",g."beneficiaryId"::text) AS name
      FROM grouped g LEFT JOIN businesses b ON g."beneficiaryType"='business' AND b.id=g."beneficiaryId"
      LEFT JOIN cod_payouts p ON (p."beneficiaryType",p."beneficiaryId")=(g."beneficiaryType",g."beneficiaryId") AND p.status='reserved'
      LEFT JOIN driver_profiles dr ON g."beneficiaryType"='driver' AND dr.id=g."beneficiaryId"
      LEFT JOIN users u ON u.id=coalesce(dr."userId",CASE WHEN g."beneficiaryType"='user' THEN g."beneficiaryId" END)
      ORDER BY name, g."beneficiaryType", g."beneficiaryId"`,
      payouts: `SELECT p.id,p."beneficiaryType",p."beneficiaryId",p.amount,p.status,p.reference,p."occurredAt",
        coalesce(b.name,u."displayName",p."beneficiaryId"::text) AS name
        FROM cod_payouts p LEFT JOIN businesses b ON p."beneficiaryType"='business' AND b.id=p."beneficiaryId"
        LEFT JOIN driver_profiles dr ON p."beneficiaryType"='driver' AND dr.id=p."beneficiaryId"
        LEFT JOIN users u ON u.id=coalesce(dr."userId",CASE WHEN p."beneficiaryType"='user' THEN p."beneficiaryId" END)
        ORDER BY (p.status='reserved') DESC,p."occurredAt" DESC,p.id`,
      reviews: `SELECT c.id,c."trackingCode",c.cash,c.principal,c.fee,c.earning,c.status,
        (SELECT coalesce(sum(p."feeAmount"),0) FROM delivery_payments p WHERE p."deliveryId"=c.id) AS "feeCash"
        FROM cod_closeout_deliveries c WHERE NOT reviewed ORDER BY c."createdAt",c.id`,
      fees: `SELECT id,"trackingCode", "senderType", "senderId", (-${senderDue})::text AS outstanding
        FROM cod_closeout_deliveries WHERE reviewed AND status='COMPLETED' AND ${senderDue}<0 ORDER BY "createdAt",id`,
      discrepancies: `SELECT x.id,x.kind,x.amount,x.reference,x."occurredAt",r.remaining,d."trackingCode"
        FROM cod_discrepancies x JOIN cod_receipt_balances r ON r.id=x."receiptId"
        JOIN deliveries d ON d.id=r."deliveryId" WHERE x."resolvedAt" IS NULL ORDER BY x."occurredAt",x.id`,
    };
    const rows = await this.source.query(
      `${queries[page.view]} LIMIT $1 OFFSET $2`,
      [page.take, page.skip],
    );
    return paginated(rows, page);
  }

  async payoutLines(id: string, page: { take: number; skip: number }) {
    const rows = await this.source.query(
      `SELECT l."deliveryId",d."trackingCode",l.amount FROM cod_payout_lines l
      JOIN deliveries d ON d.id=l."deliveryId" WHERE l."payoutId"=$1 ORDER BY d."createdAt",d.id LIMIT $2 OFFSET $3`,
      [id, page.take, page.skip],
    );
    return paginated(rows, page);
  }
}
