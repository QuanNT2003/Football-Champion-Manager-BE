import { Module } from '@nestjs/common';
import { CompetitionsService } from './competitions.service';
import { CompetitionsController } from './competitions.controller';
import { ContinentalCoefficientService } from './continental-coefficient.service';
import { SeasonTrophiesService } from './season-trophies.service';
import { ReputationService } from './reputation.service';
import { AiClubMaintenanceService } from './ai-club-maintenance.service';
import { AiStaffLifecycleService } from './ai-staff-lifecycle.service';
import { AiPlayerRecruitmentService } from './ai-player-recruitment.service';
import { AiMarketShoppingService } from './ai-market-shopping.service';
import { AiDailyTrainingService } from './ai-daily-training.service';
import { RetirementService } from './retirement.service';
import { AcademyModule } from '../academy/academy.module';
import { TrainingModule } from '../training/training.module';
import { TransfersModule } from '../transfers/transfers.module';
import { AwardsModule } from '../awards/awards.module';
import { PlayersModule } from '../players/players.module';

@Module({
  imports: [AcademyModule, TrainingModule, TransfersModule, AwardsModule, PlayersModule],
  controllers: [CompetitionsController],
  providers: [
    CompetitionsService,
    ContinentalCoefficientService,
    SeasonTrophiesService,
    ReputationService,
    AiClubMaintenanceService,
    AiStaffLifecycleService,
    AiPlayerRecruitmentService,
    AiMarketShoppingService,
    AiDailyTrainingService,
    RetirementService,
  ],
  exports: [
    CompetitionsService,
    ContinentalCoefficientService,
    SeasonTrophiesService,
    ReputationService,
    AiClubMaintenanceService,
    AiStaffLifecycleService,
    AiPlayerRecruitmentService,
    AiMarketShoppingService,
    AiDailyTrainingService,
    RetirementService,
  ],
})
export class CompetitionsModule {}
