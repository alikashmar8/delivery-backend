import { Injectable, OnModuleDestroy } from '@nestjs/common';
import {
  DataSource,
  type EntitySubscriberInterface,
  type InsertEvent,
  type QueryRunner,
  type TransactionCommitEvent,
  type TransactionRollbackEvent,
} from 'typeorm';
import { DeliveryStatusHistory } from './entities/delivery-status-history.entity';
import { LiveLocationService } from './live-location.service';

@Injectable()
export class LiveLocationStatusSubscriber
  implements EntitySubscriberInterface<DeliveryStatusHistory>, OnModuleDestroy
{
  private readonly pending = new WeakMap<QueryRunner, Set<string>>();

  constructor(
    private readonly source: DataSource,
    private readonly location: LiveLocationService,
  ) {
    source.subscribers.push(this);
  }

  listenTo() {
    return DeliveryStatusHistory;
  }

  async afterInsert(event: InsertEvent<DeliveryStatusHistory>) {
    const { deliveryId, fromStatus } = event.entity;
    if (!fromStatus) return;
    if (!event.queryRunner.isTransactionActive) {
      await this.location.deliveryChanged(deliveryId);
      return;
    }
    const ids = this.pending.get(event.queryRunner) ?? new Set<string>();
    ids.add(deliveryId);
    this.pending.set(event.queryRunner, ids);
  }

  async afterTransactionCommit(event: TransactionCommitEvent) {
    if (event.queryRunner.isTransactionActive) return;
    const ids = this.pending.get(event.queryRunner);
    this.pending.delete(event.queryRunner);
    if (ids)
      await Promise.all(
        [...ids].map((id) => this.location.deliveryChanged(id)),
      );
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
