import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { DataSource, In } from 'typeorm';
import { paginated } from '../../common/dto/pagination.dto';
import {
  Business,
  BusinessStatus,
} from '../businesses/entities/business.entity';
import {
  BusinessMember,
  BusinessMemberStatus,
} from '../businesses/entities/business-member.entity';
import { DriverProfile } from '../users/entities/driver-profile.entity';
import { User, UserStatus } from '../users/entities/user.entity';
import { DeliveriesService } from './deliveries.service';
import type { DriverLocationDto } from './dto/live-location.dto';
import {
  ACTIVE_DRIVER_DELIVERY_STATUSES,
  Delivery,
  DeliveryStatus,
} from './entities/delivery.entity';

export type LocationScope =
  { deliveryId: string } | { take: number; skip: number };

type Fix = Pick<DriverLocationDto, 'latitude' | 'longitude' | 'capturedAt'> & {
  driverId: string;
  version: number;
  receivedAt: number;
};

const CHANNEL = 'gps:changed';
const FRESH_MS = 20_000;
const MAX_FIX_AGE_MS = 15_000;
const TTL_SECONDS = 60;
const TRACKING_STATUSES = [DeliveryStatus.IN_TRANSIT, DeliveryStatus.ARRIVED];
const key = (id: string) => `gps:delivery:${id}`;

@Injectable()
export class LiveLocationService implements OnModuleDestroy {
  private readonly redis: Redis;
  private subscriber?: Redis;

  constructor(
    config: ConfigService,
    private readonly source: DataSource,
    private readonly deliveries: DeliveriesService,
  ) {
    this.redis = new Redis({
      host: config.get<string>('redis.host'),
      port: config.get<number>('redis.port'),
      password: config.get<string>('redis.password'),
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      commandTimeout: 1_000,
    });
    this.redis.on('error', () => undefined);
  }

  listen(
    changed: (id: string, statusChanged: boolean) => void,
    resync: () => void,
    unavailable: () => void,
  ) {
    this.redis.on('close', unavailable);
    void this.redis.connect().catch(() => undefined);
    const subscriber = this.redis.duplicate({ commandTimeout: undefined });
    this.subscriber = subscriber;
    subscriber.on('error', () => undefined);
    subscriber.on('close', unavailable);
    subscriber.on('message', (_channel, value: string) => {
      const statusChanged = value.startsWith('status:');
      changed(statusChanged ? value.slice(7) : value, statusChanged);
    });
    subscriber.on('ready', () => {
      void subscriber
        .subscribe(CHANNEL)
        .then(resync)
        .catch(() => undefined);
    });
    void subscriber.connect().catch(() => undefined);
  }

  onModuleDestroy() {
    this.subscriber?.disconnect();
    this.redis.disconnect();
  }

  async deliveryChanged(id: string) {
    if (this.redis.status === 'ready')
      await this.redis.publish(CHANNEL, `status:${id}`).catch(() => undefined);
  }

  async report(id: string, actorId: string, dto: DriverLocationDto) {
    const age = Date.now() - dto.capturedAt;
    if (age > MAX_FIX_AGE_MS || age < -3_000)
      throw new BadRequestException('A fresh GPS fix is required');

    const attempts = await this.withRedis(() =>
      this.redis.eval(
        `local n = redis.call('INCR', KEYS[1])
       if n == 1 then redis.call('EXPIRE', KEYS[1], 1) end
       return n`,
        1,
        `gps:rate:${actorId}`,
      ),
    );
    if (Number(attempts) > 4)
      throw new HttpException(
        'Location upload rate exceeded',
        HttpStatus.TOO_MANY_REQUESTS,
      );

    await this.source.transaction(async (manager) => {
      const delivery = await manager.getRepository(Delivery).findOne({
        where: { id },
        select: {
          id: true,
          driverId: true,
          status: true,
          version: true,
          updatedAt: true,
        },
        lock: { mode: 'pessimistic_read' },
      });
      if (
        !delivery?.driverId ||
        !TRACKING_STATUSES.includes(delivery.status) ||
        !(await manager.getRepository(DriverProfile).findOne({
          where: { id: delivery.driverId, userId: actorId, active: true },
          select: { id: true },
          lock: { mode: 'pessimistic_read' },
        })) ||
        !(await manager.getRepository(User).exists({
          where: { id: actorId, status: UserStatus.ACTIVE },
        }))
      )
        throw new ForbiddenException('Current driver journey required');
      if (delivery.version !== dto.expectedVersion)
        throw new ConflictException('Delivery version changed');

      if (dto.capturedAt < delivery.updatedAt.getTime())
        throw new BadRequestException(
          'GPS fix predates the current delivery version',
        );

      const fix: Fix = {
        latitude: dto.latitude,
        longitude: dto.longitude,
        capturedAt: dto.capturedAt,
        driverId: delivery.driverId,
        version: delivery.version,
        receivedAt: Date.now(),
      };
      if (fix.receivedAt - fix.capturedAt > MAX_FIX_AGE_MS)
        throw new BadRequestException('A fresh GPS fix is required');
      await this.withRedis(() =>
        this.redis.eval(
          `local existing = redis.call('GET', KEYS[1])
         local next = cjson.decode(ARGV[1])
         if existing then
           local old = cjson.decode(existing)
           if old.version == next.version and old.driverId == next.driverId and
              (old.capturedAt >= next.capturedAt or next.receivedAt - old.receivedAt < 4000) then
             return 0
           end
         end
         redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
         redis.call('PUBLISH', ARGV[3], ARGV[4])
         return 1`,
          1,
          key(id),
          JSON.stringify(fix),
          TTL_SECONDS,
          CHANNEL,
          id,
        ),
      );
    });
  }

  async snapshot(actorId: string, scope: LocationScope) {
    const query = this.source
      .getRepository(Delivery)
      .createQueryBuilder('delivery')
      .select([
        'delivery.id',
        'delivery.trackingCode',
        'delivery.status',
        'delivery.version',
        'delivery.driverId',
      ])
      .leftJoin(
        DriverProfile,
        'driver',
        'driver.id = delivery.driverId AND driver.active = true',
      )
      .leftJoin(
        User,
        'driverUser',
        'driverUser.id = driver.userId AND driverUser.status = :activeUser',
        { activeUser: UserStatus.ACTIVE },
      )
      .addSelect('driverUser.id', 'activeDriver');

    if ('deliveryId' in scope) {
      query
        .leftJoin(
          Business,
          'business',
          'business.id = delivery.businessId AND business.status = :activeBusiness',
          { activeBusiness: BusinessStatus.ACTIVE },
        )
        .leftJoin(
          BusinessMember,
          'member',
          'member.businessId = business.id AND member.userId = :actorId AND member.status = :activeMember AND member.deletedAt IS NULL',
          { actorId, activeMember: BusinessMemberStatus.ACTIVE },
        )
        .where('delivery.id = :id', { id: scope.deliveryId })
        .andWhere(
          '((delivery.businessId IS NULL AND delivery.createdByUserId = :actorId) OR member.id IS NOT NULL)',
          { actorId },
        );
    } else {
      await this.deliveries.assertAdmin(actorId);
      query
        .where({ status: In(ACTIVE_DRIVER_DELIVERY_STATUSES) })
        .andWhere('delivery.driverId IS NOT NULL')
        .orderBy('delivery.createdAt', 'DESC')
        .addOrderBy('delivery.id', 'DESC')
        .offset(scope.skip)
        .limit(scope.take);
    }

    const { entities, raw } = await query.getRawAndEntities<{
      activeDriver: string | null;
    }>();
    if ('deliveryId' in scope && !entities.length)
      throw new NotFoundException('Delivery not found or access denied');
    const eligible = entities.filter(
      (delivery, i) =>
        raw[i]?.activeDriver && TRACKING_STATUSES.includes(delivery.status),
    );
    const stored = eligible.length
      ? await this.withRedis(() =>
          this.redis.mget(eligible.map((d) => key(d.id))),
        )
      : [];
    const fixes = new Map(
      eligible.map((delivery, i) => [
        delivery.id,
        stored[i] ? (JSON.parse(stored[i]) as Fix) : null,
      ]),
    );
    const now = Date.now();
    const items = entities.map((delivery) => {
      const fix = fixes.get(delivery.id);
      const current =
        fix?.driverId === delivery.driverId && fix?.version === delivery.version
          ? fix
          : null;
      const age = current ? Math.max(0, now - current.capturedAt) : null;
      const state =
        age === null ? 'unavailable' : age >= FRESH_MS ? 'stale' : 'fresh';
      return {
        id: delivery.id,
        trackingCode: delivery.trackingCode,
        status: delivery.status,
        ...('take' in scope ? { driverId: delivery.driverId } : {}),
        state,
        updatedAt: current?.capturedAt ?? null,
        expiresAt: current ? current.capturedAt + FRESH_MS : null,
        freshForMs: age === null ? 0 : Math.max(0, FRESH_MS - age),
        position:
          current && state === 'fresh'
            ? { latitude: current.latitude, longitude: current.longitude }
            : null,
      };
    });
    return 'deliveryId' in scope ? { items } : paginated(items, scope);
  }

  private async withRedis<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch {
      throw new ServiceUnavailableException(
        'Live location temporarily unavailable',
      );
    }
  }
}
