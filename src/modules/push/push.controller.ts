import { Body, Controller, HttpCode, Post, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiNoContentResponse,
  ApiOperation,
  ApiTags,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { AuthGuard } from '../auth/guards/auth.guard';
import { User } from '../users/entities/user.entity';
import { PushTokenDto, RegisterPushDeviceDto } from './dto/push.dto';
import { PushService } from './push.service';

@ApiTags('Push notifications')
@ApiBearerAuth('JWT')
@ApiUnauthorizedResponse({ description: 'Authentication required' })
@Controller('push-devices')
@UseGuards(AuthGuard)
export class PushController {
  constructor(private readonly push: PushService) {}

  @Post()
  @HttpCode(204)
  @ApiOperation({ summary: 'Receive delivery notifications on this device' })
  @ApiNoContentResponse()
  async register(
    @Body() dto: RegisterPushDeviceDto,
    @CurrentUser() user: User,
  ) {
    await this.push.register(user.id, dto.app, dto.token);
  }

  @Post('unregister')
  @HttpCode(204)
  @ApiOperation({
    summary: 'Stop notifications on this device, for example at sign-out',
  })
  @ApiNoContentResponse()
  async unregister(@Body() dto: PushTokenDto, @CurrentUser() user: User) {
    await this.push.unregister(user.id, dto.token);
  }
}
