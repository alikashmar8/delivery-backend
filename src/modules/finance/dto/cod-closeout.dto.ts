import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export const payoutTypes = ['user', 'business', 'driver'] as const;
export type PayoutType = (typeof payoutTypes)[number];
const money = /^(0|[1-9]\d{0,18})$/;
const date = /^\d{4}-\d{2}-\d{2}$/;

export class CloseoutReferenceDto {
  @ApiProperty({ maxLength: 120 })
  @IsString()
  @Matches(/\S/)
  @MaxLength(120)
  reference!: string;
}

export class CloseoutCashDto extends CloseoutReferenceDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;
  @ApiProperty({ pattern: money.source })
  @Matches(money)
  amount!: string;
  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  occurredAt?: string;
}

export class CloseoutDiscrepancyDto extends CloseoutCashDto {
  @ApiProperty({ enum: ['shortage', 'overage'] })
  @IsIn(['shortage', 'overage'])
  kind!: 'shortage' | 'overage';
}

export class CloseoutLegacyDto extends CloseoutReferenceDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;
  @ApiProperty({ pattern: money.source })
  @Matches(money)
  senderPaid!: string;
  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  senderPaidAt?: string;
  @ApiProperty({ pattern: money.source })
  @Matches(money)
  driverPaid!: string;
  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsISO8601({ strict: true, strictSeparator: true })
  driverPaidAt?: string;
}

export class CloseoutReserveDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  id!: string;
  @ApiProperty({ enum: payoutTypes })
  @IsIn(payoutTypes)
  beneficiaryType!: PayoutType;
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  beneficiaryId!: string;
  @ApiProperty({ pattern: money.source })
  @Matches(money)
  expectedAmount!: string;
}

export class CloseoutDailyQueryDto {
  @ApiProperty({ format: 'date' })
  @Matches(date)
  @IsISO8601({ strict: true })
  date!: string;
}

export const closeoutLists = [
  'receipts',
  'custody',
  'balances',
  'payouts',
  'reviews',
  'fees',
  'discrepancies',
] as const;
export type CloseoutList = (typeof closeoutLists)[number];

export class CloseoutListQueryDto extends PaginationQueryDto {
  @ApiProperty({ enum: closeoutLists })
  @IsIn(closeoutLists)
  view!: CloseoutList;
}

export class CloseoutPayoutResponseDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: payoutTypes }) beneficiaryType!: PayoutType;
  @ApiProperty({ format: 'uuid' }) beneficiaryId!: string;
  @ApiProperty({ pattern: money.source }) amount!: string;
  @ApiProperty({ enum: ['reserved', 'paid', 'void'] }) status!:
    'reserved' | 'paid' | 'void';
}

export class CloseoutDailyResponseDto {
  @ApiProperty() openingDriverCash!: string;
  @ApiProperty() collected!: string;
  @ApiProperty() handedIn!: string;
  @ApiProperty() senderFeePayments!: string;
  @ApiProperty({ description: 'Recurring driver charges paid in cash' })
  driverChargePayments!: string;
  @ApiProperty() senderPayouts!: string;
  @ApiProperty() driverPayouts!: string;
  @ApiProperty() closingDriverCash!: string;
  @ApiProperty() openingPlatformCash!: string;
  @ApiProperty() closingPlatformCash!: string;
  @ApiProperty() openDiscrepancies!: number;
}

export class CloseoutPageResponseDto {
  @ApiProperty({
    type: 'array',
    items: { type: 'object', additionalProperties: true },
  })
  items!: object[];
  @ApiProperty() take!: number;
  @ApiProperty() skip!: number;
}
