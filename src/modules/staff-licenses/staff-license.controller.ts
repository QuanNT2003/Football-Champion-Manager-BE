import { BadRequestException, Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { StaffLicenseService } from './staff-license.service';

function parseId(value: string) {
  if (!/^[1-9]\d{0,19}$/.test(value) || BigInt(value) > 18446744073709551615n) {
    throw new BadRequestException('ID không hợp lệ');
  }
  return BigInt(value);
}

@ApiTags('Tập huấn nhân sự')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('clubs/:clubId/staff-license-courses')
export class StaffLicenseController {
  constructor(private readonly licenses: StaffLicenseService) {}

  @Get()
  getCourses(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string) {
    return this.licenses.getCourses(BigInt(user.id), parseId(clubId));
  }

  @Post(':staffId/start')
  start(@CurrentUser() user: AuthUser, @Param('clubId') clubId: string, @Param('staffId') staffId: string) {
    return this.licenses.start(BigInt(user.id), parseId(clubId), parseId(staffId));
  }
}
