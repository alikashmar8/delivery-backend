import {
  Body,
  Controller,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { User } from '../users/entities/user.entity';
import { DriverLocationDto } from './dto/live-location.dto';
import { LiveLocationService } from './live-location.service';

@ApiTags('Live location')
@ApiBearerAuth('JWT')
@UseGuards(AuthGuard)
@Controller('deliveries')
export class LiveLocationController {
  constructor(private readonly location: LiveLocationService) {}

  @Post(':id/live-location')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Report a fresh location fix for the current driver journey',
  })
  @ApiNoContentResponse({
    description: 'Location accepted or safely deduplicated',
  })
  @ApiUnauthorizedResponse({ description: 'Authentication required' })
  @ApiForbiddenResponse({
    description: 'Current active driver assignment required',
  })
  @ApiConflictResponse({ description: 'Delivery version changed' })
  @ApiBadRequestResponse({ description: 'Invalid or expired GPS fix' })
  @ApiTooManyRequestsResponse({
    description: 'Driver upload rate limit exceeded',
  })
  @ApiServiceUnavailableResponse({
    description: 'Location storage temporarily unavailable',
  })
  async report(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
    @Body() dto: DriverLocationDto,
  ) {
    await this.location.report(id, user.id, dto);
  }
}
