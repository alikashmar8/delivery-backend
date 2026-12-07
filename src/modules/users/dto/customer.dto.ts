import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsOptional,
  IsPhoneNumber,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination.dto';
import { AuthenticatedUserResponseDto } from './user-response.dto';

export class CreateCustomerDto {
  @ApiProperty({ example: '+96170123456' })
  @IsPhoneNumber()
  phone!: string;

  @ApiProperty({ example: 'Ali Haddad', minLength: 1, maxLength: 255 })
  @IsString()
  @MinLength(1)
  @MaxLength(255)
  displayName!: string;

  @ApiPropertyOptional({ example: 'ali@example.com', format: 'email' })
  @IsOptional()
  @IsEmail()
  email?: string;
}

export class ListUsersQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    maxLength: 100,
    description: 'Matches part of a phone number, name or email',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  search?: string;
}

export class PaginatedUserResponseDto {
  @ApiProperty({ type: () => [AuthenticatedUserResponseDto] })
  items!: AuthenticatedUserResponseDto[];
  @ApiProperty({ example: 20 })
  take!: number;
  @ApiProperty({ example: 0 })
  skip!: number;
}
