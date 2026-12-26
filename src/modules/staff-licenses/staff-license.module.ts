import { Module } from '@nestjs/common';
import { StaffLicenseController } from './staff-license.controller';
import { StaffLicenseService } from './staff-license.service';

@Module({
  controllers: [StaffLicenseController],
  providers: [StaffLicenseService],
  exports: [StaffLicenseService],
})
export class StaffLicenseModule {}
