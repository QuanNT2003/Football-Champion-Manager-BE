import { Module } from '@nestjs/common';
import { TransfersService } from './transfers.service';
import { TransfersController } from './transfers.controller';
import { FreeAgentTransfersService } from './free-agent-transfers.service';

@Module({
  controllers: [TransfersController],
  providers: [TransfersService, FreeAgentTransfersService],
  exports: [TransfersService, FreeAgentTransfersService],
})
export class TransfersModule {}
