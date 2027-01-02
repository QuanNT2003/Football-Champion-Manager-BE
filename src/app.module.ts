import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './prisma/prisma.module';
import { AuthModule } from './modules/auth/auth.module';
import { GameWorldModule } from './modules/game-world/game-world.module';
import { ClubsModule } from './modules/clubs/clubs.module';
import { PlayersModule } from './modules/players/players.module';
import { TacticsModule } from './modules/tactics/tactics.module';
import { MatchesModule } from './modules/matches/matches.module';
import { CompetitionsModule } from './modules/competitions/competitions.module';
import { TransfersModule } from './modules/transfers/transfers.module';
import { FinancesModule } from './modules/finances/finances.module';
import { TrainingModule } from './modules/training/training.module';
import { AcademyModule } from './modules/academy/academy.module';
import { ScoutingModule } from './modules/scouting/scouting.module';
import { ClubRankingsModule } from './modules/rankings/club-rankings.module';
import { AwardsModule } from './modules/awards/awards.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: '.env',
      validate: (config: Record<string, unknown>) => {
        const jwtSecret = String(config.JWT_SECRET || '').trim();
        if (!jwtSecret || jwtSecret.length < 32) {
          throw new Error('JWT_SECRET environment variable must be configured with at least 32 characters');
        }
        return config;
      },
    }),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    GameWorldModule,
    ClubsModule,
    PlayersModule,
    TacticsModule,
    MatchesModule,
    CompetitionsModule,
    TransfersModule,
    FinancesModule,
    TrainingModule,
    AcademyModule,
    ScoutingModule,
    ClubRankingsModule,
    AwardsModule,
  ],
})
export class AppModule {}
