import { Module } from '@nestjs/common';
import { CompetitionsService } from './competitions.service';
import { CompetitionsController } from './competitions.controller';
import { ContinentalCoefficientService } from './continental-coefficient.service';
import { SeasonTrophiesService } from './season-trophies.service';
import { AiClubMaintenanceService } from './ai-club-maintenance.service';
import { AcademyModule } from '../academy/academy.module';

@Module({
  imports: [AcademyModule],
  controllers: [CompetitionsController],
  providers: [
    CompetitionsService,
    ContinentalCoefficientService,
    SeasonTrophiesService,
    AiClubMaintenanceService,
  ],
  exports: [
    CompetitionsService,
    ContinentalCoefficientService,
    SeasonTrophiesService,
    AiClubMaintenanceService,
  ],
})
export class CompetitionsModule {}
