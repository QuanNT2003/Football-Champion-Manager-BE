import { ConflictException, Injectable, Logger, OnApplicationBootstrap, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { CompetitionsService } from '../competitions/competitions.service';
import { AiClubMaintenanceService } from '../competitions/ai-club-maintenance.service';
import { AiPlayerRecruitmentService } from '../competitions/ai-player-recruitment.service';
import { GAME_TIME_ZONE } from '@/common/match-schedule';
import { computeMedicalDepartmentEffects, computeMedicalStaffScore } from '@/common/director-effects';
import { settleDailyFinances } from '../finances/operating-costs';
import { FreeAgentTransfersService } from '../transfers/free-agent-transfers.service';
import { StaffLicenseService } from '../staff-licenses/staff-license.service';

@Injectable()
export class GameWorldService implements OnApplicationBootstrap {
  private readonly logger = new Logger(GameWorldService.name);
  private readonly advancingWorlds = new Set<string>();
  private midnightRunning = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly competitionsService: CompetitionsService,
    private readonly freeAgentTransfers: FreeAgentTransfersService,
    private readonly staffLicenses: StaffLicenseService,
    @Optional() private readonly aiPlayerRecruitment?: AiPlayerRecruitmentService,
    @Optional() private readonly aiClubMaintenance?: AiClubMaintenanceService,
  ) {}

  /**
   * Tự động kiểm tra khi server khởi động:
   * Nếu đang ở Day 1 của Mùa giải mà chưa có lịch thi đấu, tự động sinh lịch ngay lập tức!
   */
  async onApplicationBootstrap() {
    this.logger.log('GameWorldService: Kiểm tra trạng thái tự động hóa Day 1...');
    void this.checkAndTriggerDay1AutoGeneration(1n).catch((err) => {
      this.logger.error('Lỗi khởi động tự động Day 1:', err);
    });
  }

  /**
   * Cron Job tự động chạy mỗi nửa đêm: Tiến 1 ngày trong game
   */
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT, { timeZone: GAME_TIME_ZONE })
  async handleAutomaticMidnightCycle() {
    if (this.midnightRunning) return;
    this.midnightRunning = true;
    try {
      this.logger.log('Online Game Server: Tự động chạy chu kỳ chuyển ngày nửa đêm (Midnight Cycle)...');
      const worlds = await this.prisma.seasons.findMany({
        where: { status: 'ACTIVE' }, select: { world_id: true }, distinct: ['world_id'],
      });
      for (const { world_id } of worlds) {
        try {
          await this.advanceDay(world_id);
        } catch (error) {
          this.logger.error(`Không thể chuyển ngày cho thế giới ${world_id}`, error);
        }
      }
    } finally {
      this.midnightRunning = false;
    }
  }

  /**
   * Hàm kiểm tra và tự động sinh giải đấu + lịch thi đấu khi phát hiện Day 1
   */
  async checkAndTriggerDay1AutoGeneration(worldId: bigint = 1n) {
    try {
      const activeSeason = await this.prisma.seasons.findFirst({
        where: { world_id: worldId, status: 'ACTIVE' },
        orderBy: { season_number: 'desc' },
      });

      if (!activeSeason) return;

      // Nếu đang ở Day 1
      if (activeSeason.current_day === 1) {
        const compSeasonCount = await this.prisma.competition_seasons.count({
          where: { season_id: activeSeason.id },
        });

        const matchCount = await this.prisma.matches.count({
          where: { season_id: activeSeason.id },
        });

        if (compSeasonCount === 0) {
          this.logger.log(
            `🚀 [AUTO DAY 1] Phát hiện Mùa ${activeSeason.season_number} đang ở Day 1 nhưng chưa khởi tạo giải đấu. Bắt đầu tự động tạo toàn bộ giải đấu và sinh Fixtures...`,
          );

          const result = await this.competitionsService.initializeNewSeason({
            worldId: activeSeason.world_id.toString(),
            seasonNumber: activeSeason.season_number,
            autoGenerateFixtures: true,
          });

          this.logger.log(`🎉 [AUTO DAY 1 THÀNH CÔNG] ${result.message}`);
        } else if (matchCount === 0) {
          this.logger.log(
            `🚀 [AUTO DAY 1] Phát hiện Mùa ${activeSeason.season_number} đã có giải đấu nhưng chưa có lịch thi đấu. Bắt đầu sinh Fixtures...`,
          );

          const result = await this.competitionsService.generateSeasonFixtures({
            seasonId: activeSeason.id.toString(),
          });

          this.logger.log(`🎉 [AUTO DAY 1 THÀNH CÔNG] ${result.message}`);
        } else {
          this.logger.log(
            `ℹ️ [DAY 1 INFO] Mùa ${activeSeason.season_number} Day 1 đã sẵn sàng: ${compSeasonCount} giải đấu và ${matchCount} trận đấu được lên lịch.`,
          );
        }
      }
    } catch (err) {
      this.logger.error('Lỗi khi tự động kích hoạt sinh lịch đấu Day 1:', err);
    }
  }

  async getWorlds() {
    return this.prisma.game_worlds.findMany({
      orderBy: { id: 'asc' },
    });
  }

  async getCurrentTimeline(worldId: bigint = 1n) {
    const world = await this.prisma.game_worlds.findUnique({
      where: { id: worldId },
    });

    const activeSeason = await this.prisma.seasons.findFirst({
      where: { world_id: worldId, status: 'ACTIVE' },
      orderBy: { season_number: 'desc' },
    });

    const timeline = await this.prisma.server_timeline.findFirst({
      where: { world_id: worldId },
      orderBy: { id: 'desc' },
    });

    return {
      world,
      season: activeSeason
        ? {
            id: activeSeason.id.toString(),
            name: activeSeason.name,
            season_number: activeSeason.season_number,
            current_day: activeSeason.current_day,
            total_days: activeSeason.total_days,
            is_transfer_window_open: Boolean(activeSeason.is_transfer_window_open),
            status: activeSeason.status,
          }
        : null,
      timeline,
    };
  }

  /**
   * Tiến ngày trong mùa giải (Day 1 -> Day 40)
   * Khi hết Day 40 -> Tự động sang Season mới, Day 1 và tự động tạo giải đấu + lịch đấu!
   */
  async advanceDay(worldId: bigint = 1n) {
    const worldKey = worldId.toString();
    if (this.advancingWorlds.has(worldKey)) {
      throw new ConflictException('Thế giới này đang trong quá trình chuyển ngày, vui lòng thử lại sau');
    }
    this.advancingWorlds.add(worldKey);
    try {
      const season = await this.prisma.seasons.findFirst({
        where: { world_id: worldId, status: 'ACTIVE' },
        orderBy: { season_number: 'desc' },
      });

      if (!season) {
        return { message: 'Không có mùa giải đang hoạt động' };
      }

      const nextDay = season.current_day + 1;
      let seasonCompleted = false;
      let newSeasonData: any = null;

      if (nextDay > season.total_days) {
        seasonCompleted = true;
        const nextSeasonNumber = season.season_number + 1;
        this.logger.log(
          `🏁 Mùa ${season.season_number} đã kết thúc ${season.total_days} ngày! Bắt đầu chuyển giao sang Mùa ${nextSeasonNumber} Day 1...`,
        );

        // Chốt các đề nghị nhân sự tự do của ngày cuối mùa trước khi chuyển giao mùa mới
        await this.prisma.$transaction(tx => this.freeAgentTransfers.settleDay(tx, worldId), {
          timeout: 120000,
          isolationLevel: 'ReadCommitted',
        });

        // 1. Chuyển giao mùa giải toàn diện:
        // - Quét BXH thăng / xuống hạng Tier 1 -> 5
        // - Phân bổ suất Cúp C1 / C2 Châu Lục
        // - Tăng tuổi cầu thủ (+1 tuổi) & reset án phạt
        // - Khởi tạo Mùa giải mới & sinh lịch thi đấu Day 1
        const transitionResult = await this.competitionsService.processSeasonTransition({
          worldId: worldId.toString(),
          completedSeasonId: season.id.toString(),
          newSeasonNumber: nextSeasonNumber,
          agePlayers: true,
          initializeNewSeason: true,
        });

        newSeasonData = transitionResult.nextSeason;
        const nextSeason = await this.prisma.seasons.findFirst({ where: { world_id: worldId, status: 'ACTIVE' }, orderBy: { season_number: 'desc' } });
        if (nextSeason) await this.prisma.$transaction(tx => settleDailyFinances(tx, worldId, nextSeason.id, nextSeason.current_day), { timeout: 120000, isolationLevel: 'ReadCommitted' });
        this.logger.log(`🎉 [CHUYỂN GIAO MÙA THÀNH CÔNG] ${transitionResult.summary}`);
      } else {
        // Xác định thị trường chuyển nhượng: Mở vào Day 1 - 2 (đầu mùa) và Day 18 - 19 (giữa mùa)
        const wasTransferWindowOpen =
          season.is_transfer_window_open !== undefined
            ? Boolean(season.is_transfer_window_open)
            : (season.current_day <= 2) || (season.current_day >= 18 && season.current_day <= 19);
        const isTransferWindowOpen = (nextDay <= 2) || (nextDay >= 18 && nextDay <= 19);

        // Tiếp tục ngày tiếp theo trong mùa hiện tại
        await this.prisma.$transaction(async tx => {
          const advanced = await tx.seasons.updateMany({
            where: { id: season.id, current_day: season.current_day, status: 'ACTIVE' },
            data: {
              current_day: nextDay,
              is_transfer_window_open: isTransferWindowOpen,
            },
          });
          if (!advanced.count) throw new ConflictException('Ngày game đã được xử lý bởi một yêu cầu khác');
          // Settle the ending day, including Day 2/19, before closing the window.
          await this.freeAgentTransfers.settleDay(tx, worldId);
          await tx.$executeRaw`
          UPDATE server_timeline 
          SET season_day = ${nextDay},
              world_day = world_day + 1,
              real_date = DATE_ADD(real_date, INTERVAL 1 DAY),
              is_transfer_window_open = ${isTransferWindowOpen},
              updated_at = UTC_TIMESTAMP()
          WHERE world_id = ${worldId}
          `;
          await settleDailyFinances(tx, worldId, season.id, nextDay);
        }, { timeout: 120000, isolationLevel: 'ReadCommitted' });

        // Mở kỳ chuyển nhượng giữa mùa (Day 18): quét lại các CLB AI báo động tài chính để rao bán cứu quỹ
        if (nextDay === 18 && this.aiClubMaintenance) {
          try {
            await this.aiClubMaintenance.refreshAiFinancialDistressListings(worldId);
          } catch (err) {
            this.logger.warn('Lỗi khi cập nhật danh sách rao bán cứu quỹ CLB AI giữa mùa (Day 18):', err);
          }
        }

        // Ở các ngày ngoài kỳ chuyển nhượng: Chỉ tự động hủy đề nghị CẦU THỦ chưa có kết quả (staff không phụ thuộc kỳ chuyển nhượng)
        if (!isTransferWindowOpen) {
          try {
            await this.prisma.transfer_offers.updateMany({
              where: { status: 'PENDING', players: { world_id: worldId } },
              data: { status: 'CANCELLED' },
            });
          } catch (err) {
            this.logger.warn('Lỗi khi tự động hủy các offer pending khi đóng cửa thị trường:', err);
          }

          // Ngay khi TTCN vừa khép lại (Day 2 -> Day 3, Day 19 -> Day 20), sau khi đã chốt Free Agent & bán cầu thủ:
          // Kiểm tra lại đội hình CLB AI còn thiếu vị trí nào thì tự đôn cầu thủ trẻ lên Đội 1 (fallback sinh senior nếu vẫn dưới sàn cứng)
          if (wasTransferWindowOpen && this.aiPlayerRecruitment) {
            try {
              await this.aiPlayerRecruitment.reconcilePostTransferWindowSquads(worldId, {
                seasonId: season.id,
                seasonNumber: season.season_number,
                seasonDay: nextDay,
                totalDays: season.total_days || 36,
              });
            } catch (err) {
              this.logger.warn('Lỗi khi đôn cầu thủ trẻ CLB AI sau khi đóng TTCN:', err);
            }
          }
        }

        // Tự động kiểm tra và tiến vòng Knockout Cúp Quốc Gia & Cúp Châu Lục cho ngày mới
        try {
          const progressRes = await this.competitionsService.progressKnockoutStages(season.id, nextDay);
          if (progressRes.progressedCount > 0) {
            this.logger.log(`🏆 [KNOCKOUT PROGRESS] Ngày ${nextDay}: Đã tự động sinh thêm ${progressRes.progressedCount} trận đấu Knockout cho các Cúp.`);
          }
        } catch (err) {
          this.logger.error(`Lỗi khi tiến vòng Knockout Ngày ${nextDay}:`, err);
        }

        // Tự động kiểm tra và trao cúp tức thì cho các giải đấu vừa hạ màn trong ngày (Siêu cúp Day 3, Cúp QG, VĐQG...)
        try {
          const awardRes = await this.competitionsService.checkAndAwardCompletedCompetitions(season.id);
          if (awardRes.awardedCount > 0) {
            this.logger.log(`🏆 [TROPHIES AWARDED] Ngày ${nextDay}: Đã tự động trao cúp cho ${awardRes.awardedCount} giải đấu vừa khép lại!`);
          }
        } catch (err) {
          this.logger.error(`Lỗi khi tự động trao cúp ngày ${nextDay}:`, err);
        }
      }

      // Các tác vụ hồi phục chấn thương & thể lực hàng ngày (được giới hạn đúng world_id):
      await this.prisma.$executeRaw`
        UPDATE injuries inj
        INNER JOIN players p ON p.id = inj.player_id
        SET inj.status = CASE WHEN inj.days_remaining <= 1 THEN 'HEALED' ELSE inj.status END,
            inj.actual_return_date = CASE WHEN inj.days_remaining <= 1 THEN UTC_DATE() ELSE inj.actual_return_date END,
            inj.days_remaining = GREATEST(0, inj.days_remaining - 1)
        WHERE p.world_id = ${worldId}
          AND inj.days_remaining > 0
          AND inj.status IN ('ACTIVE', 'RECOVERING')
      `;

      await this.prisma.$executeRaw`
        UPDATE player_status ps
        INNER JOIN players p ON p.id = ps.player_id
        SET ps.is_injured = 0
        WHERE p.world_id = ${worldId}
          AND ps.is_injured = 1
          AND NOT EXISTS (
            SELECT 1 FROM injuries inj
            WHERE inj.player_id = ps.player_id AND inj.days_remaining > 0
              AND inj.status IN ('ACTIVE', 'RECOVERING')
          )
      `;

      await this.prisma.$executeRaw`
        UPDATE player_status ps
        INNER JOIN players p ON p.id = ps.player_id
        SET ps.\`condition\` = LEAST(100, ps.\`condition\` + 10),
            ps.fitness = LEAST(100, ps.fitness + 5)
        WHERE p.world_id = ${worldId}
          AND ps.is_injured = 0
      `;

      // Bonus hồi phục thể lực & rút ngắn chấn thương từ đội ngũ Y tế (PHYSIO_DIRECTOR + PHYSIO)
      try {
        await this.applyDailyMedicalStaffBonus(worldId);
      } catch (medErr) {
        this.logger.warn('Không thể áp dụng bonus hồi phục y tế hằng ngày:', medErr);
      }

      try {
        await this.staffLicenses.processDue(worldId);
      } catch (error) {
        this.logger.error('Không thể hoàn tất khóa tập huấn nhân sự. Sẽ thử lại ở lần chuyển ngày hoặc khi mở màn staff.', error);
      }

      return {
        message: seasonCompleted
          ? `Mùa giải ${season.season_number} đã hoàn tất! Đã tự động tạo Mùa ${newSeasonData?.seasonNumber} và sinh toàn bộ giải đấu, lịch thi đấu Day 1!`
          : `Đã chuyển sang Ngày ${nextDay} / ${season.total_days} của Mùa ${season.season_number}`,
        current_day: seasonCompleted ? 1 : nextDay,
        season_number: seasonCompleted ? newSeasonData?.seasonNumber : season.season_number,
        season_completed: seasonCompleted,
        auto_generated_fixtures: seasonCompleted,
        daily_grant: 25000,
        stamina_recovered: true,
      };
    } finally {
      this.advancingWorlds.delete(worldKey);
    }
  }

  /**
   * Áp dụng bonus hồi phục hằng ngày từ bộ phận Y tế (PHYSIO_DIRECTOR & PHYSIO):
   * - Tăng thêm tối đa +3 condition và +2 fitness mỗi ngày cho cầu thủ khỏe mạnh.
   * - Xác suất tối đa 15%/ngày rút thêm 1 ngày chấn thương cho cầu thủ đang nằm viện (days_remaining > 1).
   */
  private async applyDailyMedicalStaffBonus(worldId: bigint) {
    if (typeof this.prisma.staff_contracts?.findMany !== 'function') return;

    const medicalContracts = await this.prisma.staff_contracts.findMany({
      where: {
        status: 'ACTIVE',
        role: { in: ['PHYSIO_DIRECTOR', 'PHYSIO'] },
        clubs: { world_id: worldId },
      },
      select: {
        club_id: true,
        role: true,
        staff: {
          select: {
            staff_attributes: {
              select: {
                physiotherapy: true,
                injury_prevent: true,
                rehabilitation: true,
                sports_science: true,
              },
            },
          },
        },
      },
    });

    if (!medicalContracts.length) return;

    const bestByClub = new Map<
      string,
      {
        clubId: bigint;
        directorAttrs: any | null;
        directorScore: number;
        physioAttrs: any | null;
        physioScore: number;
      }
    >();

    for (const mc of medicalContracts) {
      const attrs = mc.staff?.staff_attributes;
      if (!attrs) continue;
      const key = mc.club_id.toString();
      const entry = bestByClub.get(key) ?? {
        clubId: mc.club_id,
        directorAttrs: null,
        directorScore: 0,
        physioAttrs: null,
        physioScore: 0,
      };
      const score = computeMedicalStaffScore(attrs);
      if (mc.role === 'PHYSIO_DIRECTOR' && score >= entry.directorScore) {
        entry.directorAttrs = attrs;
        entry.directorScore = score;
      } else if (mc.role === 'PHYSIO' && score >= entry.physioScore) {
        entry.physioAttrs = attrs;
        entry.physioScore = score;
      }
      bestByClub.set(key, entry);
    }

    const recoveryBuckets = new Map<string, { extraCond: number; extraFit: number; clubIds: bigint[] }>();
    const healChanceBuckets = new Map<number, bigint[]>();

    for (const entry of bestByClub.values()) {
      const effects = computeMedicalDepartmentEffects(entry.directorAttrs, entry.physioAttrs);
      if (!effects.active) continue;

      if (effects.extraConditionRecovery > 0 || effects.extraFitnessRecovery > 0) {
        const bKey = `${effects.extraConditionRecovery}:${effects.extraFitnessRecovery}`;
        const bucket = recoveryBuckets.get(bKey) ?? {
          extraCond: effects.extraConditionRecovery,
          extraFit: effects.extraFitnessRecovery,
          clubIds: [],
        };
        bucket.clubIds.push(entry.clubId);
        recoveryBuckets.set(bKey, bucket);
      }

      if (effects.extraInjuryHealChance > 0) {
        // Quantize to 2 decimals (0.01..0.15) to keep SQL bucket count tiny
        const chanceBucket = Math.round(effects.extraInjuryHealChance * 100) / 100;
        const list = healChanceBuckets.get(chanceBucket) ?? [];
        list.push(entry.clubId);
        healChanceBuckets.set(chanceBucket, list);
      }
    }

    const CHUNK = 500;
    for (const bucket of recoveryBuckets.values()) {
      for (let i = 0; i < bucket.clubIds.length; i += CHUNK) {
        const ids = bucket.clubIds.slice(i, i + CHUNK);
        await this.prisma.$executeRaw(Prisma.sql`
          UPDATE player_status ps
          INNER JOIN players p ON p.id = ps.player_id
          SET ps.\`condition\` = LEAST(100, ps.\`condition\` + ${bucket.extraCond}),
              ps.fitness = LEAST(100, ps.fitness + ${bucket.extraFit})
          WHERE p.world_id = ${worldId}
            AND p.current_club_id IN (${Prisma.join(ids)})
            AND ps.is_injured = 0
        `);
      }
    }

    for (const [chance, clubIds] of healChanceBuckets.entries()) {
      for (let i = 0; i < clubIds.length; i += CHUNK) {
        const ids = clubIds.slice(i, i + CHUNK);
        await this.prisma.$executeRaw(Prisma.sql`
          UPDATE injuries inj
          INNER JOIN players p ON p.id = inj.player_id
          SET inj.days_remaining = GREATEST(1, inj.days_remaining - 1)
          WHERE p.world_id = ${worldId}
            AND p.current_club_id IN (${Prisma.join(ids)})
            AND inj.days_remaining > 1
            AND inj.status IN ('ACTIVE', 'RECOVERING')
            AND RAND() < ${chance}
        `);
      }
    }
  }
}
