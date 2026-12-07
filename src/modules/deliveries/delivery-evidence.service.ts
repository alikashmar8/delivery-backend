import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager, In, QueryFailedError } from 'typeorm';
import { AuditService } from '../audit/audit.service';
import type { AuditRequestContext } from '../audit/audit-request-context';
import { User, UserStatus } from '../users/entities/user.entity';
import {
  AdminRole,
  AdminRoleAssignment,
} from '../users/entities/admin-role-assignment.entity';
import {
  DriverAvailability,
  DriverProfile,
} from '../users/entities/driver-profile.entity';
import {
  Business,
  BusinessStatus,
} from '../businesses/entities/business.entity';
import { FinanceService } from '../finance/finance.service';
import { LedgerService } from '../finance/ledger.service';
import type { LedgerEntryInput } from '../finance/ledger-event';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { hashPayload } from '../idempotency/idempotency.util';
import { parseMoney } from '../../common/money/money';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { Delivery, DeliveryStatus } from './entities/delivery.entity';
import {
  DeliveryStatusHistory,
  ActorType,
} from './entities/delivery-status-history.entity';
import { assertTransition } from './state-machine/delivery-state-machine';
import {
  DeliveryActionDto,
  DeliveryPaymentDto,
  PodUploadDto,
} from './dto/delivery-evidence.dto';
import { PodStorageService } from './pod-storage.service';
import { DeliveriesService } from './deliveries.service';
import { toDeliveryResponse } from './dto/delivery-response.dto';

@Injectable()
export class DeliveryEvidenceService {
  constructor(
    private readonly source: DataSource,
    private readonly finance: FinanceService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly replay: IdempotencyService,
    private readonly storage: PodStorageService,
    private readonly deliveries: DeliveriesService,
  ) {}

  private async locked(
    manager: EntityManager,
    id: string,
    actorId: string,
    allowAdmin: boolean,
  ) {
    const delivery = await manager
      .getRepository(Delivery)
      .findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
    if (!delivery) throw new NotFoundException('Delivery not found');
    if (
      delivery.businessId &&
      !(await manager.getRepository(Business).findOne({
        where: { id: delivery.businessId, status: BusinessStatus.ACTIVE },
        lock: { mode: 'pessimistic_read' },
      }))
    )
      throw new ForbiddenException('Business is not active');
    const driver = delivery.driverId
      ? await manager.getRepository(DriverProfile).findOne({
          where: { id: delivery.driverId },
          lock: { mode: 'pessimistic_write' },
        })
      : null;
    if (!driver || !driver.active)
      throw new ForbiddenException('Assigned active driver required');
    const users = manager.getRepository(User);
    const driverUser = await users.findOne({
      where: { id: driver.userId, status: UserStatus.ACTIVE },
      lock: { mode: 'pessimistic_read' },
    });
    const actor =
      driver.userId === actorId
        ? driverUser
        : await users.findOne({
            where: { id: actorId, status: UserStatus.ACTIVE },
            lock: { mode: 'pessimistic_read' },
          });
    if (!driverUser || !actor)
      throw new ForbiddenException('Active driver and actor required');
    const admin =
      allowAdmin &&
      !!(await manager.getRepository(AdminRoleAssignment).findOne({
        where: {
          userId: actorId,
          active: true,
          role: In([AdminRole.ADMIN, AdminRole.SUPER_ADMIN]),
        },
        lock: { mode: 'pessimistic_read' },
      }));
    if (!admin && driver.userId !== actorId)
      throw new ForbiddenException(
        'Assigned driver or operations admin required',
      );
    if (delivery.feeBreakdown?.recognitionPolicy !== 'completed')
      throw new ConflictException(
        'Historical delivery requires a reviewed policy migration',
      );
    if (!(await this.finance.hasSnapshotWithManager(manager, id)))
      throw new ConflictException('Commercial assignment is required');
    return { delivery, driver, admin };
  }
  private version(delivery: Delivery, expected: number) {
    if (delivery.version !== expected)
      throw new ConflictException(
        'Delivery was modified; reload before retrying',
      );
  }
  private async transaction<T>(work: (manager: EntityManager) => Promise<T>) {
    try {
      return await this.source.transaction(work);
    } catch (error) {
      if (error instanceof QueryFailedError) {
        const code = (error.driverError as { code?: string }).code;
        if (['23505', '40001', '40P01', '23P01'].includes(code ?? ''))
          throw new ConflictException(
            'Concurrent evidence change; reload and retry',
          );
        if (['23514', '23503', 'P0002'].includes(code ?? ''))
          throw new BadRequestException(
            'Invalid delivery evidence or financial terms',
          );
      }
      throw error;
    }
  }
  private async history(
    manager: EntityManager,
    delivery: Delivery,
    toStatus: DeliveryStatus,
    actorId: string | null,
    actorType: ActorType,
    reason?: string,
    note?: string,
  ) {
    await manager.getRepository(DeliveryStatusHistory).save({
      deliveryId: delivery.id,
      fromStatus: delivery.status,
      toStatus,
      actorType,
      actorId,
      reason: reason ?? null,
      note: note ?? null,
    });
    delivery.status = toStatus;
    delivery.version += 1;
    await manager.getRepository(Delivery).update(delivery.id, {
      status: toStatus,
      version: delivery.version,
      deliveredAt: delivery.deliveredAt,
      pickedUpAt: delivery.pickedUpAt,
    });
  }
  private async cash(manager: EntityManager, delivery: Delivery) {
    const [row]: { paid: string; principal: string }[] = await manager.query(
      'SELECT coalesce(sum(amount),0)::text paid, coalesce(sum("principalAmount"),0)::text principal FROM delivery_payments WHERE "deliveryId" = $1',
      [delivery.id],
    );
    return { paid: BigInt(row.paid), principal: BigInt(row.principal) };
  }
  private async completeIfReady(
    manager: EntityManager,
    delivery: Delivery,
    driver: DriverProfile,
    actorId: string,
    context?: AuditRequestContext,
  ) {
    if (
      delivery.status !== DeliveryStatus.DELIVERED ||
      (await this.cash(manager, delivery)).paid !==
        BigInt(delivery.collectableAmount)
    )
      return;
    assertTransition(delivery.status, DeliveryStatus.COMPLETED, 'system');
    await this.history(
      manager,
      delivery,
      DeliveryStatus.COMPLETED,
      null,
      ActorType.SYSTEM,
    );
    await this.finance.completeWithManager(
      manager,
      delivery,
      driver.userId,
      actorId,
      context,
    );
  }
  private async auditChange(
    manager: EntityManager,
    delivery: Delivery,
    actorId: string,
    action: string,
    before: { status: DeliveryStatus; version: number },
    context?: AuditRequestContext,
  ) {
    await this.audit.recordWithManager(
      manager,
      actorId,
      action,
      'Delivery',
      delivery.id,
      {
        businessId: delivery.businessId,
        before,
        after: { status: delivery.status, version: delivery.version },
        ...context,
      },
    );
  }

  async act(
    id: string,
    dto: DeliveryActionDto,
    actorId: string,
    key?: string,
    context?: AuditRequestContext,
  ) {
    return await this.transaction(async (manager) => {
      if (key)
        await manager.query(
          'SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
          [`delivery.action:${actorId}:${key}`],
        );
      const { delivery, driver, admin } = await this.locked(
        manager,
        id,
        actorId,
        [DeliveryStatus.FAILED, DeliveryStatus.RETURNED].includes(dto.toStatus),
      );
      const payload = { deliveryId: id, ...dto };
      if (
        key &&
        (await this.replay.checkAndReplay(
          actorId,
          'delivery.action',
          key,
          payload,
          manager,
        ))
      )
        return delivery;
      this.version(delivery, dto.expectedVersion);
      assertTransition(
        delivery.status,
        dto.toStatus,
        admin ? 'admin' : 'driver',
      );
      const before = { status: delivery.status, version: delivery.version };
      if (
        (dto.toStatus !== DeliveryStatus.FAILED &&
          dto.reasonCode !== undefined) ||
        (dto.toStatus !== DeliveryStatus.DELIVERED &&
          dto.uploadId !== undefined) ||
        (dto.toStatus !== DeliveryStatus.RETURNED &&
          dto.returnConfirmed !== undefined)
      )
        throw new BadRequestException('Evidence does not match this action');
      if (dto.toStatus === DeliveryStatus.FAILED) {
        if (
          !dto.reasonCode ||
          (dto.reasonCode === 'other' && !dto.note?.trim())
        )
          throw new BadRequestException(
            'Failure reason and explanatory note for other are required',
          );
        await manager.query(
          'INSERT INTO delivery_attempts ("deliveryId","driverId","actorUserId","transitionVersion","reasonCode",note) VALUES ($1,$2,$3,$4,$5,$6)',
          [
            id,
            driver.id,
            actorId,
            delivery.version + 1,
            dto.reasonCode,
            dto.note ?? null,
          ],
        );
      }
      if (dto.toStatus === DeliveryStatus.RETURNED) {
        if (dto.returnConfirmed !== true)
          throw new BadRequestException('Return confirmation is required');
        if ((await this.cash(manager, delivery)).paid > 0n)
          throw new ConflictException(
            'Received cash requires the reviewed refund/correction workflow before return',
          );
      }
      if (dto.toStatus === DeliveryStatus.DELIVERED) {
        if (!dto.uploadId)
          throw new BadRequestException('Uploaded photo POD is required');
        const [upload]: {
          objectKey: string;
          contentType: string;
          driverId: string;
          expiresAt: Date;
        }[] = await manager.query(
          'SELECT "objectKey","contentType","driverId","expiresAt" FROM pod_uploads WHERE id = $1 AND "deliveryId" = $2',
          [dto.uploadId, id],
        );
        if (
          !upload ||
          upload.driverId !== driver.id ||
          new Date(upload.expiresAt).getTime() < Date.now()
        )
          throw new BadRequestException(
            'POD upload is missing, expired or belongs to another driver',
          );
        const proof = await this.storage.verify(
          upload.objectKey,
          upload.contentType,
        );
        await manager.query(
          'INSERT INTO proofs_of_delivery ("deliveryId","driverId","uploadId","objectKey","objectVersion",sha256,"contentType","sizeBytes") VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
          [
            id,
            driver.id,
            dto.uploadId,
            upload.objectKey,
            proof.objectVersion,
            proof.sha256,
            upload.contentType,
            proof.sizeBytes,
          ],
        );
        delivery.deliveredAt = new Date();
      }
      if (dto.toStatus === DeliveryStatus.PICKED_UP)
        delivery.pickedUpAt = new Date();
      await this.history(
        manager,
        delivery,
        dto.toStatus,
        actorId,
        admin ? ActorType.ADMIN : ActorType.DRIVER,
        dto.reasonCode ??
          (dto.returnConfirmed ? 'returned_to_sender' : undefined),
        dto.note,
      );
      if (
        [DeliveryStatus.DELIVERED, DeliveryStatus.RETURNED].includes(
          dto.toStatus,
        ) &&
        driver.availability === DriverAvailability.ON_DELIVERY
      )
        await manager.getRepository(DriverProfile).update(driver.id, {
          availability: driver.active
            ? DriverAvailability.ONLINE
            : DriverAvailability.OFFLINE,
          version: driver.version + 1,
        });
      await this.completeIfReady(manager, delivery, driver, actorId, context);
      await this.auditChange(
        manager,
        delivery,
        actorId,
        'delivery.action',
        before,
        context,
      );
      const updated = await manager
        .getRepository(Delivery)
        .findOneByOrFail({ id });
      if (key)
        await this.replay.record(
          actorId,
          'delivery.action',
          key,
          payload,
          id,
          toDeliveryResponse(updated),
          24,
          manager,
        );
      return updated;
    });
  }

  async pay(
    id: string,
    dto: DeliveryPaymentDto,
    actorId: string,
    context?: AuditRequestContext,
  ) {
    const amount = parseMoney(dto.amount, 'amount');
    if (amount === 0n)
      throw new BadRequestException('Payment must be positive');
    return await this.transaction(async (manager) => {
      const { delivery, driver } = await this.locked(
        manager,
        id,
        actorId,
        true,
      );
      const payloadHash = hashPayload({ deliveryId: id, actorId, ...dto });
      const [existing]: { payloadHash: string }[] = await manager.query(
        'SELECT "payloadHash" FROM delivery_payments WHERE id = $1',
        [dto.receiptId],
      );
      if (existing) {
        if (existing.payloadHash !== payloadHash)
          throw new ConflictException(
            'Receipt identity conflicts with another payment',
          );
        return delivery;
      }
      this.version(delivery, dto.expectedVersion);
      if (
        [
          DeliveryStatus.CREATED,
          DeliveryStatus.CANCELLED,
          DeliveryStatus.RETURNED,
          DeliveryStatus.COMPLETED,
        ].includes(delivery.status)
      )
        throw new ConflictException('Payment is not allowed in this state');
      const cash = await this.cash(manager, delivery);
      if (cash.paid + amount > BigInt(delivery.collectableAmount))
        throw new BadRequestException(
          'Payment exceeds outstanding handover cash',
        );
      const remainingPrincipal = BigInt(delivery.codAmount) - cash.principal;
      const principal =
        amount < remainingPrincipal ? amount : remainingPrincipal;
      const [receipt]: { occurredAt: Date }[] = await manager.query(
        'INSERT INTO delivery_payments (id,"deliveryId","driverId","actorUserId",amount,"principalAmount","feeAmount",currency,"payloadHash") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING "occurredAt"',
        [
          dto.receiptId,
          id,
          driver.id,
          actorId,
          dto.amount,
          principal.toString(),
          (amount - principal).toString(),
          'USD',
          payloadHash,
        ],
      );
      const entries: LedgerEntryInput[] =
        principal === 0n
          ? []
          : [
              {
                entryType: 'COD_COLLECTED',
                amount: principal.toString(),
                currency: 'USD',
                deliveryId: id,
                driverId: driver.id,
                beneficiaryType: 'platform',
              },
              {
                entryType: 'COD_PAYABLE',
                amount: principal.toString(),
                currency: 'USD',
                deliveryId: id,
                beneficiaryType: delivery.businessId ? 'business' : 'user',
                beneficiaryBusinessId: delivery.businessId,
                beneficiaryUserId: delivery.businessId
                  ? null
                  : delivery.createdByUserId,
              },
            ];
      await this.ledger.postWithManager(
        manager,
        {
          kind: 'receipt',
          sourceId: dto.receiptId,
          createdById: actorId,
          occurredAt: new Date(receipt.occurredAt).toISOString(),
          entries,
        },
        context,
      );
      const before = { status: delivery.status, version: delivery.version };
      delivery.version += 1;
      await manager
        .getRepository(Delivery)
        .update(id, { version: delivery.version });
      await this.completeIfReady(manager, delivery, driver, actorId, context);
      await this.auditChange(
        manager,
        delivery,
        actorId,
        'delivery.payment',
        before,
        context,
      );
      return await manager.getRepository(Delivery).findOneByOrFail({ id });
    });
  }

  async upload(id: string, dto: PodUploadDto, actorId: string) {
    return await this.transaction(async (manager) => {
      const { delivery, driver } = await this.locked(
        manager,
        id,
        actorId,
        false,
      );
      this.version(delivery, dto.expectedVersion);
      if (
        ![
          DeliveryStatus.ACCEPTED,
          DeliveryStatus.PICKED_UP,
          DeliveryStatus.IN_TRANSIT,
          DeliveryStatus.ARRIVED,
        ].includes(delivery.status)
      )
        throw new ConflictException('POD upload is not allowed in this state');
      const [existing]: {
        deliveryId: string;
        driverId: string;
        contentType: string;
        objectKey: string;
        expiresAt: Date;
      }[] = await manager.query(
        'SELECT "deliveryId","driverId","contentType","objectKey","expiresAt" FROM pod_uploads WHERE id = $1',
        [dto.uploadId],
      );
      if (
        existing &&
        (existing.deliveryId !== id ||
          existing.driverId !== driver.id ||
          existing.contentType !== dto.contentType)
      )
        throw new ConflictException('Upload identity conflicts');
      if (existing && new Date(existing.expiresAt).getTime() <= Date.now())
        throw new ConflictException(
          'Upload expired; use a new upload identity',
        );
      const [count]: { count: number }[] = await manager.query(
        'SELECT count(*)::int count FROM pod_uploads WHERE "deliveryId" = $1 AND "expiresAt" > clock_timestamp()',
        [id],
      );
      if (!existing && count.count >= 5)
        throw new ConflictException(
          'Too many pending uploads; reuse an existing upload or wait for expiry',
        );
      const objectKey = existing?.objectKey ?? `pod/${id}/${dto.uploadId}`;
      const expiresAt = existing
        ? new Date(existing.expiresAt)
        : new Date(Date.now() + 300_000);
      const post = await this.storage.upload(objectKey, dto.contentType);
      if (!existing)
        await manager.query(
          'INSERT INTO pod_uploads (id,"deliveryId","driverId","objectKey","contentType","expiresAt") VALUES ($1,$2,$3,$4,$5,$6)',
          [dto.uploadId, id, driver.id, objectKey, dto.contentType, expiresAt],
        );
      return { uploadId: dto.uploadId, ...post, expiresAt };
    });
  }
  async payments(id: string, actorId: string, page: PaginationQueryDto) {
    await this.deliveries.findAuthorizedById(id, actorId);
    return await this.source.query(
      'SELECT id,method,amount,"principalAmount","feeAmount",currency,"occurredAt" FROM delivery_payments WHERE "deliveryId" = $1 ORDER BY "occurredAt" DESC,id DESC LIMIT $2 OFFSET $3',
      [id, page.take, page.skip],
    );
  }
  async attempts(id: string, actorId: string, page: PaginationQueryDto) {
    await this.deliveries.findAuthorizedById(id, actorId);
    return await this.source.query(
      'SELECT id,"reasonCode",note,"occurredAt" FROM delivery_attempts WHERE "deliveryId" = $1 ORDER BY "occurredAt" DESC,id DESC LIMIT $2 OFFSET $3',
      [id, page.take, page.skip],
    );
  }
  async summary(id: string, actorId: string) {
    const delivery = await this.deliveries.findAuthorizedById(id, actorId);
    const cash = await this.cash(this.source.manager, delivery);
    return {
      expectedAmount: delivery.collectableAmount,
      paidAmount: cash.paid.toString(),
      outstandingAmount: (
        BigInt(delivery.collectableAmount) - cash.paid
      ).toString(),
    };
  }
  async proof(id: string, actorId: string) {
    await this.deliveries.findAuthorizedById(id, actorId);
    const [proof]: { objectKey: string; objectVersion: string }[] =
      await this.source.query(
        'SELECT "objectKey","objectVersion" FROM proofs_of_delivery WHERE "deliveryId" = $1',
        [id],
      );
    if (!proof) throw new NotFoundException('POD not found');
    return {
      url: await this.storage.download(proof.objectKey, proof.objectVersion),
      expiresAt: new Date(Date.now() + 60_000),
    };
  }
}
