import { paySeasonPrize } from '../finances/season-finances';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { singleMatchWinner } from '../matches/match-result.rules';
import { isStrictFinalRoundOrStage } from './season-trophies.service';
import {
  CONTINENTAL_FIXED_PRIZE_CONFIG,
  CompetitionPrizeRowKey,
  ContinentalPrizeConfig,
  loadCompetitionPrizeRulesFromDb,
  resolveCountryPrizeMultiplier,
  resolvePrizeAmountForStage,
} from './competition-prize-rules';

export type { ContinentalPrizeConfig };

@Injectable()
export class ContinentalCoefficientService {
  private readonly logger = new Logger(ContinentalCoefficientService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Bảng định mức tiền thưởng Cúp Châu Lục CỐ ĐỊNH (Không phụ thuộc vào rank của quốc gia)
   */
  getContinentalFixedPrizeConfig(): Record<string, ContinentalPrizeConfig> {
    return CONTINENTAL_FIXED_PRIZE_CONFIG;
  }

  /**
   * Phương thức dựng sẵn: Ghi nhận điểm số hệ số ngay khi 1 trận đấu Cúp Châu Lục kết thúc.
   * Dành cho Module Thi Đấu (Match Simulation Engine) gọi sau này.
   */
  async recordMatchResult(matchId: bigint): Promise<{ homeClubPoints: number; awayClubPoints: number; processed: boolean }> {
    const match = await this.prisma.matches.findUnique({
      where: { id: matchId },
      include: {
        competition_seasons: {
          include: { competitions: true },
        },
        clubs_matches_home_club_idToclubs: { select: { id: true, country_id: true } },
        clubs_matches_away_club_idToclubs: { select: { id: true, country_id: true } },
      },
    });

    if (!match || match.competition_seasons?.competitions?.scope !== 'CONTINENTAL' || match.status !== 'COMPLETED') {
      return { homeClubPoints: 0, awayClubPoints: 0, processed: false };
    }

    let homeClubPoints = 0;
    let awayClubPoints = 0;

    const homeScore = match.home_score ?? 0;
    const awayScore = match.away_score ?? 0;

    if (homeScore > awayScore) {
      homeClubPoints = 2.0;
    } else if (awayScore > homeScore) {
      awayClubPoints = 2.0;
    } else {
      homeClubPoints = 1.0;
      awayClubPoints = 1.0;
    }

    this.logger.debug(
      `[recordMatchResult] Trận ${matchId}: Home ${match.home_club_id} (+${homeClubPoints}đ), Away ${match.away_club_id} (+${awayClubPoints}đ)`,
    );

    return { homeClubPoints, awayClubPoints, processed: true };
  }

  /**
   * Tính toán điểm hệ số mùa giải (UEFA-style Coefficient Engine) của tất cả các quốc gia
   * dựa trên toàn bộ kết quả các trận C1, C2, C3 trong mùa vừa qua.
   */
  async calculateSeasonCountryCoefficients(seasonId: bigint): Promise<Map<string, {
    countryId: bigint;
    totalMatchPoints: number;
    bonusPoints: number;
    participatingClubs: number;
    seasonCoefficient: number;
  }>> {
    const result = new Map<string, {
      countryId: bigint;
      totalMatchPoints: number;
      bonusPoints: number;
      participatingClubs: number;
      seasonCoefficient: number;
    }>();

    // 1. Lấy tất cả các trận Cúp Châu Lục đã đá trong mùa
    const continentalMatches = await this.prisma.matches.findMany({
      where: {
        season_id: seasonId,
        competition_seasons: {
          competitions: { scope: 'CONTINENTAL' },
        },
        status: { in: ['FINISHED', 'COMPLETED'] },
      },
      include: {
        competition_seasons: { select: { competition_id: true } },
        competition_stages: { select: { name: true, stage_type: true } },
        stage_rounds: { select: { name: true, round_no: true } },
        clubs_matches_home_club_idToclubs: { select: { id: true, country_id: true } },
        clubs_matches_away_club_idToclubs: { select: { id: true, country_id: true } },
      },
    });

    // 2. Tìm tất cả CLB tham gia Cúp Châu Lục mùa này theo từng quốc gia
    const stageTeams = await this.prisma.stage_teams.findMany({
      where: {
        competition_stages: {
          competition_seasons: {
            season_id: seasonId,
            competitions: { scope: 'CONTINENTAL' },
          },
        },
      },
      select: { club_id: true, country_id: true },
    });

    const clubsByCountry = new Map<string, Set<string>>();
    for (const st of stageTeams) {
      if (st.country_id) {
        const cId = st.country_id.toString();
        if (!clubsByCountry.has(cId)) clubsByCountry.set(cId, new Set());
        clubsByCountry.get(cId)!.add(st.club_id.toString());
      }
    }

    // Khởi tạo map kết quả cho các nước có đội tham dự
    clubsByCountry.forEach((clubs, cId) => {
      result.set(cId, {
        countryId: BigInt(cId),
        totalMatchPoints: 0,
        bonusPoints: 0,
        participatingClubs: clubs.size,
        seasonCoefficient: 0,
      });
    });

    // 3. Tính điểm thi đấu từng trận
    for (const m of continentalMatches) {
      const homeCountryId = m.clubs_matches_home_club_idToclubs?.country_id?.toString();
      const awayCountryId = m.clubs_matches_away_club_idToclubs?.country_id?.toString();
      const homeScore = m.home_score ?? 0;
      const awayScore = m.away_score ?? 0;

      if (homeCountryId && result.has(homeCountryId)) {
        const item = result.get(homeCountryId)!;
        if (homeScore > awayScore) item.totalMatchPoints += 2.0;
        else if (homeScore === awayScore) item.totalMatchPoints += 1.0;
      }

      if (awayCountryId && result.has(awayCountryId)) {
        const item = result.get(awayCountryId)!;
        if (awayScore > homeScore) item.totalMatchPoints += 2.0;
        else if (homeScore === awayScore) item.totalMatchPoints += 1.0;
      }

      // Điểm thưởng chỉ trao cho trận Chung kết thực thụ (không phải Tứ kết/Bán kết)
      if (isStrictFinalRoundOrStage(m.stage_rounds?.name, m.competition_stages?.name)) {
        if (homeCountryId && result.has(homeCountryId)) result.get(homeCountryId)!.bonusPoints += 1.0;
        if (awayCountryId && result.has(awayCountryId)) result.get(awayCountryId)!.bonusPoints += 1.0;
      }
    }

    // 4. Tính hệ số trung bình của từng quốc gia
    result.forEach((item) => {
      const totalPoints = item.totalMatchPoints + item.bonusPoints;
      const divisor = Math.max(1, item.participatingClubs);
      item.seasonCoefficient = Number((totalPoints / divisor).toFixed(4));
    });

    return result;
  }

  /**
   * Cập nhật điểm hệ số tích lũy & xếp hạng lại các quốc gia theo từng Liên đoàn Châu Lục,
   * lưu snapshot mới vào bảng country_rankings cho Mùa giải mới.
   */
  async updateCountryRankingsForNewSeason(worldId: bigint, completedSeasonId: bigint): Promise<{
    updatedCountriesCount: number;
    topCountriesByConfed: Record<string, Array<{ countryName: string; rank: number; previousRank: number; points: number }>>;
  }> {
    const seasonCoeffMap = await this.calculateSeasonCountryCoefficients(completedSeasonId);
    const completedSeason = await this.prisma.seasons.findUnique({
      where: { id: completedSeasonId },
      select: { end_date: true },
    });
    const rawDate = completedSeason?.end_date ? new Date(completedSeason.end_date) : new Date();
    const rankingDate = new Date(Date.UTC(rawDate.getUTCFullYear(), rawDate.getUTCMonth(), rawDate.getUTCDate()));

    // Lấy toàn bộ quốc gia kèm liên đoàn châu lục (baseline trước ngày snapshot hiện tại để retry luôn idempotent)
    const allCountries = await this.prisma.countries.findMany({
      include: {
        confederations_countries_confederation_idToconfederations: true,
        country_rankings: {
          where: {
            world_id: worldId,
            ranking_type: 'LEAGUE_COEFFICIENT',
            ranking_date: { lt: rankingDate },
          },
          orderBy: { ranking_date: 'desc' },
          take: 1,
        },
      },
    });

    // Gom nhóm theo Liên đoàn (Confederation)
    const byConfed = new Map<string, Array<{
      countryId: bigint;
      countryName: string;
      confedCode: string;
      oldRank: number;
      oldPoints: number;
      oldCoeff: number;
      seasonCoeff: number;
      newPoints: number;
    }>>();

    for (const c of allCountries) {
      const confed = c.confederations_countries_confederation_idToconfederations;
      const confedCode = confed?.code || 'UEFA';
      if (!byConfed.has(confedCode)) byConfed.set(confedCode, []);

      const lastRanking = c.country_rankings?.[0];
      const oldRank = lastRanking?.rank || 99;
      const oldPoints = Number(lastRanking?.points || 50.0);
      const oldCoeff = Number(lastRanking?.coefficient || 5.0);

      const seasonData = seasonCoeffMap.get(c.id.toString());
      const seasonCoeff = seasonData ? seasonData.seasonCoefficient : 0;
      // Công thức UEFA: Điểm hệ số mới = điểm cũ (chiết khấu mùa cũ) + điểm mùa vừa xong
      const newPoints = Number((oldPoints * 0.8 + seasonCoeff * 10).toFixed(2));

      byConfed.get(confedCode)!.push({
        countryId: c.id,
        countryName: c.name,
        confedCode,
        oldRank,
        oldPoints,
        oldCoeff,
        seasonCoeff,
        newPoints,
      });
    }

    let updatedCountriesCount = 0;
    const topCountriesByConfed: Record<string, any[]> = {};
    const rowsToInsert: Array<{
      world_id: bigint;
      country_id: bigint;
      ranking_type: 'LEAGUE_COEFFICIENT';
      ranking_date: Date;
      rank: number;
      previous_rank: number;
      points: number;
      coefficient: number;
    }> = [];

    for (const [confedCode, countryList] of byConfed.entries()) {
      // Sắp xếp các quốc gia trong liên đoàn theo điểm hệ số mới giảm dần
      countryList.sort((a, b) => b.newPoints - a.newPoints);

      topCountriesByConfed[confedCode] = [];

      for (let r = 0; r < countryList.length; r++) {
        const item = countryList[r];
        const newRank = r + 1;

        rowsToInsert.push({
          world_id: worldId,
          country_id: item.countryId,
          ranking_type: 'LEAGUE_COEFFICIENT',
          ranking_date: rankingDate,
          rank: newRank,
          previous_rank: item.oldRank,
          points: item.newPoints,
          coefficient: Number((item.newPoints / 10).toFixed(4)),
        });

        updatedCountriesCount++;

        if (newRank <= 4) {
          topCountriesByConfed[confedCode].push({
            countryName: item.countryName,
            rank: newRank,
            previousRank: item.oldRank,
            points: item.newPoints,
          });
        }
      }
    }

    // Ghi snapshot nguyên tử & idempotent cho ngày kết thúc mùa
    await this.prisma.$transaction(async (tx) => {
      await tx.country_rankings.deleteMany({
        where: {
          world_id: worldId,
          ranking_type: 'LEAGUE_COEFFICIENT',
          ranking_date: rankingDate,
        },
      });
      if (rowsToInsert.length > 0) {
        await tx.country_rankings.createMany({ data: rowsToInsert });
      }
    });

    this.logger.log(`✅ [updateCountryRankingsForNewSeason] Đã xếp hạng lại thành công ${updatedCountriesCount} quốc gia theo hệ số mới.`);

    return {
      updatedCountriesCount,
      topCountriesByConfed,
    };
  }

  /**
   * Tra cứu hệ số nhân tiền thưởng giải VĐQG mùa mới (Prize Multiplier) dựa trên thứ hạng quốc gia
   */
  async getCountryPrizeMultiplier(countryId: bigint, worldId: bigint, competitionId: bigint = 1n): Promise<number> {
    const latestRank = await this.prisma.country_rankings.findFirst({
      where: {
        country_id: countryId,
        ranking_type: 'LEAGUE_COEFFICIENT',
        world_id: worldId,
      },
      orderBy: { ranking_date: 'desc' },
      select: { rank: true },
    });

    let dbModifiers: Array<{ min_rank: number; max_rank: number; multiplier: any }> = [];
    if (typeof this.prisma.country_prize_modifiers?.findMany === 'function') {
      try {
        dbModifiers = await this.prisma.country_prize_modifiers.findMany({
          where: { competition_id: competitionId },
          select: { min_rank: true, max_rank: true, multiplier: true },
        });
      } catch {
        dbModifiers = [];
      }
    }

    return resolveCountryPrizeMultiplier(latestRank?.rank ?? null, dbModifiers);
  }

  /**
   * Trao tiền thưởng Cúp Châu Lục CỐ ĐỊNH 100% cho các CLB tham dự (Không phân biệt quốc gia).
   * Xác định Quán quân / Á quân / Bán kết / Tứ kết / Vòng 16 từ vòng KNOCKOUT thay vì standings vòng bảng.
   */
  async distributeContinentalFixedPrizes(completedSeason: any): Promise<{
    totalContinentalPrizes: number;
    clubsRewardedCount: number;
  }> {
    let totalContinentalPrizes = 0;
    let clubsRewardedCount = 0;

    const currency = await this.prisma.currencies.findUnique({ where: { code: 'CASH' } });
    if (!currency) throw new Error('CASH currency is not configured');

    const prizeConfigs = this.getContinentalFixedPrizeConfig();

    const continentalCompSeasons = await this.prisma.competition_seasons.findMany({
      where: {
        season_id: completedSeason.id,
        competitions: { scope: 'CONTINENTAL' },
      },
      include: {
        competitions: true,
        competition_stages: {
          include: {
            stage_standings: {
              select: { club_id: true },
            },
          },
        },
      },
    });

    const classifyKnockoutRoundTier = (roundNameRaw?: string | null): { rank: number; prizeKey: CompetitionPrizeRowKey } => {
      const name = (roundNameRaw || '').toLowerCase();
      if (isStrictFinalRoundOrStage(roundNameRaw)) return { rank: 2, prizeKey: 'RUNNER_UP' };
      if (name.includes('semi') || name.includes('bán kết')) return { rank: 4, prizeKey: 'SEMI_FINAL' };
      if (name.includes('quarter') || name.includes('tứ kết')) return { rank: 8, prizeKey: 'QUARTER_FINAL' };
      if (name.includes('16') || name.includes('1/8') || name.includes('vòng 1/8')) return { rank: 16, prizeKey: 'ROUND_16' };
      return { rank: 16, prizeKey: 'ROUND_16' };
    };

    for (const cs of continentalCompSeasons) {
      const prizeRules = await loadCompetitionPrizeRulesFromDb(this.prisma, {
        competitionId: cs.competition_id,
        competitionType: cs.competitions?.competition_type,
        scope: cs.competitions?.scope,
        participantType: cs.competitions?.participant_type,
        tier: cs.competitions?.tier,
        teamCount: cs.competitions?.total_teams,
        competitionSeasonId: cs.id,
      });

      // Map<clubIdStr, { clubId, rank, prize, label }> — chỉ giữ thành tích cao nhất (rank nhỏ nhất) mỗi CLB
      const bestTierByClub = new Map<string, { clubId: bigint; rank: number; prize: number; label: string }>();
      const upgradeClubTier = (clubId: bigint, rank: number, prize: number, label: string) => {
        const key = clubId.toString();
        const prev = bestTierByClub.get(key);
        if (!prev || rank < prev.rank) {
          bestTierByClub.set(key, { clubId, rank, prize, label });
        }
      };

      // 1. Ghi nhận tất cả CLB tham dự vòng bảng ở mức cơ sở (vòng bảng)
      const groupBasePrize = resolvePrizeAmountForStage(prizeRules, 'GROUP_STAGE');
      for (const stage of cs.competition_stages || []) {
        for (const s of stage.stage_standings || []) {
          if (s.club_id && groupBasePrize > 0) {
            upgradeClubTier(s.club_id, 32, groupBasePrize, 'Vòng Bảng');
          }
        }
      }

      // 2. Xác định thành tích thực tế từ các trận KNOCKOUT đã kết thúc
      const knockoutStageIds = (cs.competition_stages || [])
        .filter((st: any) => st.stage_type === 'KNOCKOUT')
        .map((st: any) => st.id);

      if (knockoutStageIds.length > 0) {
        const koMatches = await this.prisma.matches.findMany({
          where: {
            competition_season_id: cs.id,
            stage_id: { in: knockoutStageIds },
            status: { in: ['FINISHED', 'COMPLETED'] },
          },
          include: {
            stage_rounds: { select: { name: true, round_no: true } },
          },
        });

        for (const m of koMatches) {
          const rName = m.stage_rounds?.name || '';
          const tier = classifyKnockoutRoundTier(rName);
          if (isStrictFinalRoundOrStage(rName)) {
            const winnerId = singleMatchWinner(m);
            const championPrize = resolvePrizeAmountForStage(prizeRules, 'CHAMPION');
            const runnerUpPrize = resolvePrizeAmountForStage(prizeRules, 'RUNNER_UP');
            if (m.home_club_id) {
              const isWinner = winnerId === m.home_club_id;
              upgradeClubTier(
                m.home_club_id,
                isWinner ? 1 : 2,
                isWinner ? championPrize : runnerUpPrize,
                isWinner ? 'Vô Địch' : 'Á Quân',
              );
            }
            if (m.away_club_id) {
              const isWinner = winnerId === m.away_club_id;
              upgradeClubTier(
                m.away_club_id,
                isWinner ? 1 : 2,
                isWinner ? championPrize : runnerUpPrize,
                isWinner ? 'Vô Địch' : 'Á Quân',
              );
            }
          } else {
            const roundLabel =
              tier.rank === 4 ? 'Bán Kết' : tier.rank === 8 ? 'Tứ Kết' : 'Vòng 1/8';
            const stagePrize = resolvePrizeAmountForStage(prizeRules, tier.prizeKey);
            if (m.home_club_id) upgradeClubTier(m.home_club_id, tier.rank, stagePrize, roundLabel);
            if (m.away_club_id) upgradeClubTier(m.away_club_id, tier.rank, stagePrize, roundLabel);
          }
        }
      }

      for (const entry of bestTierByClub.values()) {
        if (entry.prize <= 0) continue;
        const paid = await paySeasonPrize(this.prisma, {
          clubId: entry.clubId,
          seasonId: completedSeason.id,
          seasonDay: completedSeason.total_days || 36,
          competitionSeasonId: cs.id,
          amount: entry.prize,
          rank: entry.rank,
          currencyId: currency.id,
          category: 'CONTINENTAL_CUP_PRIZE',
          description: `Tiền thưởng ${cs.name} (${entry.label}) - Mùa ${completedSeason.season_number}`,
        });
        if (paid) {
          totalContinentalPrizes += entry.prize;
          clubsRewardedCount++;
        }
      }
    }

    return { totalContinentalPrizes, clubsRewardedCount };
  }
}
