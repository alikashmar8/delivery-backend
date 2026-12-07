import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue, Worker } from 'bullmq';
import { DataSource } from 'typeorm';
import { FcmClient, type PushMessage } from './fcm.client';

const queueName = 'push-notifications';
export type StatusChange = {
  deliveryId: string;
  fromStatus: string;
  toStatus: string;
};
type Text = [en: string, ar: string];

// Customer-facing statuses; the body names only the tracking code (no addresses).
const customerText: Record<string, Text> = {
  ASSIGNED: ['A driver is assigned', 'تم تعيين سائق'],
  PICKED_UP: ['Your parcel was picked up', 'تم استلام طردك'],
  IN_TRANSIT: ['Your parcel is on the way', 'طردك في الطريق'],
  ARRIVED: ['The driver has arrived', 'وصل السائق'],
  DELIVERED: ['Your parcel was delivered', 'تم تسليم طردك'],
  FAILED: ['Delivery attempt failed', 'تعذّر التسليم'],
  RETURNED: ['Your parcel was returned', 'تمت إعادة طردك'],
  CANCELLED: ['Delivery cancelled', 'تم إلغاء الشحنة'],
};

@Injectable()
export class PushService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PushService.name);
  private queue?: Queue;
  private worker?: Worker;

  constructor(
    private readonly source: DataSource,
    private readonly fcm: FcmClient,
    private readonly config: ConfigService,
  ) {}

  async onModuleInit() {
    if (!this.fcm.enabled) return;
    const connection = {
      host: this.config.getOrThrow<string>('redis.host'),
      port: Number(this.config.getOrThrow('redis.port')),
      password: this.config.get<string>('redis.password'),
    };
    this.queue = new Queue(queueName, { connection });
    this.queue.on('error', () => this.logger.error('Push queue unavailable'));
    this.worker = new Worker(
      queueName,
      async (job) => this.deliver(job.data as StatusChange),
      {
        connection,
      },
    );
    this.worker.on('error', () => this.logger.error('Push worker unavailable'));
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue?.close();
  }

  async register(userId: string, app: 'customer' | 'driver', token: string) {
    await this.source.query(
      `INSERT INTO push_devices (token, "userId", app) VALUES ($1, $2, $3)
        ON CONFLICT (token) DO UPDATE SET "userId" = $2, app = $3, "updatedAt" = now()`,
      [token, userId, app],
    );
  }

  async unregister(userId: string, token: string) {
    await this.source.query(
      `DELETE FROM push_devices WHERE token = $1 AND "userId" = $2`,
      [token, userId],
    );
  }

  /** Called after commit. Push is best-effort: SMS and the apps remain the record. */
  async statusChanged(change: StatusChange) {
    if (!this.queue) return;
    await this.queue
      .add('status', change, {
        removeOnComplete: true,
        removeOnFail: 50,
      })
      // shortcut: a Redis outage drops this notification; add a DB outbox if push becomes critical.
      .catch(() => this.logger.error('Push notification not queued'));
  }

  async deliver(change: StatusChange) {
    const [delivery] = await this.source.query(
      `SELECT d."trackingCode", d."createdByUserId", d."driverId", dp."userId" AS "driverUserId"
        FROM deliveries d LEFT JOIN driver_profiles dp ON dp.id = d."driverId" WHERE d.id = $1`,
      [change.deliveryId],
    );
    if (!delivery) return;
    const data = { deliveryId: change.deliveryId, status: change.toStatus };
    const targets: {
      userId: string;
      app: 'customer' | 'driver';
      text: Text;
    }[] = [];
    const words = customerText[change.toStatus];
    if (words)
      targets.push({
        userId: delivery.createdByUserId,
        app: 'customer',
        text: words,
      });
    if (change.toStatus === 'ASSIGNED' && delivery.driverUserId)
      targets.push({
        userId: delivery.driverUserId,
        app: 'driver',
        text: ['New delivery assigned', 'تم تعيين شحنة جديدة لك'],
      });
    const removed = await this.removedDriver(change);
    if (removed)
      targets.push({
        userId: removed,
        app: 'driver',
        text: [
          'A delivery was removed from your queue',
          'أزيلت شحنة من قائمتك',
        ],
      });
    for (const target of targets) {
      const devices: { token: string; locale: string }[] =
        await this.source.query(
          `SELECT p.token, u.locale FROM push_devices p JOIN users u ON u.id = p."userId"
          WHERE p."userId" = $1 AND p.app = $2 ORDER BY p."updatedAt" DESC LIMIT 10`,
          [target.userId, target.app],
        );
      for (const device of devices) {
        const message: PushMessage = {
          title: target.text[device.locale === 'ar' ? 1 : 0],
          body: delivery.trackingCode,
          data,
        };
        // Retry per device so a transient failure never re-sends to devices already notified.
        for (let attempt = 0; attempt < 3; attempt++) {
          const result = await this.fcm
            .send(device.token, message)
            .catch(() => 'retry' as const);
          if (result === 'unregistered')
            await this.source.query(
              `DELETE FROM push_devices WHERE token = $1`,
              [device.token],
            );
          if (result !== 'retry') break;
          await new Promise((resolve) =>
            setTimeout(resolve, 2_000 * (attempt + 1)),
          );
        }
      }
    }
  }

  // Unassignment clears driverId in the same transaction that audits the previous driver.
  private async removedDriver(change: StatusChange): Promise<string | null> {
    if (
      !['CREATED', 'CANCELLED'].includes(change.toStatus) ||
      !change.fromStatus
    )
      return null;
    const [row] = await this.source.query(
      `SELECT a.before->>'driverId' AS "before", a.after->>'driverId' AS "after", dp."userId"
        FROM audit_logs a LEFT JOIN driver_profiles dp ON dp.id = (a.before->>'driverId')::uuid
        WHERE a."entityType" = 'Delivery' AND a."entityId" = $1
          AND a.action IN ('delivery.unassign', 'delivery.transition')
        ORDER BY a."createdAt" DESC LIMIT 1`,
      [change.deliveryId],
    );
    return row?.before && !row.after ? row.userId : null;
  }
}
