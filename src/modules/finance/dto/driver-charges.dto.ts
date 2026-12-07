import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';

export const driverChargeStatuses = ['pending', 'paid', 'waived'] as const;
export type DriverChargeStatus = (typeof driverChargeStatuses)[number];

export class DriverChargeListQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: driverChargeStatuses })
  @IsOptional()
  @IsIn(driverChargeStatuses)
  status?: DriverChargeStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  driverId?: string;
}

export class DriverChargeResolutionDto {
  @ApiProperty({ minimum: 1 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  expectedVersion!: number;

  @ApiProperty({
    maxLength: 120,
    description: 'Cash receipt reference when paid; the reason when waived',
  })
  @IsString()
  @Matches(/\S/)
  @MaxLength(120)
  reference!: string;
}

export class DriverChargeResponseDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) driverId!: string;
  @ApiProperty() driverName!: string;
  @ApiProperty({ enum: ['daily', 'monthly'] }) chargeType!: 'daily' | 'monthly';
  @ApiProperty({ format: 'date' }) periodStart!: string;
  @ApiProperty({ description: 'Integer USD cents' }) amount!: string;
  @ApiProperty({ enum: ['USD'] }) currency!: 'USD';
  @ApiProperty({ enum: driverChargeStatuses }) status!: DriverChargeStatus;
  @ApiProperty() version!: number;
  @ApiProperty({ type: String, nullable: true }) reference!: string | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  resolvedAt!: string | null;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: string;
}

export class PaginatedDriverChargeResponseDto {
  @ApiProperty({ type: () => [DriverChargeResponseDto] })
  items!: DriverChargeResponseDto[];
  @ApiProperty() take!: number;
  @ApiProperty() skip!: number;
}

export class DriverChargeGenerationResponseDto {
  @ApiProperty({ description: 'Charges created by this run' }) created!: number;
}
