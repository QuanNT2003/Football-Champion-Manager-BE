import { Module } from '@nestjs/common';
import { GameWorldService } from './game-world.service';
import { GameWorldController } from './game-world.controller';
import { CompetitionsModule } from '../competitions/competitions.module';
import { TransfersModule } from '../transfers/transfers.module';
import { StaffLicenseModule } from '../staff-licenses/staff-license.module';

@Module({
  imports: [CompetitionsModule, TransfersModule, StaffLicenseModule],
  controllers: [GameWorldController],
  providers: [GameWorldService],
  exports: [GameWorldService],
})
export class GameWorldModule {}
