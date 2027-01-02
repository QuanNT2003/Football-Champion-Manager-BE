import { Module } from '@nestjs/common';
import { TransfersService } from './transfers.service';
import { TransfersController } from './transfers.controller';
import { FreeAgentTransfersService } from './free-agent-transfers.service';
import { AiTransferOffersService } from './ai-transfer-offers.service';
import { PlayersModule } from '../players/players.module';

@Module({
  imports: [PlayersModule],
  controllers: [TransfersController],
  providers: [TransfersService, FreeAgentTransfersService, AiTransferOffersService],
  exports: [TransfersService, FreeAgentTransfersService, AiTransferOffersService],
})
export class TransfersModule {}
