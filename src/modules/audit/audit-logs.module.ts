import { Module } from '@nestjs/common';
import { UsersModule } from '../users/users.module';
import { AuditLogsController } from './audit-logs.controller';

// Separate from AuditModule, which many modules import for writing.
@Module({ imports: [UsersModule], controllers: [AuditLogsController] })
export class AuditLogsModule {}
