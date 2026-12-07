import { Injectable, OnModuleDestroy } from '@nestjs/common';
import {
  DataSource,
  type EntitySubscriberInterface,
  type InsertEvent,
  type QueryRunner,
  type TransactionCommitEvent,
  type TransactionRollbackEvent,
} from 'typeorm';
import { DeliveryStatusHistory } from '../deliveries/entities/delivery-status-history.entity';
import { PushService, type StatusChange } from './push.service';

// Queues a push only after the status change commits, like the live-location subscriber.
@Injectable()
export class PushStatusSubscriber
  implements EntitySubscriberInterface<DeliveryStatusHistory>, OnModuleDestroy
{
  private readonly pending = new WeakMap<QueryRunner, StatusChange[]>();

  constructor(
    private readonly source: DataSource,
    private readonly push: PushService,
  ) {
    source.subscribers.push(this);
  }

  listenTo() {
    return DeliveryStatusHistory;
  }

  async afterInsert(event: InsertEvent<DeliveryStatusHistory>) {
    const { deliveryId, fromStatus, toStatus } = event.entity;
    if (!fromStatus) return;
    const change = { deliveryId, fromStatus, toStatus };
    if (!event.queryRunner.isTransactionActive)
      return await this.push.statusChanged(change);
    const changes = this.pending.get(event.queryRunner) ?? [];
    changes.push(change);
    this.pending.set(event.queryRunner, changes);
  }

  async afterTransactionCommit(event: TransactionCommitEvent) {
    if (event.queryRunner.isTransactionActive) return;
    const changes = this.pending.get(event.queryRunner);
    this.pending.delete(event.queryRunner);
    for (const change of changes ?? []) await this.push.statusChanged(change);
  }

  afterTransactionRollback(event: TransactionRollbackEvent) {
    if (!event.queryRunner.isTransactionActive)
      this.pending.delete(event.queryRunner);
  }

  onModuleDestroy() {
    const index = this.source.subscribers.indexOf(this);
    if (index >= 0) this.source.subscribers.splice(index, 1);
  }
}
