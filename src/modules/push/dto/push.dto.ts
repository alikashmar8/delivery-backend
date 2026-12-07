import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsString, Matches, MaxLength } from 'class-validator';

export class PushTokenDto {
  @ApiProperty({
    maxLength: 4096,
    description: 'FCM registration token from this device',
  })
  @IsString()
  @Matches(/^[\w:.-]+$/)
  @MaxLength(4096)
  token!: string;
}

export class RegisterPushDeviceDto extends PushTokenDto {
  @ApiProperty({ enum: ['customer', 'driver'] })
  @IsIn(['customer', 'driver'])
  app!: 'customer' | 'driver';
}
