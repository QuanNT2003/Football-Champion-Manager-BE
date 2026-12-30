import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { parseOptionalPositiveBigInt } from '@/common/pipes/parse-bigint.pipe';
import {
  classifyPositionCategory,
  ConvertedPlayerStaffSpec,
  evaluateRetiredPlayerToStaff,
  PLAYER_RETIREMENT_MIN_AGE,
  shouldPlayerRetire,
  shouldStaffRetire,
  STAFF_RETIREMENT_MIN_AGE,
  staffTypeLabelVi,
} from './ai-club-maintenance.rules';

const SQL_CHUNK_SIZE = 250;
const CREATE_CONCURRENCY = 16;

export interface WorldRetirementSummary {
  retiredPlayersCount: number;
  retiredFreeAgentPlayersCount: number;
  retiredOwnedClubPlayersCount: number;
  retiredPlayersConvertedToStaffCount: number;
  retiredStaffCount: number;
  retiredFreeAgentStaffCount: number;
  retiredOwnedClubStaffCount: number;
  retiredPlayerIds: bigint[];
  retiredStaffIds: bigint[];
}

/**
 * Standalone retirement engine for ALL players and staff in a game world:
 * - Covers user-owned clubs, AI clubs, and unattached Free Agents alike.
 * - Persists retirement directly on `players.is_retired = true` and `staff.is_retired = true`.
 * - Also closes any active contracts with `status = 'RETIRED'`, cancels pending offers,
 *   clears transfer/loan listing flags and tactic slots, converts eligible retired players
 *   into Free Agent staff, and emits club news for user-owned clubs.
 */
@Injectable()
export class RetirementService {
  private readonly logger = new Logger(RetirementService.name);

  constructor(private readonly prisma: PrismaService) {}

  async processWorldRetirements(
    worldId: bigint,
    completedSeasonId: bigint,
    countryId?: string,
    random: () => number = Math.random,
  ): Promise<WorldRetirementSummary> {
    const completedSeason = await this.prisma.seasons.findFirst({
      where: { id: completedSeasonId, world_id: worldId },
      select: { id: true, season_number: true, total_days: true, end_date: true },
    });
    if (!completedSeason) {
      throw new NotFoundException('Không tìm thấy mùa giải trong thế giới này');
    }

    const now = new Date();
    const seasonDays = completedSeason.total_days || 36;
    const countryFilterId = parseOptionalPositiveBigInt(countryId, 'ID quốc gia') ?? null;

    const summary: WorldRetirementSummary = {
      retiredPlayersCount: 0,
      retiredFreeAgentPlayersCount: 0,
      retiredOwnedClubPlayersCount: 0,
      retiredPlayersConvertedToStaffCount: 0,
      retiredStaffCount: 0,
      retiredFreeAgentStaffCount: 0,
      retiredOwnedClubStaffCount: 0,
      retiredPlayerIds: [],
      retiredStaffIds: [],
    };

    // Preload club ownership metadata for retirement news (both user-owned and AI clubs)
    const clubMetaMap = new Map<bigint, { name: string; isOwned: boolean }>();
    if (typeof this.prisma.clubs?.findMany === 'function') {
      const clubs = await this.prisma.clubs.findMany({
        where: {
          world_id: worldId,
          ...(countryFilterId ? { country_id: countryFilterId } : {}),
        },
        select: { id: true, name: true, owner_user_id: true },
      });
      for (const c of clubs) {
        clubMetaMap.set(c.id, {
          name: c.name,
          isOwned: c.owner_user_id !== null && c.owner_user_id !== undefined,
        });
      }
    }

    // =========================================================================
    // 1. ALL PLAYERS RETIREMENT (User clubs + AI clubs + Free Agents)
    // =========================================================================
    const veteranPlayers =
      typeof this.prisma.players?.findMany === 'function'
        ? await this.prisma.players.findMany({
            where: {
              world_id: worldId,
              is_retired: false,
              age: { gte: PLAYER_RETIREMENT_MIN_AGE },
              ...(countryFilterId
                ? {
                    OR: [
                      { clubs_players_current_club_idToclubs: { country_id: countryFilterId } },
                      { current_club_id: null, nationality_id: countryFilterId },
                    ],
                  }
                : {}),
            },
            select: {
              id: true,
              age: true,
              ovr: true,
              reputation: true,
              nationality_id: true,
              birth_season: true,
              birth_season_day: true,
              first_name: true,
              last_name: true,
              photo_url: true,
              current_club_id: true,
              player_mentality: {
                select: {
                  professionalism: true,
                  determination: true,
                  complacency: true,
                  leadership: true,
                  temperament: true,
                  pressure_handling: true,
                  ambition: true,
                  loyalty: true,
                  adaptability: true,
                  injury_proneness: true,
                },
              },
              player_positions: {
                select: { is_preferred: true, positions: { select: { code: true } } },
              },
            },
          })
        : [];

    const retiringPlayers: Array<(typeof veteranPlayers)[number] & { primaryPositionCode: string }> = [];
    for (const p of veteranPlayers) {
      const primaryPosCode =
        p.player_positions?.find((pos) => pos.is_preferred)?.positions?.code ||
        p.player_positions?.[0]?.positions?.code ||
        'CM';
      const isGk = classifyPositionCategory(primaryPosCode) === 'GK';
      if (
        shouldPlayerRetire(
          p.age,
          {
            professionalism: p.player_mentality?.professionalism,
            injuryProneness: p.player_mentality?.injury_proneness,
            isGoalkeeper: isGk,
            ovr: p.ovr,
          },
          random,
        )
      ) {
        retiringPlayers.push({ ...p, primaryPositionCode: primaryPosCode });
      }
    }

    const retiringPlayerIds = retiringPlayers.map((p) => p.id);
    const convertedStaffByPlayerId = new Map<bigint, ConvertedPlayerStaffSpec>();
    const loanParentClubByPlayerId = new Map<bigint, bigint>();

    if (retiringPlayerIds.length > 0) {
      if (typeof this.prisma.player_contracts?.findMany === 'function') {
        for (const chunk of this.chunkArray(retiringPlayerIds, SQL_CHUNK_SIZE)) {
          const activeLoans = await this.prisma.player_contracts.findMany({
            where: {
              player_id: { in: chunk },
              status: 'ACTIVE',
              is_loan_contract: true,
              parent_club_id: { not: null },
            },
            select: { player_id: true, parent_club_id: true },
          });
          for (const loan of activeLoans) {
            if (loan.parent_club_id) loanParentClubByPlayerId.set(loan.player_id, loan.parent_club_id);
          }
        }
      }

      for (const chunk of this.chunkArray(retiringPlayerIds, SQL_CHUNK_SIZE)) {
        if (typeof this.prisma.players?.updateMany === 'function') {
          await this.prisma.players.updateMany({
            where: { id: { in: chunk } },
            data: { is_retired: true, current_club_id: null, squad_number: null },
          });
        }
        if (typeof this.prisma.player_contracts?.updateMany === 'function') {
          await this.prisma.player_contracts.updateMany({
            where: { player_id: { in: chunk }, status: 'ACTIVE' },
            data: { status: 'RETIRED', end_date: now },
          });
        }
        if (typeof this.prisma.transfer_offers?.updateMany === 'function') {
          await this.prisma.transfer_offers.updateMany({
            where: { player_id: { in: chunk }, status: 'PENDING' },
            data: { status: 'CANCELLED' },
          });
        }
        if (typeof this.prisma.player_status?.updateMany === 'function') {
          await this.prisma.player_status.updateMany({
            where: { player_id: { in: chunk } },
            data: { is_transfer_listed: false, is_loan_listed: false, asking_price: null },
          });
        }
        if (typeof this.prisma.club_tactic_positions?.updateMany === 'function') {
          await this.prisma.club_tactic_positions.updateMany({
            where: { player_id: { in: chunk } },
            data: { player_id: null },
          });
        }
      }

      summary.retiredPlayersCount = retiringPlayerIds.length;
      summary.retiredPlayerIds = retiringPlayerIds;
      for (const p of retiringPlayers) {
        if (p.current_club_id == null) {
          summary.retiredFreeAgentPlayersCount++;
        } else if (clubMetaMap.get(p.current_club_id)?.isOwned) {
          summary.retiredOwnedClubPlayersCount++;
        }
      }

      // Convert eligible retired players into Free Agent Staff
      if (typeof this.prisma.staff?.create === 'function') {
        const formations =
          typeof this.prisma.formations?.findMany === 'function'
            ? await this.prisma.formations.findMany({ select: { id: true }, orderBy: { id: 'asc' } })
            : [];
        const formationIds = formations.map((f) => f.id);

        const existingStaffPlayerIds = new Set<bigint>();
        if (typeof this.prisma.staff?.findMany === 'function') {
          for (const chunk of this.chunkArray(retiringPlayerIds, SQL_CHUNK_SIZE)) {
            const linked = await this.prisma.staff.findMany({
              where: { player_id: { in: chunk } },
              select: { player_id: true },
            });
            for (const row of linked) {
              if (row.player_id) existingStaffPlayerIds.add(row.player_id);
            }
          }
        }

        const attrsByPlayerId = new Map<bigint, any>();
        if (typeof this.prisma.player_attributes?.findMany === 'function') {
          for (const chunk of this.chunkArray(retiringPlayerIds, SQL_CHUNK_SIZE)) {
            const attrRows = await this.prisma.player_attributes.findMany({
              where: { player_id: { in: chunk } },
            });
            for (const row of attrRows) {
              attrsByPlayerId.set(row.player_id, row);
            }
          }
        }

        const specsToCreate: ConvertedPlayerStaffSpec[] = [];
        for (const p of retiringPlayers) {
          if (existingStaffPlayerIds.has(p.id)) continue;
          const converted = evaluateRetiredPlayerToStaff(
            {
              id: p.id,
              worldId,
              nationalityId: p.nationality_id ?? 3n,
              firstName: p.first_name,
              lastName: p.last_name,
              age: p.age,
              birthSeason: p.birth_season ?? Math.max(1, completedSeason.season_number - p.age),
              birthSeasonDay: p.birth_season_day ?? 1,
              ovr: p.ovr ?? 50,
              reputation: p.reputation ?? 1000,
              photoUrl: p.photo_url ?? null,
              positionCode: p.primaryPositionCode,
              mentality: p.player_mentality ?? null,
              attributes: attrsByPlayerId.get(p.id) ?? (p as any).player_attributes ?? null,
            },
            formationIds,
            random,
          );
          if (converted) {
            specsToCreate.push(converted);
            convertedStaffByPlayerId.set(p.id, converted);
          }
        }

        if (specsToCreate.length > 0) {
          await this.runWithConcurrency(specsToCreate, CREATE_CONCURRENCY, async (spec) => {
            await this.prisma.staff.create({
              data: {
                world_id: spec.worldId,
                player_id: spec.playerId,
                name: spec.name,
                birth_season: spec.birthSeason,
                birth_season_day: spec.birthSeasonDay,
                age: spec.age,
                staff_type: spec.staffType,
                nationality_id: spec.nationalityId,
                reputation: spec.reputation,
                ovr: spec.ovr,
                potential: spec.potential,
                coaching_license: spec.coachingLicense,
                preferred_formation_id: spec.preferredFormationId,
                secondary_formation_id: spec.secondaryFormationId,
                tactical_style: spec.tacticalStyle,
                is_retired: false,
                photo_url: spec.photoUrl,
                staff_attributes: { create: spec.attributes },
              },
            });
          });
          summary.retiredPlayersConvertedToStaffCount = specsToCreate.length;
        }
      }
    }

    const ownedRetirementNews: Prisma.club_newsCreateManyInput[] = [];
    for (const p of retiringPlayers) {
      const targetClubIds = new Set<bigint>();
      if (p.current_club_id) targetClubIds.add(p.current_club_id);
      const loanParentClubId = loanParentClubByPlayerId.get(p.id);
      if (loanParentClubId) targetClubIds.add(loanParentClubId);

      for (const notifyClubId of targetClubIds) {
        const clubMeta = clubMetaMap.get(notifyClubId);
        if (!clubMeta?.isOwned) continue;
        const pName = `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Cầu thủ';
        const newStaff = convertedStaffByPlayerId.get(p.id);
        ownedRetirementNews.push({
          club_id: notifyClubId,
          season_id: completedSeasonId,
          news_type: 'RETIREMENT',
          title: newStaff
            ? `Giải Nghệ: ${pName} treo giày và chuyển sang làm ${staffTypeLabelVi(newStaff.staffType)}`
            : `Giải Nghệ: ${pName} treo giày ở tuổi ${p.age}`,
          thumbnail_url: p.photo_url || null,
          content: newStaff
            ? `Sau sự nghiệp cống hiến đáng nhớ, ${pName} (${p.age} tuổi) đã chính thức treo giày cùng ${clubMeta.name} và chuyển sang sự nghiệp ${staffTypeLabelVi(newStaff.staffType)} (Bằng ${newStaff.coachingLicense}) trên thị trường nhân sự tự do.`
            : `Sau sự nghiệp cống hiến đáng nhớ, cầu thủ ${pName} (${p.age} tuổi) đã chính thức tuyên bố giải nghệ sau khi khép lại mùa giải cùng ${clubMeta.name}.`,
          published_at: now,
        });
      }
    }

    // =========================================================================
    // 2. ALL STAFF RETIREMENT (User clubs + AI clubs + Free Agents)
    // =========================================================================
    const retiringStaffIds: bigint[] = [];
    if (typeof this.prisma.staff?.findMany === 'function') {
      const veteranStaff = await this.prisma.staff.findMany({
        where: {
          world_id: worldId,
          is_retired: false,
          age: { gte: STAFF_RETIREMENT_MIN_AGE },
          ...(countryFilterId
            ? {
                OR: [
                  { staff_contracts: { some: { status: 'ACTIVE', clubs: { country_id: countryFilterId } } } },
                  { staff_contracts: { none: { status: 'ACTIVE' } }, nationality_id: countryFilterId },
                ],
              }
            : {}),
        },
        select: {
          id: true,
          name: true,
          age: true,
          photo_url: true,
          staff_contracts: {
            where: { status: 'ACTIVE' },
            select: { id: true, club_id: true, role: true },
          },
        },
      });

      for (const s of veteranStaff) {
        if (!shouldStaffRetire(s.age, random)) continue;
        retiringStaffIds.push(s.id);

        const activeContracts = Array.isArray(s.staff_contracts) ? s.staff_contracts : [];
        if (activeContracts.length === 0) {
          summary.retiredFreeAgentStaffCount++;
        } else {
          const notifiedClubs = new Set<bigint>();
          for (const sc of activeContracts) {
            if (notifiedClubs.has(sc.club_id)) continue;
            notifiedClubs.add(sc.club_id);
            const clubMeta = clubMetaMap.get(sc.club_id);
            if (clubMeta?.isOwned) {
              summary.retiredOwnedClubStaffCount++;
              ownedRetirementNews.push({
                club_id: sc.club_id,
                season_id: completedSeasonId,
                news_type: 'RETIREMENT',
                title: `Giải Nghệ: ${s.name || 'Nhân sự'} kết thúc sự nghiệp ở tuổi ${s.age}`,
                thumbnail_url: s.photo_url || null,
                content: `${s.name || 'Nhân sự'} (${s.age} tuổi) đã chính thức nghỉ hưu sau khi hoàn thành mùa giải cùng ${clubMeta.name}.`,
                published_at: now,
              });
            }
          }
        }
      }

      if (retiringStaffIds.length > 0) {
        for (const chunk of this.chunkArray(retiringStaffIds, SQL_CHUNK_SIZE)) {
          if (typeof this.prisma.staff?.updateMany === 'function') {
            await this.prisma.staff.updateMany({
              where: { id: { in: chunk } },
              data: { is_retired: true },
            });
          }
          if (typeof this.prisma.staff_contracts?.updateMany === 'function') {
            await this.prisma.staff_contracts.updateMany({
              where: { staff_id: { in: chunk }, status: 'ACTIVE' },
              data: {
                status: 'RETIRED',
                end_date: now,
                departure_season_number: completedSeason.season_number,
                departure_season_day: seasonDays,
              },
            });
          }
          if (typeof this.prisma.staff_offers?.updateMany === 'function') {
            await this.prisma.staff_offers.updateMany({
              where: { staff_id: { in: chunk }, status: 'PENDING' },
              data: { status: 'CANCELLED', updated_at: now },
            });
          }
          if (typeof this.prisma.staff_license_courses?.updateMany === 'function') {
            await this.prisma.staff_license_courses.updateMany({
              where: { staff_id: { in: chunk }, status: 'IN_PROGRESS' },
              data: { status: 'CANCELLED' },
            });
          }
        }
        summary.retiredStaffCount = retiringStaffIds.length;
        summary.retiredStaffIds = retiringStaffIds;
      }
    }

    if (ownedRetirementNews.length > 0 && typeof this.prisma.club_news?.createMany === 'function') {
      for (const chunk of this.chunkArray(ownedRetirementNews, SQL_CHUNK_SIZE)) {
        try {
          await this.prisma.club_news.createMany({ data: chunk });
        } catch (err) {
          this.logger.warn('[processWorldRetirements] Lỗi ghi club_news:', err);
        }
      }
    }

    this.logger.log(
      `[processWorldRetirements] World ${worldId}: retiredPlayers=${summary.retiredPlayersCount} (owned=${summary.retiredOwnedClubPlayersCount}, freeAgent=${summary.retiredFreeAgentPlayersCount}, convertedToStaff=${summary.retiredPlayersConvertedToStaffCount}), retiredStaff=${summary.retiredStaffCount} (owned=${summary.retiredOwnedClubStaffCount}, freeAgent=${summary.retiredFreeAgentStaffCount})`,
    );

    return summary;
  }

  private chunkArray<T>(items: T[], size: number): T[][] {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += size) {
      chunks.push(items.slice(i, i + size));
    }
    return chunks;
  }

  private async runWithConcurrency<T>(
    items: T[],
    concurrency: number,
    worker: (item: T) => Promise<void>,
  ): Promise<void> {
    if (items.length === 0) return;
    const limit = Math.max(1, Math.min(concurrency, items.length));
    let cursor = 0;
    const runners = Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const index = cursor++;
        await worker(items[index]);
      }
    });
    await Promise.all(runners);
  }
}
