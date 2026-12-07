import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOkResponse,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import {
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { DataSource } from 'typeorm';
import { PaginationQueryDto } from '../../common/dto/pagination.dto';
import { AuthGuard } from '../auth/guards/auth.guard';
import { RBACGuard, RequiredRoles } from '../auth/guards/rbac.guard';
import { AdminRole } from '../users/entities/admin-role-assignment.entity';

export class AuditLogQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({
    description: 'Action, or a prefix ending in a dot such as "delivery."',
  })
  @IsOptional()
  @IsString()
  @Matches(/^[a-z_.-]+$/)
  @MaxLength(50)
  action?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Delivery, user or other record ID',
  })
  @IsOptional()
  @IsUUID()
  entityId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  actorId?: string;

  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsISO8601({ strict: true })
  from?: string;

  @ApiPropertyOptional({ format: 'date-time' })
  @IsOptional()
  @IsISO8601({ strict: true })
  to?: string;
}

export class AuditLogResponseDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() action!: string;
  @ApiProperty() entityType!: string;
  @ApiProperty({ format: 'uuid' }) entityId!: string;
  @ApiProperty({ format: 'uuid' }) actorId!: string;
  @ApiProperty({ type: String, nullable: true }) actorName!: string | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true }) businessId!:
    string | null;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true })
  before!: Record<string, unknown> | null;
  @ApiProperty({ type: 'object', additionalProperties: true, nullable: true })
  after!: Record<string, unknown> | null;
  @ApiProperty({ type: String, format: 'date-time' }) createdAt!: string;
}

export class PaginatedAuditLogResponseDto {
  @ApiProperty({ type: () => [AuditLogResponseDto] })
  items!: AuditLogResponseDto[];
  @ApiProperty() take!: number;
  @ApiProperty() skip!: number;
}

// Read-only, append-only history for staff to trace issues (S05). Network metadata stays out.
@ApiTags('Audit logs')
@ApiBearerAuth('JWT')
@ApiUnauthorizedResponse({ description: 'Authentication required' })
@ApiForbiddenResponse({ description: 'Platform staff role required' })
@Controller('audit-logs')
@UseGuards(AuthGuard, RBACGuard)
@RequiredRoles(AdminRole.SUPER_ADMIN, AdminRole.ADMIN, AdminRole.SUPPORT)
export class AuditLogsController {
  constructor(private readonly source: DataSource) {}

  @Get()
  @ApiOperation({ summary: 'List audit records, newest first' })
  @ApiOkResponse({ type: PaginatedAuditLogResponseDto })
  async list(@Query() q: AuditLogQueryDto) {
    const params: unknown[] = [q.take, q.skip];
    const where: string[] = [];
    if (q.action)
      where.push(
        q.action.endsWith('.')
          ? `a.action LIKE $${params.push(q.action.replace(/[_%]/g, '\\$&') + '%')}`
          : `a.action = $${params.push(q.action)}`,
      );
    if (q.entityId)
      where.push(`a."entityId" = $${params.push(q.entityId)}::uuid`);
    if (q.actorId) where.push(`a."actorId" = $${params.push(q.actorId)}::uuid`);
    if (q.from)
      where.push(`a."createdAt" >= $${params.push(q.from)}::timestamptz`);
    if (q.to) where.push(`a."createdAt" < $${params.push(q.to)}::timestamptz`);
    const items: AuditLogResponseDto[] = await this.source.query(
      `SELECT a.id, a.action, a."entityType", a."entityId", a."actorId", u."displayName" AS "actorName",
          a."businessId", a.before, a.after, a."createdAt"
        FROM audit_logs a LEFT JOIN users u ON u.id = a."actorId"
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY a."createdAt" DESC, a.id DESC LIMIT $1 OFFSET $2`,
      params,
    );
    return { items, take: q.take, skip: q.skip };
  }
}
