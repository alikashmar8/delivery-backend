import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { MessageResponseDto } from '../../common/dto/response.dto';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RBACGuard, RequiredRoles } from '../auth/guards/rbac.guard';
import { AdminRole } from '../users/entities/admin-role-assignment.entity';
import { User } from '../users/entities/user.entity';
import {
  ClaimTrackingDto,
  IssuedTrackingLinkResponseDto,
  ManageTrackingDto,
  TrackingLinkResponseDto,
  TrackingResponseDto,
  TrackingSmsConsentDto,
  TrackingSmsResponseDto,
} from './dto/tracking.dto';
import { TrackingService } from './tracking.service';
import { TrackingSmsService } from './tracking-sms.service';

@ApiTags('Tracking')
@Controller()
export class TrackingController {
  constructor(
    private readonly tracking: TrackingService,
    private readonly sms: TrackingSmsService,
  ) {}

  @Get('track/:token')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    summary: 'Read minimal public delivery tracking with a valid capability',
  })
  @ApiResponse({ status: 200, type: TrackingResponseDto })
  async read(
    @Param('token') token: string,
    @Query() page: PaginationQueryDto,
    @Req() req: Request,
  ) {
    return this.tracking.read(token, page, req.ip ?? 'unknown');
  }

  @Get('recipient-tracking/:token')
  @UseGuards(AuthGuard)
  @ApiBearerAuth('JWT')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Read minimal tracking through my explicitly verified recipient grant',
  })
  @ApiResponse({ status: 200, type: TrackingResponseDto })
  async mine(
    @Param('token') token: string,
    @Query() page: PaginationQueryDto,
    @CurrentUser() user: User,
    @Req() req: Request,
  ) {
    return this.tracking.read(token, page, req.ip ?? 'unknown', user.id);
  }

  @Post('track/:token/claim-code')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @ApiBearerAuth('JWT')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Send a fresh purpose-bound claim code to the snapshotted recipient phone',
  })
  @ApiResponse({ status: 200, type: MessageResponseDto })
  async sendCode(
    @Param('token') token: string,
    @CurrentUser() user: User,
    @Req() req: Request,
  ) {
    return this.tracking.sendClaimCode(token, user.id, req.ip ?? 'unknown');
  }

  @Post('track/:token/claim')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @ApiBearerAuth('JWT')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Explicitly consent to minimal recipient account access with fresh proof',
  })
  @ApiResponse({ status: 200, type: MessageResponseDto })
  async claim(
    @Param('token') token: string,
    @Body() dto: ClaimTrackingDto,
    @CurrentUser() user: User,
    @Req() req: Request,
  ) {
    return this.tracking.claim(token, user.id, dto, req.ip ?? 'unknown');
  }

  @Delete('recipient-tracking/:token')
  @UseGuards(AuthGuard)
  @ApiBearerAuth('JWT')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Remove my recipient account access without changing delivery history',
  })
  @ApiResponse({ status: 200, type: MessageResponseDto })
  async remove(@Param('token') token: string, @CurrentUser() user: User) {
    return this.tracking.removeClaim(token, user.id);
  }

  @Get('deliveries/:id/tracking')
  @UseGuards(AuthGuard)
  @ApiBearerAuth('JWT')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Read tracking-link management state as sender, owning member or admin',
  })
  @ApiResponse({ status: 200, type: TrackingLinkResponseDto })
  async state(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
  ) {
    return this.tracking.management(id, user.id);
  }

  @Post('deliveries/:id/tracking')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @ApiBearerAuth('JWT')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary:
      'Issue/rotate or revoke tracking and its recipient claim with the current tracking version',
  })
  @ApiResponse({ status: 200, type: IssuedTrackingLinkResponseDto })
  async manage(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ManageTrackingDto,
    @CurrentUser() user: User,
  ) {
    return this.tracking.manage(id, user.id, dto);
  }

  @Get('deliveries/:id/tracking-sms')
  @UseGuards(AuthGuard, RBACGuard)
  @RequiredRoles(AdminRole.ADMIN)
  @ApiBearerAuth('JWT')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Read the delivery tracking SMS send state' })
  @ApiResponse({ status: 200, type: TrackingSmsResponseDto })
  async smsState(@Param('id', ParseUUIDPipe) id: string) {
    return this.sms.state(id);
  }

  @Post('deliveries/:id/tracking-sms/consent')
  @UseGuards(AuthGuard, RBACGuard)
  @RequiredRoles(AdminRole.ADMIN)
  @ApiBearerAuth('JWT')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Record a direct written consent reference from the recipient',
  })
  @ApiResponse({ status: 200, type: TrackingSmsResponseDto })
  async smsConsent(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
    @Body() dto: TrackingSmsConsentDto,
  ) {
    return this.sms.recordConsent(id, user.id, dto.reference);
  }

  @Post('deliveries/:id/tracking-sms')
  @UseGuards(AuthGuard, RBACGuard)
  @RequiredRoles(AdminRole.ADMIN)
  @ApiBearerAuth('JWT')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({
    summary: 'Queue one tracking SMS for a delivery with recipient consent',
  })
  @ApiResponse({ status: 200, type: TrackingSmsResponseDto })
  async sendSms(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
  ) {
    return this.sms.enqueue(id, user.id);
  }

  @Post('track/:token/sms-opt-out')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  @ApiOperation({
    summary: 'Stop future tracking texts using a link from a tracking SMS',
  })
  @ApiResponse({ status: 200, type: MessageResponseDto })
  async smsOptOut(@Param('token') token: string) {
    return this.sms.optOut(token);
  }
}
