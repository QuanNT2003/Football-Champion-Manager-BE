import { isFinishedMatch, singleMatchWinner } from '../matches/match-result.rules';
import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';

export function isStrictFinalRoundOrStage(roundName?: string | null, stageName?: string | null): boolean {
  const hasNonFinalQualifier = (raw?: string | null): boolean => {
    const text = (raw || '').trim().toLowerCase();
    if (!text) return false;
    return (
      text.includes('quarter') ||
      text.includes('semi') ||
      text.includes('tứ kết') ||
      text.includes('bán kết') ||
      text.includes('1st leg') ||
      text.includes('2nd leg') ||
      text.includes('lượt đi') ||
      text.includes('lượt về') ||
      text.includes('third') ||
      text.includes('tranh hạng') ||
      text.includes('play-off') ||
      text.includes('playoff') ||
      text.includes('round of') ||
      text.includes('vòng 1/') ||
      text.includes('vòng bảng') ||
      text.includes('group stage')
    );
  };

  const matchesFinalText = (raw?: string | null): boolean => {
    const text = (raw || '').trim().toLowerCase();
    if (!text || hasNonFinalQualifier(text)) return false;
    return (
      text === 'final' ||
      text === 'chung kết' ||
      /\bfinal\b/.test(text) ||
      text.includes('chung kết')
    );
  };

  // If the round name explicitly denotes a non-final round (e.g. "Semi-finals", "Quarter-finals"), never treat as Final
  if (hasNonFinalQualifier(roundName)) {
    return false;
  }

  return matchesFinalText(roundName) || matchesFinalText(stageName);
}

export function isClubTrophyParticipant(participantType?: string | null): boolean {
  if (!participantType) return true;
  return participantType === 'CLUB' || participantType === 'YOUTH_CLUB';
}

export function isLeagueStandingsTrophyCompetition(comp?: {
  competition_type?: string | null;
  format_type?: string | null;
  tier?: number | null;
} | null): boolean {
  if (!comp) return false;
  if (comp.competition_type === 'DOMESTIC_LEAGUE') return true;
  return comp.format_type === 'LEAGUE' && Number(comp.tier) > 0;
}

export interface AwardTrophyItem {
  clubId: bigint;
  clubName: string;
  competitionId: bigint;
  competitionName: string;
  seasonId: bigint;
  seasonNumber: number;
  titleType: 'CHAMPION' | 'RUNNER_UP' | 'THIRD_PLACE';
  trophyName: string;
  trophyUrl?: string | null;
  rankPosition: number;
  achievedAt: Date;
}

@Injectable()
export class SeasonTrophiesService {
  private readonly logger = new Logger(SeasonTrophiesService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * 1. TRAO CÚP TỨC THÌ NGAY SAU TRẬN CHUNG KẾT CÚP (VD: SIÊU CÚP DAY 3, CÚP QG, C1...)
   * Gọi ngay khi một trận đấu kết thúc.
   * Nếu là trận Chung kết và giải đấu chưa trao cúp, trao cúp ngay tức khắc cho Quán quân & Á quân!
   */
  async awardCupFinalTrophyImmediate(matchId: bigint) {
    try {
      const match = await this.prisma.matches.findUnique({
        where: { id: matchId },
        include: {
          competition_seasons: {
            include: {
              competitions: true,
              seasons: true,
            },
          },
          competition_stages: true,
          stage_rounds: true,
          clubs_matches_home_club_idToclubs: true,
          clubs_matches_away_club_idToclubs: true,
        },
      });

      if (!match || !isFinishedMatch(match) || !match.competition_seasons) {
        return { awarded: false, reason: 'Trận đấu chưa kết thúc hoặc không thuộc mùa giải' };
      }

      const cs = match.competition_seasons;
      const comp = (cs as any).competitions;
      const season = (cs as any).seasons;

      if (!comp || !season) return { awarded: false };

      // Áp dụng cho giải đấu cấp CLB (Đội 1 & Đội trẻ U21), bỏ qua giải ĐTQG và giải League tính điểm
      if (!isClubTrophyParticipant(comp.participant_type) || isLeagueStandingsTrophyCompetition(comp)) {
        return { awarded: false };
      }

      // 1. Kiểm tra cờ chống trùng: Nếu đã trao cúp rồi thì bỏ qua ngay!
      if ((cs as any).is_trophies_awarded) {
        return { awarded: false, reason: 'Giải đấu này đã được trao cúp mùa này' };
      }

      // 2. Kiểm tra xem có phải trận Chung Kết (Final) thực sự không (loại trừ Tứ kết / Bán kết / Lượt đi / Lượt về):
      const isSuperCup = comp.competition_type === 'DOMESTIC_SUPER_CUP';
      const isFinalMatch =
        isSuperCup ||
        isStrictFinalRoundOrStage(match.stage_rounds?.name, match.competition_stages?.name);

      if (!isFinalMatch) {
        return { awarded: false, reason: 'Không phải trận chung kết' };
      }

      if (!match.home_club_id || !match.away_club_id) {
        return { awarded: false };
      }

      // 3. Xác định Đội Thắng (Quán quân) & Đội Thua (Á quân)
      const winnerId = this.determineMatchWinnerId(match);
      if (!winnerId) return { awarded: false };

      const isHomeWinner = winnerId === match.home_club_id;
      const runnerUpId = isHomeWinner ? match.away_club_id : match.home_club_id;
      const winnerName = isHomeWinner
        ? match.clubs_matches_home_club_idToclubs?.name || 'CLB Vô Địch'
        : match.clubs_matches_away_club_idToclubs?.name || 'CLB Vô Địch';
      const runnerUpName = isHomeWinner
        ? match.clubs_matches_away_club_idToclubs?.name || 'CLB Á Quân'
        : match.clubs_matches_home_club_idToclubs?.name || 'CLB Á Quân';

      const matchDate = match.match_date || new Date();
      const seasonNumber = season.season_number;

      // 4. Lưu vào Database (Dùng try/catch chống trùng lặp theo Unique Key bao gồm club_id)
      const trophyCompName = cs.name || comp.name;
      await this.saveTrophySafely({
        clubId: winnerId,
        competitionId: comp.id,
        competitionSeasonId: cs.id,
        groupId: null,
        seasonId: season.id,
        seasonNumber: seasonNumber,
        titleType: 'CHAMPION',
        trophyName: `Vô Địch ${trophyCompName}`,
        trophyUrl: comp.trophy_url,
        rankPosition: 1,
        achievedAt: matchDate,
      });

      await this.saveTrophySafely({
        clubId: runnerUpId,
        competitionId: comp.id,
        competitionSeasonId: cs.id,
        groupId: null,
        seasonId: season.id,
        seasonNumber: seasonNumber,
        titleType: 'RUNNER_UP',
        trophyName: `Á Quân ${trophyCompName}`,
        trophyUrl: comp.trophy_url,
        rankPosition: 2,
        achievedAt: matchDate,
      });

      // 5. Đánh dấu cờ is_trophies_awarded = 1 để không bao giờ bị trao lại
      await this.prisma.$executeRaw`
        UPDATE competition_seasons 
        SET is_trophies_awarded = 1 
        WHERE id = ${cs.id}
      `;

      this.logger.log(
        `🏆 [LỄ TRAO CÚP TỨC THÌ] Trận Chung kết ${comp.name} kết thúc! ` +
          `CLB "${winnerName}" xưng vương Quán Quân, CLB "${runnerUpName}" đoạt Á Quân. ` +
          `Đã trao cúp trực tiếp vào Phòng Truyền Thống!`,
      );

      return {
        awarded: true,
        competitionName: comp.name,
        winner: { id: winnerId.toString(), name: winnerName },
        runnerUp: { id: runnerUpId.toString(), name: runnerUpName },
      };
    } catch (err) {
      this.logger.error(`Lỗi khi trao cúp tức thì sau trận ${matchId}:`, err);
      return { awarded: false, error: String(err) };
    }
  }

  /**
   * 2. TỰ ĐỘNG QUÉT CÁC GIẢI ĐẤU ĐÃ KẾT THÚC TRONG NGÀY
   * Được gọi mỗi khi game world chuyển ngày (advanceDay):
   * - Quét các giải Cúp nếu trận chung kết vừa đá xong thì trao ngay.
   * - Quét các giải VĐQG nếu đã hoàn tất toàn bộ vòng đấu thì trao cúp ngay.
   */
  async checkAndAwardCompletedCompetitions(seasonId: bigint) {
    const unawardedCompSeasons = await this.prisma.competition_seasons.findMany({
      where: {
        season_id: seasonId,
        is_trophies_awarded: false,
      },
      include: {
        competitions: true,
        seasons: true,
        competition_stages: {
          include: {
            stage_groups: {
              orderBy: { order_no: 'asc' },
              include: {
                stage_standings: {
                  include: { clubs: true },
                  orderBy: [
                    { points: 'desc' },
                    { goal_difference: 'desc' },
                    { goals_for: 'desc' },
                  ],
                },
              },
            },
            stage_standings: {
              include: { clubs: true },
              orderBy: [
                { points: 'desc' },
                { goal_difference: 'desc' },
                { goals_for: 'desc' },
              ],
            },
          },
        },
      },
    });

    if (unawardedCompSeasons.length === 0) return { awardedCount: 0 };

    let totalAwardedComps = 0;

    for (const cs of unawardedCompSeasons) {
      const comp = (cs as any).competitions;
      const season = (cs as any).seasons;
      if (!comp || !season) continue;
      if (!isClubTrophyParticipant(comp.participant_type)) continue;

      const compType = comp.competition_type;

      // A. Nếu là Giải VĐQG (League) -> Kiểm tra xem toàn bộ các trận đã FINISHED chưa
      if (isLeagueStandingsTrophyCompetition(comp)) {
        const totalMatches = await this.prisma.matches.count({
          where: { competition_season_id: cs.id },
        });

        if (totalMatches === 0) continue;

        const unfinishedCount = await this.prisma.matches.count({
          where: {
            competition_season_id: cs.id,
            status: { notIn: ['FINISHED', 'COMPLETED'] },
          },
        });

        // Nếu tất cả các trận của giải đấu đã hoàn thành
        if (unfinishedCount === 0) {
          const awarded = await this.awardLeagueTrophies(cs, season.season_number);
          if (awarded) totalAwardedComps++;
        }
      }

      // B. Nếu là Giải Cúp Knockout -> Kiểm tra trận Chung Kết
      else {
        const finalMatch = await this.findFinishedFinalMatch(cs.id, compType === 'DOMESTIC_SUPER_CUP');
        if (finalMatch && finalMatch.home_club_id && finalMatch.away_club_id) {
          const res = await this.awardCupFinalTrophyImmediate(finalMatch.id);
          if (res.awarded) {
            totalAwardedComps++;
          }
        }
      }
    }

    return { awardedCount: totalAwardedComps };
  }

  /**
   * 3. LƯỚI BẢO VỆ CUỐI MÙA GIẢI (SAFETY NET)
   * Được gọi trong processSeasonTransition (Day 36).
   * Rà soát các giải đấu còn sót chưa có is_trophies_awarded = 1 để trao trọn vẹn.
   */
  async awardSeasonTrophies(seasonId: bigint, fallbackSeasonNumber?: number) {
    this.logger.log(`🏆 [SEASON TROPHIES] Quét bảo vệ cuối mùa cho Mùa giải ID: ${seasonId}...`);

    const season = await this.prisma.seasons.findUnique({
      where: { id: seasonId },
    });
    const seasonNumber = season?.season_number || fallbackSeasonNumber || 1;

    // Chỉ quét các giải đấu CHƯA được trao cúp trong mùa
    const compSeasons = await this.prisma.competition_seasons.findMany({
      where: {
        season_id: seasonId,
        is_trophies_awarded: false,
      },
      include: {
        competitions: true,
        competition_stages: {
          include: {
            stage_groups: {
              orderBy: { order_no: 'asc' },
              include: {
                stage_standings: {
                  include: { clubs: true },
                  orderBy: [
                    { points: 'desc' },
                    { goal_difference: 'desc' },
                    { goals_for: 'desc' },
                  ],
                },
              },
            },
            stage_standings: {
              include: { clubs: true },
              orderBy: [
                { points: 'desc' },
                { goal_difference: 'desc' },
                { goals_for: 'desc' },
              ],
            },
          },
        },
      },
    });

    let newlyAwardedCount = 0;

    for (const cs of compSeasons) {
      const comp = (cs as any).competitions;
      if (!comp || !isClubTrophyParticipant(comp.participant_type)) continue;

      if (isLeagueStandingsTrophyCompetition(comp)) {
        const awarded = await this.awardLeagueTrophies(cs, seasonNumber);
        if (awarded) newlyAwardedCount++;
      } else {
        const finalMatch = await this.findFinishedFinalMatch(cs.id, comp.competition_type === 'DOMESTIC_SUPER_CUP');
        if (finalMatch) {
          const res = await this.awardCupFinalTrophyImmediate(finalMatch.id);
          if (res.awarded) newlyAwardedCount++;
        }
      }
    }

    this.logger.log(
      `🎉 [SEASON TROPHIES HOÀN TẤT] Mùa ${seasonNumber}: Đã xử lý ${newlyAwardedCount} giải đấu trao cúp thành công.`,
    );

    return {
      success: true,
      seasonId: seasonId.toString(),
      seasonNumber,
      totalCompetitionsProcessed: compSeasons.length,
      newlyAwardedCount,
    };
  }

  /**
   * Helper trao cúp cho giải VĐQG dựa trên Standings (hỗ trợ cả giải đơn bảng và nhiều bảng Tier 2/3/4)
   */
  private async awardLeagueTrophies(cs: any, seasonNumber: number): Promise<boolean> {
    const comp = (cs as any).competitions;
    const baseName = cs.name || comp.name;
    const now = new Date();
    let awardedAny = false;

    for (const stage of cs.competition_stages || []) {
      const stageSuffix = cs.competition_stages.length > 1 ? ` (${stage.name})` : '';
      const groupTables: Array<{ groupId: bigint | null; labelSuffix: string; standings: any[] }> =
        stage.stage_groups && stage.stage_groups.length > 0
          ? stage.stage_groups.map((g: any) => ({
              groupId: g.id ?? null,
              labelSuffix: `${stageSuffix} - ${g.name}`,
              standings: g.stage_standings || [],
            }))
          : [
              {
                groupId: null,
                labelSuffix: stageSuffix,
                standings: stage.stage_standings || [],
              },
            ];

      for (const table of groupTables) {
        const standings = table.standings;
        if (!standings || standings.length === 0) continue;

        // Quán quân (Hạng 1)
        if (standings[0]?.club_id) {
          const saved = await this.saveTrophySafely({
            clubId: standings[0].club_id,
            competitionId: comp.id,
            competitionSeasonId: cs.id,
            groupId: table.groupId,
            seasonId: cs.season_id,
            seasonNumber: seasonNumber,
            titleType: 'CHAMPION',
            trophyName: `Vô Địch ${baseName}${table.labelSuffix}`,
            trophyUrl: comp.trophy_url,
            rankPosition: 1,
            achievedAt: now,
          });
          if (saved) awardedAny = true;
        }

        // Á quân (Hạng 2)
        if (standings[1]?.club_id) {
          const saved = await this.saveTrophySafely({
            clubId: standings[1].club_id,
            competitionId: comp.id,
            competitionSeasonId: cs.id,
            groupId: table.groupId,
            seasonId: cs.season_id,
            seasonNumber: seasonNumber,
            titleType: 'RUNNER_UP',
            trophyName: `Á Quân ${baseName}${table.labelSuffix}`,
            trophyUrl: comp.trophy_url,
            rankPosition: 2,
            achievedAt: now,
          });
          if (saved) awardedAny = true;
        }

        // Hạng ba (Hạng 3)
        if (standings[2]?.club_id) {
          const saved = await this.saveTrophySafely({
            clubId: standings[2].club_id,
            competitionId: comp.id,
            competitionSeasonId: cs.id,
            groupId: table.groupId,
            seasonId: cs.season_id,
            seasonNumber: seasonNumber,
            titleType: 'THIRD_PLACE',
            trophyName: `Hạng Ba ${baseName}${table.labelSuffix}`,
            trophyUrl: comp.trophy_url,
            rankPosition: 3,
            achievedAt: now,
          });
          if (saved) awardedAny = true;
        }
      }
    }

    if (!awardedAny) {
      return false;
    }

    // Chỉ đánh dấu đã trao cúp khi thực sự đã lưu ít nhất 1 danh hiệu
    await this.prisma.$executeRaw`
      UPDATE competition_seasons 
      SET is_trophies_awarded = 1 
      WHERE id = ${cs.id}
    `;

    return true;
  }

  /**
   * Helper tìm trận Chung kết đã kết thúc của giải đấu (không bao giờ fallback sang trận vòng ngoài)
   */
  private async findFinishedFinalMatch(competitionSeasonId: bigint, isSuperCup = false) {
    const finishedMatches = await this.prisma.matches.findMany({
      where: {
        competition_season_id: competitionSeasonId,
        status: { in: ['FINISHED', 'COMPLETED'] },
        home_score: { not: null },
        away_score: { not: null },
      },
      include: {
        competition_stages: true,
        stage_rounds: true,
      },
      orderBy: [
        { season_day: 'desc' },
        { kickoff_time: 'desc' },
      ],
    });

    if (finishedMatches.length === 0) return null;
    if (isSuperCup) return finishedMatches[0];

    const finalMatch = finishedMatches.find((m) =>
      isStrictFinalRoundOrStage(m.stage_rounds?.name, m.competition_stages?.name),
    );

    return finalMatch ?? null;
  }

  /**
   * Helper lưu cúp an toàn (Chống trùng lặp theo competition_id + season_id + club_id + title_type)
   */
  private async saveTrophySafely(data: {
    clubId: bigint;
    competitionId: bigint;
    competitionSeasonId?: bigint | null;
    groupId?: bigint | null;
    seasonId: bigint;
    seasonNumber: number;
    titleType: 'CHAMPION' | 'RUNNER_UP' | 'THIRD_PLACE';
    trophyName: string;
    trophyUrl?: string | null;
    rankPosition: number;
    achievedAt: Date;
  }): Promise<boolean> {
    try {
      const existing = await this.prisma.club_trophies.findFirst({
        where: {
          competition_id: data.competitionId,
          season_id: data.seasonId,
          club_id: data.clubId,
          title_type: data.titleType,
        },
      });

      if (!existing) {
        await this.prisma.club_trophies.create({
          data: {
            club_id: data.clubId,
            competition_id: data.competitionId,
            competition_season_id: data.competitionSeasonId ?? null,
            group_id: data.groupId ?? null,
            season_id: data.seasonId,
            season_number: data.seasonNumber,
            title_type: data.titleType,
            trophy_name: data.trophyName,
            trophy_url: data.trophyUrl || null,
            rank_position: data.rankPosition,
            achieved_at: data.achievedAt,
          },
        });
      }
      return true;
    } catch (err: any) {
      // Bỏ qua lỗi duplicate key nếu có race condition
      if (err.code === 'P2002') {
        return true;
      }
      this.logger.warn(`Lỗi khi tạo club_trophies cho CLB ${data.clubId}:`, err.message);
      return false;
    }
  }

  /**
   * Helper xác định CLB thắng trận Knockout
   */
  private determineMatchWinnerId(match: any): bigint | null {
    return singleMatchWinner(match);
  }
}
