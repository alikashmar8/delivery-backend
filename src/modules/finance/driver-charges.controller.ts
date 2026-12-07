import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { getAuditRequestContext } from '../audit/audit-request-context';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RBACGuard, RequiredRoles } from '../auth/guards/rbac.guard';
import { AdminRole } from '../users/entities/admin-role-assignment.entity';
import { User } from '../users/entities/user.entity';
import { DriverChargesService } from './driver-charges.service';
import {
  DriverChargeGenerationResponseDto,
  DriverChargeListQueryDto,
  DriverChargeResolutionDto,
  DriverChargeResponseDto,
  PaginatedDriverChargeResponseDto,
} from './dto/driver-charges.dto';

@ApiTags('Driver charges')
@ApiBearerAuth('JWT')
@ApiUnauthorizedResponse({ description: 'Authentication required' })
@Controller()
@UseGuards(AuthGuard, RBACGuard)
export class DriverChargesController {
  constructor(private readonly charges: DriverChargesService) {}

  @Get('driver-charges')
  @RequiredRoles(AdminRole.ADMIN, AdminRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'List recurring driver charges, pending first' })
  @ApiOkResponse({ type: PaginatedDriverChargeResponseDto })
  @ApiForbiddenResponse({ description: 'Operations admin required' })
  async list(@Query() query: DriverChargeListQueryDto) {
    return await this.charges.list(query);
  }

  @Get('drivers/me/charges')
  @ApiOperation({ summary: 'List my recurring charges as a driver' })
  @ApiOkResponse({ type: PaginatedDriverChargeResponseDto })
  async mine(
    @Query() query: DriverChargeListQueryDto,
    @CurrentUser() user: User,
  ) {
    return await this.charges.list({ ...query, driverId: undefined }, user.id);
  }

  @Post('driver-charges/generate')
  @HttpCode(200)
  @RequiredRoles(AdminRole.ADMIN, AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Create any missing charges for the current period now',
    description: 'Safe to repeat; the hourly job runs the same generation.',
  })
  @ApiOkResponse({ type: DriverChargeGenerationResponseDto })
  async generate() {
    return await this.charges.generate();
  }

  @Post('driver-charges/:id/payment')
  @HttpCode(200)
  @RequiredRoles(AdminRole.ADMIN, AdminRole.SUPER_ADMIN)
  @ApiOperation({
    summary: 'Record cash received from the driver for a charge',
  })
  @ApiOkResponse({ type: DriverChargeResponseDto })
  @ApiNotFoundResponse({ description: 'Driver charge not found' })
  @ApiConflictResponse({ description: 'Charge changed or reference reused' })
  async pay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DriverChargeResolutionDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.charges.resolve(
      id,
      'paid',
      dto,
      user.id,
      getAuditRequestContext(request),
    );
  }

  @Post('driver-charges/:id/waiver')
  @HttpCode(200)
  @RequiredRoles(AdminRole.SUPER_ADMIN)
  @ApiOperation({ summary: 'Waive a pending charge with a reason' })
  @ApiOkResponse({ type: DriverChargeResponseDto })
  @ApiNotFoundResponse({ description: 'Driver charge not found' })
  @ApiConflictResponse({ description: 'Charge changed' })
  async waive(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DriverChargeResolutionDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.charges.resolve(
      id,
      'waived',
      dto,
      user.id,
      getAuditRequestContext(request),
    );
  }
}
