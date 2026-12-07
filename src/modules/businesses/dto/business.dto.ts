import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { FeePayer } from '../../../common/money/fee-payer';
import {
  IsEnum,
  IsOptional,
  IsPhoneNumber,
  IsString,
  IsUUID,
  Matches,
  MinLength,
} from 'class-validator';

export class CreateBusinessDto {
  @ApiProperty({
    format: 'uuid',
    description: 'Active customer who becomes the business owner (ADR-45)',
  })
  @IsUUID()
  ownerUserId!: string;

  @ApiProperty({ example: 'Acme Delivery' })
  @IsString()
  @MinLength(1)
  name!: string;

  @ApiProperty({ example: 'acme-delivery', pattern: '^[a-z0-9-]+$' })
  @IsString()
  @Matches(/^[a-z0-9-]+$/, {
    message: 'slug must be lowercase alphanumeric with hyphens',
  })
  slug!: string;

  @ApiProperty({ example: '+96170123456' })
  @IsPhoneNumber()
  @IsString()
  contactPhone!: string;

  @ApiPropertyOptional({ example: 'Acme Delivery SAL' })
  @IsOptional()
  @IsString()
  legalName?: string;
}

export class UpdateBusinessFeePayerDto {
  @ApiProperty({ enum: FeePayer })
  @IsEnum(FeePayer)
  defaultFeePayer!: FeePayer;
}

export class ListUserBusinessesQueryDto extends PaginationQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  userId!: string;
}
