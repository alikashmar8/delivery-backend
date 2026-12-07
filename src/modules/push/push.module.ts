import { Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module';
import { FcmClient } from './fcm.client';
import { PushController } from './push.controller';
import { PushStatusSubscriber } from './push-status.subscriber';
import { PushService } from './push.service';

@Module({
  imports: [UsersModule],
  controllers: [PushController],
  providers: [FcmClient, PushService, PushStatusSubscriber],
})
export class PushModule {}
