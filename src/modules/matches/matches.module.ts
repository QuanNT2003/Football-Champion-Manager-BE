import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { PlayersModule } from '../players/players.module';
import { MatchesService } from './matches.service';
import { MatchesController } from './matches.controller';
import { MatchSimulatorService } from './match-simulator.service';
import { MatchesGateway } from './matches.gateway';
import { MatchLineupService } from './match-lineup.service';
import { MatchResultService } from './match-result.service';
import { MatchAutoSchedulerService } from './match-auto-scheduler.service';
import { SeasonTrophiesService } from '../competitions/season-trophies.service';
import { ReputationService } from '../competitions/reputation.service';

@Module({
  imports: [AuthModule, PlayersModule],
  controllers: [MatchesController],
  providers: [
    MatchesService,
    MatchSimulatorService,
    MatchLineupService,
    MatchResultService,
    MatchesGateway,
    MatchAutoSchedulerService,
    SeasonTrophiesService,
    ReputationService,
  ],
  exports: [MatchesService, MatchSimulatorService],
})
export class MatchesModule {}
