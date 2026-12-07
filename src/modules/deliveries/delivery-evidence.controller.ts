import {
  Body,
  Controller,
  Get,
  Headers,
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
  ApiConflictResponse,
  ApiBadRequestResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import type { Request } from 'express';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { User } from '../users/entities/user.entity';
import { getAuditRequestContext } from '../audit/audit-request-context';
import { IdempotencyService } from '../idempotency/idempotency.service';
import { PaginationQueryDto, paginated } from '../../common/dto/pagination.dto';
import {
  DeliveryResponseDto,
  toDeliveryResponse,
} from './dto/delivery-response.dto';
import {
  DeliveryActionDto,
  DeliveryPaymentDto,
  PodUploadDto,
  PodUploadResponseDto,
  PodDownloadResponseDto,
  PaginatedPaymentsResponseDto,
  PaginatedAttemptsResponseDto,
  PaymentSummaryResponseDto,
} from './dto/delivery-evidence.dto';
import { DeliveryEvidenceService } from './delivery-evidence.service';

@ApiTags('Delivery evidence')
@ApiBearerAuth('JWT')
@UseGuards(AuthGuard)
@Controller('deliveries')
@ApiUnauthorizedResponse({ description: 'Authentication required' })
@ApiForbiddenResponse({
  description:
    'Current active assigned driver or authorized operations required',
})
@ApiNotFoundResponse({ description: 'Delivery or evidence not found' })
@ApiConflictResponse({
  description: 'Stale version, conflicting identity or invalid lifecycle',
})
@ApiBadRequestResponse({ description: 'Invalid payment or evidence' })
export class DeliveryEvidenceController {
  constructor(
    private readonly evidence: DeliveryEvidenceService,
    private readonly replay: IdempotencyService,
  ) {}
  @Post(':id/actions')
  @HttpCode(200)
  @ApiSecurity('Idempotency-Key')
  @ApiOperation({
    summary:
      'Assigned driver action with mandatory attempt, return or photo evidence',
  })
  @ApiResponse({ status: 200, type: DeliveryResponseDto })
  async act(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeliveryActionDto,
    @CurrentUser() user: User,
    @Req() request: Request,
    @Headers('idempotency-key') key?: string,
  ) {
    return toDeliveryResponse(
      await this.evidence.act(
        id,
        dto,
        user.id,
        this.replay.extractKey({ 'idempotency-key': key }) ?? undefined,
        getAuditRequestContext(request),
      ),
    );
  }
  @Post(':id/payments')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Record an immutable cash receipt, including before physical delivery',
  })
  @ApiResponse({ status: 200, type: DeliveryResponseDto })
  async pay(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: DeliveryPaymentDto,
    @CurrentUser() user: User,
    @Req() request: Request,
  ) {
    return toDeliveryResponse(
      await this.evidence.pay(
        id,
        dto,
        user.id,
        getAuditRequestContext(request),
      ),
    );
  }
  @Post(':id/pod-uploads')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Issue a short-lived private photo upload for the assigned driver',
  })
  @ApiResponse({ status: 200, type: PodUploadResponseDto })
  async upload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PodUploadDto,
    @CurrentUser() user: User,
  ) {
    return await this.evidence.upload(id, dto, user.id);
  }
  @Get(':id/payments')
  @ApiOperation({ summary: 'List authorized delivery receipts' })
  @ApiResponse({ status: 200, type: PaginatedPaymentsResponseDto })
  async payments(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
    @Query() page: PaginationQueryDto,
  ) {
    return paginated(await this.evidence.payments(id, user.id, page), page);
  }
  @Get(':id/payment-summary')
  @ApiOperation({
    summary: 'Read expected, paid and outstanding handover cash',
  })
  @ApiResponse({ status: 200, type: PaymentSummaryResponseDto })
  async summary(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
  ) {
    return await this.evidence.summary(id, user.id);
  }
  @Get(':id/attempts')
  @ApiOperation({ summary: 'List authorized failed delivery attempts' })
  @ApiResponse({ status: 200, type: PaginatedAttemptsResponseDto })
  async attempts(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
    @Query() page: PaginationQueryDto,
  ) {
    return paginated(await this.evidence.attempts(id, user.id, page), page);
  }
  @Get(':id/proof')
  @ApiOperation({
    summary: 'Read an authorized short-lived link to immutable photo POD',
  })
  @ApiResponse({ status: 200, type: PodDownloadResponseDto })
  async proof(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
  ) {
    return await this.evidence.proof(id, user.id);
  }
}
