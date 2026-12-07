import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsIn,
  IsLatitude,
  IsLongitude,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
} from 'class-validator';

class LanguageQueryDto {
  @ApiPropertyOptional({ enum: ['en', 'ar'], default: 'en' })
  @IsOptional()
  @IsIn(['en', 'ar'])
  language: 'en' | 'ar' = 'en';
}

export class PlaceSessionQueryDto extends LanguageQueryDto {
  @ApiProperty({
    format: 'uuid',
    description:
      'One token per address search; Google bills a search session once',
  })
  @IsUUID()
  sessionToken!: string;
}

export class AutocompleteQueryDto extends PlaceSessionQueryDto {
  @ApiProperty({ minLength: 2, maxLength: 120 })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  input!: string;

  @ApiPropertyOptional({ description: 'Bias results near this point' })
  @IsOptional()
  @Type(() => Number)
  @IsLatitude()
  latitude?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsLongitude()
  longitude?: number;
}

export class ReverseGeocodeQueryDto extends LanguageQueryDto {
  @ApiProperty()
  @Type(() => Number)
  @IsLatitude()
  latitude!: number;

  @ApiProperty()
  @Type(() => Number)
  @IsLongitude()
  longitude!: number;
}

export class PlaceSuggestionDto {
  @ApiProperty() placeId!: string;
  @ApiProperty() primaryText!: string;
  @ApiProperty() secondaryText!: string;
}

export class PlaceSuggestionsResponseDto {
  @ApiProperty({ type: () => [PlaceSuggestionDto] })
  items!: PlaceSuggestionDto[];
}

export class PlaceLocationResponseDto {
  @ApiProperty() latitude!: number;
  @ApiProperty() longitude!: number;
  @ApiProperty() formattedAddress!: string;
  @ApiProperty({ description: 'Locality or district; empty when unknown' })
  city!: string;
}

export class DeliveryRouteResponseDto {
  @ApiProperty({
    description: 'Google encoded polyline from pickup to drop-off',
  })
  encodedPolyline!: string;
  @ApiProperty() distanceMeters!: number;
  @ApiProperty() durationSeconds!: number;
}
