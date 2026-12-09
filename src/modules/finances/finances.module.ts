import { Module } from '@nestjs/common';
import { FinancesService } from './finances.service';
import { FinancesController } from './finances.controller';
import { SponsorshipsService } from './sponsorships.service';
import { WeeklyFinanceScheduler } from './weekly-finance.scheduler';

@Module({
  controllers: [FinancesController],
  providers: [FinancesService, SponsorshipsService, WeeklyFinanceScheduler],
  exports: [FinancesService],
})
export class FinancesModule {}
