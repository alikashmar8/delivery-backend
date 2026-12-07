import { Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module';
import { GoogleMapsClient } from './google-maps.client';
import { MapsController } from './maps.controller';
import { MapsService } from './maps.service';

@Module({
  imports: [UsersModule],
  controllers: [MapsController],
  providers: [GoogleMapsClient, MapsService],
})
export class MapsModule {}
