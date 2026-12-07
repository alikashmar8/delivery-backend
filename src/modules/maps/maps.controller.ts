import {
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { User } from '../users/entities/user.entity';
import {
  AutocompleteQueryDto,
  DeliveryRouteResponseDto,
  PlaceLocationResponseDto,
  PlaceSessionQueryDto,
  PlaceSuggestionsResponseDto,
  ReverseGeocodeQueryDto,
} from './dto/maps.dto';
import { MapsService } from './maps.service';

@ApiTags('Maps')
@ApiBearerAuth('JWT')
@ApiUnauthorizedResponse({ description: 'Authentication required' })
@ApiTooManyRequestsResponse({ description: 'Too many map lookups' })
@ApiServiceUnavailableResponse({
  description: 'Maps are not configured or unavailable',
})
@Controller()
@UseGuards(AuthGuard)
export class MapsController {
  constructor(private readonly maps: MapsService) {}

  @Get('places/autocomplete')
  @ApiOperation({ summary: 'Suggest Lebanese addresses for typed text' })
  @ApiOkResponse({ type: PlaceSuggestionsResponseDto })
  async autocomplete(
    @Query() q: AutocompleteQueryDto,
    @CurrentUser() user: User,
  ) {
    this.maps.limit(user.id);
    const near =
      q.latitude !== undefined && q.longitude !== undefined
        ? { latitude: q.latitude, longitude: q.longitude }
        : undefined;
    return {
      items: await this.maps.google.autocomplete(
        q.input,
        q.sessionToken,
        q.language,
        near,
      ),
    };
  }

  @Get('places/reverse')
  @ApiOperation({ summary: 'Describe the address at a map point' })
  @ApiOkResponse({ type: PlaceLocationResponseDto })
  async reverse(@Query() q: ReverseGeocodeQueryDto, @CurrentUser() user: User) {
    this.maps.limit(user.id);
    return await this.maps.google.reverse(
      { latitude: q.latitude, longitude: q.longitude },
      q.language,
    );
  }

  @Get('places/:placeId')
  @ApiOperation({ summary: 'Resolve a suggested address to a map point' })
  @ApiOkResponse({ type: PlaceLocationResponseDto })
  async place(
    @Param('placeId') placeId: string,
    @Query() q: PlaceSessionQueryDto,
    @CurrentUser() user: User,
  ) {
    this.maps.limit(user.id);
    return await this.maps.google.place(
      placeId.slice(0, 300),
      q.sessionToken,
      q.language,
    );
  }

  @Get('deliveries/:id/route')
  @ApiOperation({ summary: 'Road route from pickup to drop-off' })
  @ApiOkResponse({ type: DeliveryRouteResponseDto })
  @ApiNotFoundResponse({ description: 'Delivery not found or access denied' })
  async route(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
  ) {
    return await this.maps.route(id, user.id);
  }
}
