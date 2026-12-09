import { Module } from '@nestjs/common';
import { PlayersService } from './players.service';
import { PlayersController } from './players.controller';
import { PlayerEditService } from './player-edit.service';

@Module({
  controllers: [PlayersController],
  providers: [PlayersService, PlayerEditService],
  exports: [PlayersService],
})
export class PlayersModule {}
