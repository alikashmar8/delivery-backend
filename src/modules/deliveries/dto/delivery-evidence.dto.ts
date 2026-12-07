import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { DeliveryStatus } from '../entities/delivery.entity';
const MONEY_PATTERN = /^(0|[1-9]\d*)$/;

export const DRIVER_ACTIONS = [
  DeliveryStatus.ACCEPTED,
  DeliveryStatus.PICKED_UP,
  DeliveryStatus.IN_TRANSIT,
  DeliveryStatus.ARRIVED,
  DeliveryStatus.DELIVERED,
  DeliveryStatus.FAILED,
  DeliveryStatus.RETURNED,
] as const;
export const FAILURE_REASONS = [
  'not_answered',
  'wrong_address',
  'reschedule_requested',
  'refused',
  'damaged',
  'other',
] as const;
export class DeliveryActionDto {
  @ApiProperty({ enum: DRIVER_ACTIONS })
  @IsIn(DRIVER_ACTIONS)
  toStatus!: DeliveryStatus;
  @ApiProperty({ minimum: 1 }) @IsInt() @Min(1) expectedVersion!: number;
  @ApiPropertyOptional({ enum: FAILURE_REASONS })
  @IsOptional()
  @IsIn(FAILURE_REASONS)
  reasonCode?: string;
  @ApiPropertyOptional({ maxLength: 1000 })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4')
  uploadId?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() returnConfirmed?: boolean;
}
export class DeliveryPaymentDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Permanent receipt identity; preserve it when retrying.',
  })
  @IsUUID('4')
  receiptId!: string;
  @ApiProperty({ minimum: 1 }) @IsInt() @Min(1) expectedVersion!: number;
  @ApiProperty({
    pattern: '^[1-9][0-9]*$',
    description: 'Cash actually received, in USD minor units.',
  })
  @IsString()
  @Matches(MONEY_PATTERN)
  @MaxLength(19)
  amount!: string;
}
export class PodUploadDto {
  @ApiProperty({ format: 'uuid' }) @IsUUID('4') uploadId!: string;
  @ApiProperty({ minimum: 1 }) @IsInt() @Min(1) expectedVersion!: number;
  @ApiProperty({ enum: ['image/jpeg', 'image/png'] })
  @IsIn(['image/jpeg', 'image/png'])
  contentType!: string;
}
export class DeliveryPaymentResponseDto {
  @ApiProperty({ enum: ['cash'] })
  method!: 'cash';
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ pattern: '^[0-9]+$' }) amount!: string;
  @ApiProperty({ pattern: '^[0-9]+$' }) principalAmount!: string;
  @ApiProperty({ pattern: '^[0-9]+$' }) feeAmount!: string;
  @ApiProperty({ enum: ['USD'] }) currency!: string;
  @ApiProperty({ format: 'date-time', type: String }) occurredAt!: Date;
}
export class PaymentSummaryResponseDto {
  @ApiProperty({ pattern: '^[0-9]+$' }) expectedAmount!: string;
  @ApiProperty({ pattern: '^[0-9]+$' }) paidAmount!: string;
  @ApiProperty({ pattern: '^[0-9]+$' }) outstandingAmount!: string;
}
export class PaginatedPaymentsResponseDto {
  @ApiProperty({ type: [DeliveryPaymentResponseDto] })
  items!: DeliveryPaymentResponseDto[];
  @ApiProperty() take!: number;
  @ApiProperty() skip!: number;
}
export class DeliveryAttemptResponseDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: FAILURE_REASONS }) reasonCode!: string;
  @ApiProperty({ nullable: true, type: String }) note!: string | null;
  @ApiProperty({ format: 'date-time', type: String }) occurredAt!: Date;
}
export class PaginatedAttemptsResponseDto {
  @ApiProperty({ type: [DeliveryAttemptResponseDto] })
  items!: DeliveryAttemptResponseDto[];
  @ApiProperty() take!: number;
  @ApiProperty() skip!: number;
}
export class PodUploadResponseDto {
  @ApiProperty({ format: 'uuid' }) uploadId!: string;
  @ApiProperty({ format: 'uri' }) url!: string;
  @ApiProperty({ type: 'object', additionalProperties: { type: 'string' } })
  fields!: Record<string, string>;
  @ApiProperty({ format: 'date-time', type: String }) expiresAt!: Date;
}
export class PodDownloadResponseDto {
  @ApiProperty({ format: 'uri' }) url!: string;
  @ApiProperty({ format: 'date-time', type: String }) expiresAt!: Date;
}
