import { Module } from '@nestjs/common';
import { IndividualAwardsService } from './individual-awards.service';
import { AwardsController } from './awards.controller';

@Module({
  controllers: [AwardsController],
  providers: [IndividualAwardsService],
  exports: [IndividualAwardsService],
})
export class AwardsModule {}
