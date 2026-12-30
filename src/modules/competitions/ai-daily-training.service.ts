import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '@/prisma/prisma.service';
import { GAME_TIME_ZONE } from '@/common/match-schedule';
import { parseOptionalPositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import { TRAINING_COST, TRAINING_SLOTS } from '../training/training.rules';
import { TrainingService } from '../training/training.service';
import { getAiProfileConfig } from './ai-club-maintenance.rules';

/** Runs daily at 00:45 UTC (after advanceDay 00:00, staff 00:20, transfer offers 00:30, recruitment 00:35). */
export const AI_ELITE_DAILY_TRAINING_CRON = '0 45 0 * * *';

/** Safe fitness thresholds so daily training never exhausts matchday starters. */
export const ELITE_SAFE_TRAINING_FITNESS_FIRST_TEAM = 75;
export const ELITE_SAFE_TRAINING_FITNESS_YOUTH = 60;

export interface EliteTrainingCandidatePlayer {
  id: bigint;
  age?: number | null;
  hasAttributes: boolean;
  fitness: number | null;
  isInjured: boolean;
  isOnNationalDuty: boolean;
}

/**
 * Selects eligible players for an automated AI club's daily training session (ELITE or SELLING_CLUB).
 * - Enforces health checks (not injured, not on national duty), attribute presence,
 *   minimum training cost (>= 12), and safe fitness reserve threshold per squad type.
 * - For SELLING_CLUB FIRST_TEAM, only includes young players (`age <= 23`).
 */
export function filterEliteTrainingEligiblePlayerIds(
  players: EliteTrainingCandidatePlayer[],
  squadType: 'FIRST_TEAM' | 'YOUTH',
  aiProfile: string | null = 'ELITE',
): string[] {
  const profileCfg = getAiProfileConfig(aiProfile);
  if (profileCfg.dailyTrainingMode === 'NONE') return [];
  const maxFirstTeamAge = squadType === 'FIRST_TEAM' ? profileCfg.dailyTrainingFirstTeamMaxAge : null;
  const safeThreshold = Math.max(
    TRAINING_COST,
    squadType === 'FIRST_TEAM'
      ? ELITE_SAFE_TRAINING_FITNESS_FIRST_TEAM
      : ELITE_SAFE_TRAINING_FITNESS_YOUTH,
  );
  const ids: string[] = [];
  for (const p of players) {
    if (!p.hasAttributes) continue;
    if (p.isInjured || p.isOnNationalDuty) continue;
    if (p.fitness === null || !Number.isFinite(p.fitness) || p.fitness < safeThreshold) continue;
    if (maxFirstTeamAge != null && p.age != null && Number.isFinite(p.age) && p.age > maxFirstTeamAge) {
      continue;
    }
    ids.push(p.id.toString());
  }
  return ids;
}

export interface AiEliteDailyTrainingSummary {
  worldId: string;
  seasonNumber: number | null;
  seasonDay: number | null;
  skipped: boolean;
  eliteClubsChecked: number;
  sessionsExecuted: number;
  sessionsSkippedAlreadyTrained: number;
  sessionsSkippedNoEligiblePlayers: number;
  playersTrained: number;
  errorsCount: number;
}

@Injectable()
export class AiDailyTrainingService {
  private readonly logger = new Logger(AiDailyTrainingService.name);
  private running = false;
  private readonly runningWorlds = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly trainingService: TrainingService,
  ) {}

  @Cron(AI_ELITE_DAILY_TRAINING_CRON, {
    name: 'daily-ai-elite-training',
    timeZone: GAME_TIME_ZONE,
  })
  async runDailyCron() {
    if (this.running) return;
    this.running = true;
    try {
      const timelines = await this.prisma.server_timeline.findMany({
        where: { is_paused: false },
        select: { world_id: true },
      });
      for (const { world_id } of timelines) {
        try {
          await this.runDailyTrainingForWorld(world_id);
        } catch (error) {
          this.logger.error(`[AiDailyTraining] Lỗi tập luyện Elite AI thế giới ${world_id}:`, error);
        }
      }
    } catch (error) {
      this.logger.error('[AiDailyTraining] Lỗi cron tập luyện Elite AI:', error);
    } finally {
      this.running = false;
    }
  }

  async runDailyTrainingForWorld(
    worldId: bigint,
    options?: { countryId?: string },
  ): Promise<AiEliteDailyTrainingSummary> {
    const worldKey = worldId.toString();
    const empty: AiEliteDailyTrainingSummary = {
      worldId: worldKey,
      seasonNumber: null,
      seasonDay: null,
      skipped: true,
      eliteClubsChecked: 0,
      sessionsExecuted: 0,
      sessionsSkippedAlreadyTrained: 0,
      sessionsSkippedNoEligiblePlayers: 0,
      playersTrained: 0,
      errorsCount: 0,
    };

    if (this.runningWorlds.has(worldKey)) return empty;
    this.runningWorlds.add(worldKey);

    try {
      const countryFilterId = parseOptionalPositiveBigInt(options?.countryId, 'ID quốc gia') ?? null;
      const timeline = await this.prisma.server_timeline.findUnique({
        where: { world_id: worldId },
        include: { seasons: true },
      });
      if (!timeline || timeline.is_paused || timeline.seasons?.status !== 'ACTIVE') {
        return empty;
      }

      const seasonId = timeline.season_id;
      const seasonNumber = timeline.seasons.season_number;
      const seasonDay = timeline.season_day;

      const eliteClubs = await this.prisma.clubs.findMany({
        where: {
          world_id: worldId,
          owner_user_id: null,
          ai_profile: { in: ['ELITE', 'SELLING_CLUB'] },
          ...(countryFilterId ? { country_id: countryFilterId } : {}),
        },
        select: { id: true, ai_profile: true },
        orderBy: { id: 'asc' },
      });

      const summary: AiEliteDailyTrainingSummary = {
        worldId: worldKey,
        seasonNumber,
        seasonDay,
        skipped: false,
        eliteClubsChecked: eliteClubs.length,
        sessionsExecuted: 0,
        sessionsSkippedAlreadyTrained: 0,
        sessionsSkippedNoEligiblePlayers: 0,
        playersTrained: 0,
        errorsCount: 0,
      };

      if (eliteClubs.length === 0) return summary;

      const clubIds = eliteClubs.map((c) => c.id);
      const existingSessions = await this.prisma.training_sessions.findMany({
        where: {
          club_id: { in: clubIds },
          season_id: seasonId,
          season_day: seasonDay,
        },
        select: { club_id: true, plan: true },
      });

      const trainedKeys = new Set<string>();
      for (const s of existingSessions) {
        const sq = (s.plan as any)?.squadType === 'YOUTH' ? 'YOUTH' : 'FIRST_TEAM';
        trainedKeys.add(`${s.club_id.toString()}:${sq}`);
      }

      const squads: Array<'FIRST_TEAM' | 'YOUTH'> = ['FIRST_TEAM', 'YOUTH'];

      for (const club of eliteClubs) {
        for (const squadType of squads) {
          const key = `${club.id.toString()}:${squadType}`;
          if (trainedKeys.has(key)) {
            summary.sessionsSkippedAlreadyTrained++;
            continue;
          }

          try {
            const squadFilter =
              squadType === 'YOUTH'
                ? { squad_type: { in: ['YOUTH_U19', 'YOUTH_U21'] as any } }
                : { squad_type: 'FIRST_TEAM' as any };

            const players = await this.prisma.players.findMany({
              where: { current_club_id: club.id, ...squadFilter },
              select: {
                id: true,
                age: true,
                player_attributes: { select: { player_id: true } },
                player_status: {
                  select: { fitness: true, is_injured: true, is_on_national_duty: true },
                },
              },
              orderBy: { id: 'asc' },
            });

            const eligibleIds = filterEliteTrainingEligiblePlayerIds(
              players.map((p) => ({
                id: p.id,
                age: p.age,
                hasAttributes: Boolean(p.player_attributes),
                fitness: p.player_status ? Number(p.player_status.fitness) : null,
                isInjured: Boolean(p.player_status?.is_injured),
                isOnNationalDuty: Boolean(p.player_status?.is_on_national_duty),
              })),
              squadType,
              (club as any).ai_profile ?? 'ELITE',
            );

            if (eligibleIds.length === 0) {
              summary.sessionsSkippedNoEligiblePlayers++;
              continue;
            }

            const drillIds = await this.trainingService.getSuggestedDrillIdsForClub(club.id, squadType);
            if (drillIds.length !== TRAINING_SLOTS) {
              summary.sessionsSkippedNoEligiblePlayers++;
              continue;
            }

            const execResult = await this.trainingService.executeTrainingSession(
              club.id,
              {
                squadType,
                trainingTypeIds: drillIds,
                playerIds: eligibleIds,
              },
              { mode: 'AI_AUTOMATED' },
            );
            trainedKeys.add(key);
            if ((execResult as any)?.skippedAlreadyTrained) {
              summary.sessionsSkippedAlreadyTrained++;
            } else {
              summary.sessionsExecuted++;
              summary.playersTrained += eligibleIds.length;
            }
          } catch (error) {
            summary.errorsCount++;
            this.logger.warn(
              `[AiDailyTraining] Bỏ qua CLB ${club.id} (${squadType}) do lỗi: ${(error as Error)?.message || error}`,
            );
          }
        }
      }

      return summary;
    } finally {
      this.runningWorlds.delete(worldKey);
    }
  }
}
