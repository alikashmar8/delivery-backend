import { AuthGuard } from '../auth/guards/auth.guard';
import { LiveLocationController } from './live-location.controller';
import { LiveLocationGateway } from './live-location.gateway';
import { LiveLocationService } from './live-location.service';
import { LiveLocationStatusSubscriber } from './live-location-status.subscriber';
import { TrackingController } from './tracking.controller';
import { TrackingService } from './tracking.service';
import { TrackingSmsService } from './tracking-sms.service';
import { DeliveryEvidenceController } from './delivery-evidence.controller';
import { DeliveryEvidenceService } from './delivery-evidence.service';
import { PodStorageService } from './pod-storage.service';
import { FinanceModule } from '../finance/finance.module';
import { AuditModule } from '../audit/audit.module';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BusinessesModule } from '../businesses/businesses.module';
import { UsersModule } from '../users/users.module';
import { AuthModule } from '../auth/auth.module';
import { PricingModule } from '../pricing/pricing.module';
import { ZonesModule } from '../zones/zones.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { DeliveriesController } from './deliveries.controller';
import { DeliveriesService } from './deliveries.service';
import { DeliveryAddress } from './entities/delivery-address.entity';
import { DeliveryStatusHistory } from './entities/delivery-status-history.entity';
import { Delivery } from './entities/delivery.entity';
import { Recipient } from './entities/recipient.entity';

@Module({
  imports: [
    FinanceModule,
    AuditModule,
    TypeOrmModule.forFeature([
      Delivery,
      Recipient,
      DeliveryAddress,
      DeliveryStatusHistory,
    ]),
    UsersModule,
    BusinessesModule,
    AuthModule,
    PricingModule,
    ZonesModule,
    IdempotencyModule,
  ],
  controllers: [
    DeliveriesController,
    DeliveryEvidenceController,
    TrackingController,
    LiveLocationController,
  ],
  providers: [
    DeliveriesService,
    DeliveryEvidenceService,
    PodStorageService,
    TrackingService,
    TrackingSmsService,
    AuthGuard,
    LiveLocationService,
    LiveLocationStatusSubscriber,
    LiveLocationGateway,
  ],
  exports: [DeliveriesService, TypeOrmModule],
})
export class DeliveriesModule {}
