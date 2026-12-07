import { ApiProperty } from '@nestjs/swagger';
import { Equals, IsIn, IsInt, IsString, Matches, Min } from 'class-validator';
import { DeliveryStatus } from '../entities/delivery.entity';

export class ManageTrackingDto {
  @ApiProperty({ minimum: 0, description: 'Zero when no link has been issued' })
  @IsInt()
  @Min(0)
  expectedVersion!: number;
  @ApiProperty({ enum: ['rotate', 'revoke'] })
  @IsIn(['rotate', 'revoke'])
  action!: 'rotate' | 'revoke';
}

export class ClaimTrackingDto {
  @ApiProperty({ pattern: '^[0-9]{6}$' })
  @IsString()
  @Matches(/^[0-9]{6}$/)
  code!: string;
  @ApiProperty({
    enum: [true],
    description: 'Explicit consent to link this delivery',
  })
  @Equals(true)
  consent!: true;
}

export class TrackingLinkResponseDto {
  @ApiProperty({ minimum: 0 })
  version!: number;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  expiresAt!: Date | null;
  @ApiProperty()
  revoked!: boolean;
  @ApiProperty()
  claimed!: boolean;
}

export class IssuedTrackingLinkResponseDto extends TrackingLinkResponseDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Returned only on issue/rotation; treat as a secret',
  })
  token!: string | null;
}

export class TrackingEventResponseDto {
  @ApiProperty({ enum: DeliveryStatus })
  status!: DeliveryStatus;
  @ApiProperty({ type: String, format: 'date-time' })
  occurredAt!: Date;
}

export class TrackingResponseDto {
  @ApiProperty({ enum: DeliveryStatus })
  status!: DeliveryStatus;
  @ApiProperty({ type: [TrackingEventResponseDto] })
  items!: TrackingEventResponseDto[];
  @ApiProperty()
  take!: number;
  @ApiProperty()
  skip!: number;
}

export class TrackingSmsConsentDto {
  @ApiProperty({ pattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$' })
  @Matches(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/)
  reference!: string;
}

export const trackingSmsStatuses = [
  'unrecorded',
  'ready',
  'pending',
  'sending',
  'submitted',
  'failed',
  'unknown',
  'suppressed',
] as const;
export type TrackingSmsStatus = (typeof trackingSmsStatuses)[number];

export class TrackingSmsResponseDto {
  @ApiProperty()
  enabled!: boolean;
  @ApiProperty({ enum: trackingSmsStatuses })
  status!: TrackingSmsStatus;
  @ApiProperty()
  optedOut!: boolean;
  @ApiProperty({ type: String, nullable: true })
  messageSid!: string | null;
}
