import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { getAuditRequestContext } from '../audit/audit-request-context';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RBACGuard, RequiredRoles } from '../auth/guards/rbac.guard';
import { AdminRole } from '../users/entities/admin-role-assignment.entity';
import { User } from '../users/entities/user.entity';
import { CodCloseoutService } from './cod-closeout.service';
import {
  CloseoutCashDto,
  CloseoutDailyQueryDto,
  CloseoutDailyResponseDto,
  CloseoutPageResponseDto,
  CloseoutDiscrepancyDto,
  CloseoutLegacyDto,
  CloseoutListQueryDto,
  CloseoutPayoutResponseDto,
  CloseoutReferenceDto,
  CloseoutReserveDto,
} from './dto/cod-closeout.dto';

@ApiTags('COD closeout')
@ApiBearerAuth('JWT')
@ApiUnauthorizedResponse({ description: 'Authentication required' })
@ApiForbiddenResponse({
  description: 'Requires the corresponding platform operations role',
})
@Controller('finance/cod')
@UseGuards(AuthGuard, RBACGuard)
@RequiredRoles(AdminRole.ADMIN, AdminRole.SUPER_ADMIN)
export class CodCloseoutController {
  constructor(private readonly closeout: CodCloseoutService) {}

  @Get('daily')
  @ApiOperation({ summary: 'Read the Beirut business day cash reconciliation' })
  @ApiOkResponse({ type: CloseoutDailyResponseDto })
  async daily(@Query() query: CloseoutDailyQueryDto) {
    return await this.closeout.daily(query.date);
  }

  @Get()
  @ApiOperation({ summary: 'List records for COD cash closeout' })
  @ApiOkResponse({ type: CloseoutPageResponseDto })
  async list(@Query() query: CloseoutListQueryDto) {
    return await this.closeout.list(query);
  }

  @Get('payouts/:id/lines')
  @ApiOperation({ summary: 'List the deliveries claimed in a payout' })
  @ApiOkResponse({ type: CloseoutPageResponseDto })
  async payoutLines(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: PaginationQueryDto,
  ) {
    return await this.closeout.payoutLines(id, query);
  }

  @Post('receipts/:id/hand-ins')
  @ApiOperation({ summary: 'Record counted driver cash against a receipt' })
  async handIn(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CloseoutCashDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.closeout.handIn(
      id,
      body,
      user.id,
      getAuditRequestContext(request),
    );
  }

  @Post('receipts/:id/discrepancies')
  @ApiOperation({ summary: 'Flag a cash shortage or overage' })
  async discrepancy(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CloseoutDiscrepancyDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.closeout.discrepancy(
      id,
      body,
      user.id,
      getAuditRequestContext(request),
    );
  }

  @Post('discrepancies/:id/resolve')
  @ApiOperation({ summary: 'Close a reviewed cash discrepancy' })
  @RequiredRoles(AdminRole.SUPER_ADMIN)
  async resolveDiscrepancy(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CloseoutReferenceDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.closeout.resolveDiscrepancy(
      id,
      body.reference,
      user.id,
      getAuditRequestContext(request),
    );
  }

  @Post('deliveries/:id/fee-payments')
  @ApiOperation({ summary: 'Record a verified sender fee payment' })
  @RequiredRoles(AdminRole.SUPER_ADMIN)
  async feePayment(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CloseoutCashDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.closeout.feePayment(
      id,
      body,
      user.id,
      getAuditRequestContext(request),
    );
  }

  @Post('deliveries/:id/legacy-review')
  @ApiOperation({ summary: 'Review a legacy duplicate fee and prior payments' })
  @RequiredRoles(AdminRole.SUPER_ADMIN)
  async reviewLegacy(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CloseoutLegacyDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.closeout.reviewLegacy(
      id,
      body,
      user.id,
      getAuditRequestContext(request),
    );
  }

  @Post('payouts')
  @ApiOperation({
    summary: 'Reserve a cleared beneficiary payout or apply a fee offset',
  })
  @RequiredRoles(AdminRole.SUPER_ADMIN)
  @ApiCreatedResponse({ type: CloseoutPayoutResponseDto })
  async reserve(
    @Body() body: CloseoutReserveDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.closeout.reserve(
      body,
      user.id,
      getAuditRequestContext(request),
    );
  }

  @Post('payouts/:id/confirm')
  @ApiOperation({ summary: 'Confirm a manually paid payout' })
  @RequiredRoles(AdminRole.SUPER_ADMIN)
  @ApiCreatedResponse({ type: CloseoutPayoutResponseDto })
  async confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CloseoutReferenceDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.closeout.finishPayout(
      id,
      'paid',
      body.reference,
      user.id,
      getAuditRequestContext(request),
    );
  }

  @Post('payouts/:id/void')
  @ApiOperation({ summary: 'Release a reservation after verifying no payment' })
  @RequiredRoles(AdminRole.SUPER_ADMIN)
  @ApiCreatedResponse({ type: CloseoutPayoutResponseDto })
  async void(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: CloseoutReferenceDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return await this.closeout.finishPayout(
      id,
      'void',
      body.reference,
      user.id,
      getAuditRequestContext(request),
    );
  }
}
