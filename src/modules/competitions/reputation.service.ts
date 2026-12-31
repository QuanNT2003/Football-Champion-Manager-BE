import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@/prisma/prisma.service';
import { isFinishedMatch } from '../matches/match-result.rules';
import { isStrictFinalRoundOrStage } from './season-trophies.service';
import {
  applyReputationDelta,
  classifyKnockoutRoundStage,
  computeCupEndOfSeasonDelta,
  computeInactivePlayerSeasonDecay,
  computeLeagueEndOfSeasonClubDelta,
  computePostMatchHeadCoachReputationDelta,
  computePostMatchPlayerReputationDelta,
  computeStaffSackedReputationDelta,
  CupAchievementStage,
  getCompetitionReputationWeight,
  isYouthSquadType,
  scalePlayerEndOfSeasonDelta,
  scaleStaffEndOfSeasonDelta,
} from './reputation.rules';

const STAGE_PRIORITY: Record<CupAchievementStage, number> = {
  CHAMPION: 4,
  RUNNER_UP: 3,
  SEMI_FINAL: 2,
  QUARTER_FINAL: 1,
};

@Injectable()
export class ReputationService {
  private readonly logger = new Logger(ReputationService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Updates player & head coach reputation immediately after an official match finishes.
   * - Players: >= 8.5 rating (and MOTM) earn reputation; <= 5.5 rating or red cards lose a small amount.
   * - Head coaches: winning knockout/final matches or pulling off major upsets earns reputation;
   *   heavy defeats to equal/weaker sides lose a small amount.
   */
  async applyPostMatchReputation(
    matchId: bigint,
    motmPlayerId?: string | bigint | null,
  ): Promise<{ playersUpdated: number; staffUpdated: number }> {
    const match = await this.prisma.matches.findUnique({
      where: { id: matchId },
      include: {
        competition_seasons: { include: { competitions: true } },
        competition_stages: true,
        stage_rounds: true,
        clubs_matches_home_club_idToclubs: { select: { id: true, reputation: true } },
        clubs_matches_away_club_idToclubs: { select: { id: true, reputation: true } },
        match_lineups: {
          include: {
            match_players: {
              select: {
                player_id: true,
                minutes: true,
                rating: true,
                red_cards: true,
                players: { select: { id: true, reputation: true } },
              },
            },
          },
        },
      },
    });

    if (!match || !isFinishedMatch(match)) {
      return { playersUpdated: 0, staffUpdated: 0 };
    }

    if (String((match as any).match_type ?? '').toUpperCase() === 'FRIENDLY') {
      return { playersUpdated: 0, staffUpdated: 0 };
    }

    const comp = match.competition_seasons?.competitions;
    if (!comp) return { playersUpdated: 0, staffUpdated: 0 };

    const competitionWeight = getCompetitionReputationWeight({
      competitionType: comp.competition_type,
      tier: comp.tier,
      participantType: comp.participant_type,
    });
    if (competitionWeight <= 0) {
      return { playersUpdated: 0, staffUpdated: 0 };
    }

    const motmIdStr = motmPlayerId != null ? String(motmPlayerId) : null;
    const playerUpdates: Array<{ id: bigint; nextRep: number }> = [];

    for (const lineup of match.match_lineups ?? []) {
      for (const mp of lineup.match_players ?? []) {
        if (!mp.players) continue;
        const rating = Number(mp.rating ?? 0);
        const rawDelta = computePostMatchPlayerReputationDelta({
          rating,
          isMotm: motmIdStr !== null && String(mp.player_id) === motmIdStr,
          redCards: Number(mp.red_cards ?? 0),
          minutes: Number(mp.minutes ?? 0),
          competitionWeight,
        });
        if (rawDelta === 0) continue;

        const currentRep = Number(mp.players.reputation ?? 1000);
        const nextRep = applyReputationDelta(currentRep, rawDelta);
        if (nextRep !== currentRep) {
          playerUpdates.push({ id: mp.player_id, nextRep });
        }
      }
    }

    // Head coach post-match reputation (upsets, knockout wins, heavy defeats)
    const staffUpdates: Array<{ id: bigint; nextRep: number }> = [];
    const homeClub = match.clubs_matches_home_club_idToclubs;
    const awayClub = match.clubs_matches_away_club_idToclubs;
    if (homeClub && awayClub) {
      const isYouth =
        String(comp.participant_type ?? '').toUpperCase() === 'YOUTH_CLUB' ||
        String(comp.competition_type ?? '').toUpperCase().includes('YOUTH');
      const coachRole = isYouth ? 'HEAD_COACH_YOUTH' : 'HEAD_COACH';

      const isSuperCup = comp.competition_type === 'DOMESTIC_SUPER_CUP';
      const isFinal =
        isSuperCup ||
        isStrictFinalRoundOrStage(match.stage_rounds?.name, match.competition_stages?.name);
      const isKnockout =
        isFinal ||
        String(match.competition_stages?.stage_type ?? '').toUpperCase() === 'KNOCKOUT';

      const homeScore = Number(match.home_score ?? 0);
      const awayScore = Number(match.away_score ?? 0);
      const homePen = match.home_penalty_score;
      const awayPen = match.away_penalty_score;

      let homeWon = homeScore > awayScore;
      let awayWon = awayScore > homeScore;
      if (!homeWon && !awayWon && homePen != null && awayPen != null) {
        homeWon = homePen > awayPen;
        awayWon = awayPen > homePen;
      }
      const isDraw = !homeWon && !awayWon;

      const homeDelta = computePostMatchHeadCoachReputationDelta({
        isWinner: homeWon,
        isDraw,
        isKnockout,
        isFinal,
        ownClubReputation: Number(homeClub.reputation ?? 1000),
        opponentClubReputation: Number(awayClub.reputation ?? 1000),
        goalDiff: homeScore - awayScore,
        competitionWeight,
      });

      const awayDelta = computePostMatchHeadCoachReputationDelta({
        isWinner: awayWon,
        isDraw,
        isKnockout,
        isFinal,
        ownClubReputation: Number(awayClub.reputation ?? 1000),
        opponentClubReputation: Number(homeClub.reputation ?? 1000),
        goalDiff: awayScore - homeScore,
        competitionWeight,
      });

      const clubsNeedingCoachUpdate: Array<{ clubId: bigint; delta: number }> = [];
      if (homeDelta !== 0) clubsNeedingCoachUpdate.push({ clubId: homeClub.id, delta: homeDelta });
      if (awayDelta !== 0) clubsNeedingCoachUpdate.push({ clubId: awayClub.id, delta: awayDelta });

      if (clubsNeedingCoachUpdate.length > 0) {
        const coachContracts = await this.prisma.staff_contracts.findMany({
          where: {
            club_id: { in: clubsNeedingCoachUpdate.map((c) => c.clubId) },
            role: coachRole as any,
            status: 'ACTIVE',
          },
          select: {
            club_id: true,
            staff_id: true,
            staff: { select: { reputation: true } },
          },
        });

        const deltaByClub = new Map(clubsNeedingCoachUpdate.map((c) => [c.clubId.toString(), c.delta]));
        for (const cc of coachContracts) {
          const delta = deltaByClub.get(cc.club_id.toString()) ?? 0;
          if (delta === 0) continue;
          const currentRep = Number(cc.staff?.reputation ?? 1000);
          const nextRep = applyReputationDelta(currentRep, delta);
          if (nextRep !== currentRep) {
            staffUpdates.push({ id: cc.staff_id, nextRep });
          }
        }
      }
    }

    if (playerUpdates.length > 0 || staffUpdates.length > 0) {
      await this.prisma.$transaction([
        ...playerUpdates.map((u) =>
          this.prisma.players.update({
            where: { id: u.id },
            data: { reputation: u.nextRep },
          }),
        ),
        ...staffUpdates.map((u) =>
          this.prisma.staff.update({
            where: { id: u.id },
            data: { reputation: u.nextRep },
          }),
        ),
      ]);
    }

    return { playersUpdated: playerUpdates.length, staffUpdated: staffUpdates.length };
  }

  /**
   * Applies a small reputation penalty when staff members are sacked/terminated.
   */
  async applyStaffSackedPenalty(
    items: Array<{ staffId: bigint; role?: string | null }>,
  ): Promise<number> {
    if (!items || items.length === 0) return 0;

    const uniqueByStaff = new Map<string, { staffId: bigint; role?: string | null }>();
    for (const item of items) {
      uniqueByStaff.set(item.staffId.toString(), item);
    }

    const staffIds = Array.from(uniqueByStaff.values()).map((i) => i.staffId);
    const staffRows = await this.prisma.staff.findMany({
      where: { id: { in: staffIds } },
      select: { id: true, reputation: true },
    });

    const updates: Array<{ id: bigint; nextRep: number }> = [];
    for (const row of staffRows) {
      const meta = uniqueByStaff.get(row.id.toString());
      const rawDelta = computeStaffSackedReputationDelta(meta?.role);
      const currentRep = Number(row.reputation ?? 1000);
      const nextRep = applyReputationDelta(currentRep, rawDelta);
      if (nextRep !== currentRep) {
        updates.push({ id: row.id, nextRep });
      }
    }

    if (updates.length > 0) {
      await this.prisma.$transaction(
        updates.map((u) =>
          this.prisma.staff.update({
            where: { id: u.id },
            data: { reputation: u.nextRep },
          }),
        ),
      );
    }

    return updates.length;
  }

  /**
   * End-of-season reputation update for Clubs, Players, and Staff in a world:
   * 1. League standings (Champion, Runner-up, Top 4, Relegation)
   * 2. Cup achievements (Champion, Runner-up from club_trophies; Semi-Final & Quarter-Final from knockout matches)
   * 3. Players credited according to appearances for each club in the season; inactive senior players decay slightly
   * 4. Staff credited according to role weight (Head Coach 100%, Assistant/Director 60%, others 40%)
   */
  async applyEndOfSeasonReputation(
    worldId: bigint,
    seasonId: bigint,
    seasonNumber: number,
    options?: { playersAlreadyAged?: boolean },
  ): Promise<{ clubsUpdated: number; playersUpdated: number; staffUpdated: number }> {
    const clubDeltaByClub = new Map<string, number>();
    const seniorDeltaByClub = new Map<string, number>();
    const youthDeltaByClub = new Map<string, number>();

    const addClubDelta = (clubId: bigint, delta: number) => {
      if (delta === 0) return;
      const key = clubId.toString();
      clubDeltaByClub.set(key, (clubDeltaByClub.get(key) ?? 0) + delta);
    };

    const addSeniorDelta = (clubId: bigint, delta: number) => {
      if (delta === 0) return;
      const key = clubId.toString();
      seniorDeltaByClub.set(key, (seniorDeltaByClub.get(key) ?? 0) + delta);
      addClubDelta(clubId, delta);
    };

    const addYouthDelta = (clubId: bigint, delta: number) => {
      if (delta === 0) return;
      const key = clubId.toString();
      youthDeltaByClub.set(key, (youthDeltaByClub.get(key) ?? 0) + delta);
    };

    // 1. Domestic League standings (Champion, Runner-up, Top 4, Relegation)
    const compSeasons = await this.prisma.competition_seasons.findMany({
      where: { season_id: seasonId },
      include: {
        competitions: true,
        competition_stages: {
          include: {
            stage_groups: {
              include: {
                stage_standings: {
                  where: { club_id: { not: null } },
                  select: { club_id: true, position: true, played: true },
                },
              },
            },
          },
        },
      },
    });

    const compSeasonById = new Map(compSeasons.map((cs) => [cs.id.toString(), cs]));

    for (const cs of compSeasons) {
      const comp = cs.competitions;
      if (!comp || comp.competition_type !== 'DOMESTIC_LEAGUE') continue;
      if (String(comp.participant_type ?? '').toUpperCase() === 'NATIONAL_TEAM') continue;

      for (const stage of cs.competition_stages ?? []) {
        for (const group of stage.stage_groups ?? []) {
          const rows = (group.stage_standings ?? []).filter((r) => r.club_id != null && r.played > 0);
          const totalTeams = rows.length;
          if (totalTeams < 4) continue;

          for (const row of rows) {
            const delta = computeLeagueEndOfSeasonClubDelta({
              tier: Number(comp.tier ?? 1),
              position: Number(row.position ?? 0),
              totalTeams,
            });
            if (delta !== 0 && row.club_id) {
              addSeniorDelta(row.club_id, delta);
            }
          }
        }
      }
    }

    // 2. Cup achievements (track highest stage per club + competition_season to prevent double counting)
    // key: `${compSeasonId}:${clubId}` -> highest stage reached
    const bestCupStageByEntry = new Map<
      string,
      {
        clubId: bigint;
        compType: string;
        tier: number;
        participantType: string;
        stage: CupAchievementStage;
      }
    >();

    const recordCupStage = (
      compSeasonId: bigint,
      clubId: bigint,
      compType: string,
      tier: number,
      participantType: string,
      stage: CupAchievementStage,
    ) => {
      const key = `${compSeasonId}:${clubId}`;
      const existing = bestCupStageByEntry.get(key);
      if (!existing || STAGE_PRIORITY[stage] > STAGE_PRIORITY[existing.stage]) {
        bestCupStageByEntry.set(key, { clubId, compType, tier, participantType, stage });
      }
    };

    // 2a. Champion & Runner-up from club_trophies (non-league competitions)
    const trophies = await this.prisma.club_trophies.findMany({
      where: {
        season_id: seasonId,
        clubs: { world_id: worldId },
      },
      include: { competitions: true },
    });

    for (const t of trophies) {
      const comp = t.competitions;
      if (!comp || comp.competition_type === 'DOMESTIC_LEAGUE') continue;
      const stage: CupAchievementStage | null =
        t.title_type === 'CHAMPION'
          ? 'CHAMPION'
          : t.title_type === 'RUNNER_UP'
            ? 'RUNNER_UP'
            : null;
      if (!stage) continue;

      recordCupStage(
        t.competition_id,
        t.club_id,
        comp.competition_type,
        Number(comp.tier ?? 0),
        String(comp.participant_type ?? 'CLUB'),
        stage,
      );
    }

    // 2b. Semi-Final & Quarter-Final participants from finished knockout cup matches
    const cupCompSeasonIds = compSeasons
      .filter(
        (cs) =>
          cs.competitions &&
          cs.competitions.competition_type !== 'DOMESTIC_LEAGUE' &&
          String(cs.competitions.competition_type) !== 'FRIENDLY' &&
          String(cs.competitions.participant_type ?? '').toUpperCase() !== 'NATIONAL_TEAM',
      )
      .map((cs) => cs.id);

    if (cupCompSeasonIds.length > 0) {
      const cupMatches = await this.prisma.matches.findMany({
        where: {
          competition_season_id: { in: cupCompSeasonIds },
          status: { in: ['FINISHED', 'COMPLETED'] },
        },
        select: {
          competition_season_id: true,
          home_club_id: true,
          away_club_id: true,
          stage_rounds: { select: { name: true } },
          competition_stages: { select: { name: true } },
        },
      });

      for (const m of cupMatches) {
        if (!m.competition_season_id) continue;
        const stage = classifyKnockoutRoundStage(m.stage_rounds?.name, m.competition_stages?.name);
        if (!stage) continue;

        const cs = compSeasonById.get(m.competition_season_id.toString());
        const comp = cs?.competitions;
        if (!comp) continue;

        if (m.home_club_id) {
          recordCupStage(
            comp.id,
            m.home_club_id,
            comp.competition_type,
            Number(comp.tier ?? 0),
            String(comp.participant_type ?? 'CLUB'),
            stage,
          );
        }
        if (m.away_club_id) {
          recordCupStage(
            comp.id,
            m.away_club_id,
            comp.competition_type,
            Number(comp.tier ?? 0),
            String(comp.participant_type ?? 'CLUB'),
            stage,
          );
        }
      }
    }

    for (const entry of bestCupStageByEntry.values()) {
      const delta = computeCupEndOfSeasonDelta({
        competitionType: entry.compType,
        tier: entry.tier,
        participantType: entry.participantType,
        stage: entry.stage,
      });
      if (delta === 0) continue;

      const isYouth =
        entry.participantType.toUpperCase() === 'YOUTH_CLUB' ||
        entry.compType.toUpperCase().includes('YOUTH');

      if (isYouth) {
        addYouthDelta(entry.clubId, delta);
        // Club itself gets a modest 30% reputation boost from youth cup success (never leaks to senior squad/staff)
        addClubDelta(entry.clubId, Math.round(delta * 0.3));
      } else {
        addSeniorDelta(entry.clubId, delta);
      }
    }

    // 3. Apply Club reputation updates
    const affectedClubIds = Array.from(clubDeltaByClub.keys()).map((k) => BigInt(k));
    const clubUpdates: Array<{ id: bigint; nextRep: number }> = [];
    if (affectedClubIds.length > 0) {
      const clubs = await this.prisma.clubs.findMany({
        where: { id: { in: affectedClubIds }, world_id: worldId },
        select: { id: true, reputation: true },
      });
      for (const c of clubs) {
        const delta = clubDeltaByClub.get(c.id.toString()) ?? 0;
        const currentRep = Number(c.reputation ?? 1000);
        const nextRep = applyReputationDelta(currentRep, delta);
        if (nextRep !== currentRep) {
          clubUpdates.push({ id: c.id, nextRep });
        }
      }
    }

    // 4. Compute Player appearances in this season (from match_players + match_lineups)
    const appearanceRows = await this.prisma.$queryRaw<
      Array<{
        player_id: bigint;
        club_id: bigint;
        is_youth_match: number;
        apps: bigint;
      }>
    >`
      SELECT
        mp.player_id AS player_id,
        ml.club_id AS club_id,
        CASE
          WHEN c.participant_type = 'YOUTH_CLUB' OR c.competition_type LIKE '%YOUTH%' THEN 1
          ELSE 0
        END AS is_youth_match,
        COUNT(*) AS apps
      FROM match_players mp
      INNER JOIN match_lineups ml ON ml.id = mp.lineup_id
      INNER JOIN matches m ON m.id = mp.match_id
      INNER JOIN competition_seasons cs ON cs.id = m.competition_season_id
      INNER JOIN competitions c ON c.id = cs.competition_id
      WHERE m.season_id = ${seasonId}
        AND m.status IN ('FINISHED', 'COMPLETED')
        AND (m.match_type IS NULL OR m.match_type <> 'FRIENDLY')
        AND mp.minutes > 0
        AND ml.club_id IS NOT NULL
      GROUP BY mp.player_id, ml.club_id, is_youth_match
    `;

    const playerRawDeltaMap = new Map<string, number>();
    const totalAppsByPlayer = new Map<string, number>();

    for (const row of appearanceRows) {
      const pKey = row.player_id.toString();
      const cKey = row.club_id.toString();
      const apps = Number(row.apps ?? 0);
      totalAppsByPlayer.set(pKey, (totalAppsByPlayer.get(pKey) ?? 0) + apps);

      const clubDelta =
        Number(row.is_youth_match) === 1
          ? (youthDeltaByClub.get(cKey) ?? 0)
          : (seniorDeltaByClub.get(cKey) ?? 0);

      if (clubDelta !== 0) {
        const scaled = scalePlayerEndOfSeasonDelta(clubDelta, apps);
        if (scaled !== 0) {
          playerRawDeltaMap.set(pKey, (playerRawDeltaMap.get(pKey) ?? 0) + scaled);
        }
      }
    }

    // 4b. Load active non-retired players in this world to apply achievement deltas + inactive decay
    const worldPlayers = await this.prisma.players.findMany({
      where: { world_id: worldId, is_retired: false, current_club_id: { not: null } },
      select: { id: true, age: true, reputation: true, squad_type: true },
    });

    const playerUpdates: Array<{ id: bigint; nextRep: number }> = [];
    const seenPlayerIds = new Set<string>();

    for (const p of worldPlayers) {
      const pKey = p.id.toString();
      seenPlayerIds.add(pKey);
      const apps = totalAppsByPlayer.get(pKey) ?? 0;
      const isYouthSquad = isYouthSquadType(p.squad_type);
      const seasonAge = options?.playersAlreadyAged
        ? Math.max(15, Number(p.age ?? 20) - 1)
        : Number(p.age ?? 20);

      let rawDelta = playerRawDeltaMap.get(pKey) ?? 0;
      rawDelta += computeInactivePlayerSeasonDecay({
        appearances: apps,
        age: seasonAge,
        isYouthSquad,
      });

      if (rawDelta === 0) continue;
      const currentRep = Number(p.reputation ?? 1000);
      const nextRep = applyReputationDelta(currentRep, rawDelta);
      if (nextRep !== currentRep) {
        playerUpdates.push({ id: p.id, nextRep });
      }
    }

    // Also credit players who played in the season but recently became free agents at contract expiry
    const extraPlayerIds = Array.from(playerRawDeltaMap.keys())
      .filter((k) => !seenPlayerIds.has(k))
      .map((k) => BigInt(k));
    if (extraPlayerIds.length > 0) {
      const extraPlayers = await this.prisma.players.findMany({
        where: { id: { in: extraPlayerIds }, world_id: worldId, is_retired: false },
        select: { id: true, reputation: true },
      });
      for (const p of extraPlayers) {
        const rawDelta = playerRawDeltaMap.get(p.id.toString()) ?? 0;
        if (rawDelta === 0) continue;
        const currentRep = Number(p.reputation ?? 1000);
        const nextRep = applyReputationDelta(currentRep, rawDelta);
        if (nextRep !== currentRep) {
          playerUpdates.push({ id: p.id, nextRep });
        }
      }
    }

    // 5. Staff end-of-season reputation (active contracts or contracts that just naturally expired this season)
    const allDeltaClubIds = Array.from(
      new Set([...seniorDeltaByClub.keys(), ...youthDeltaByClub.keys()]),
    ).map((k) => BigInt(k));

    const staffUpdates: Array<{ id: bigint; nextRep: number }> = [];
    if (allDeltaClubIds.length > 0) {
      const contracts = await this.prisma.staff_contracts.findMany({
        where: {
          club_id: { in: allDeltaClubIds },
          OR: [
            { status: 'ACTIVE' },
            { status: 'EXPIRED', end_season_id: BigInt(seasonNumber) },
          ],
        },
        select: {
          club_id: true,
          staff_id: true,
          role: true,
          squad_type: true,
          staff: { select: { id: true, reputation: true, is_retired: true } },
        },
      });

      // Deduplicate by (club_id, staff_id, isYouthStaff) keeping the highest absolute scaled delta so duplicate legacy contracts never double-credit
      const bestPerClubStaff = new Map<string, { id: bigint; currentRep: number; delta: number }>();
      for (const sc of contracts) {
        if (!sc.staff || sc.staff.is_retired) continue;
        const cKey = sc.club_id.toString();
        const isYouthStaff =
          isYouthSquadType(sc.squad_type) ||
          String(sc.role ?? '').toUpperCase().includes('YOUTH');

        const clubDelta = isYouthStaff
          ? (youthDeltaByClub.get(cKey) ?? 0)
          : (seniorDeltaByClub.get(cKey) ?? 0);

        if (clubDelta === 0) continue;
        const scaled = scaleStaffEndOfSeasonDelta(clubDelta, String(sc.role ?? ''));
        if (scaled === 0) continue;

        const dedupeKey = `${cKey}:${sc.staff_id}:${isYouthStaff ? 'Y' : 'S'}`;
        const existing = bestPerClubStaff.get(dedupeKey);
        if (!existing || Math.abs(scaled) > Math.abs(existing.delta)) {
          bestPerClubStaff.set(dedupeKey, {
            id: sc.staff_id,
            currentRep: Number(sc.staff.reputation ?? 1000),
            delta: scaled,
          });
        }
      }

      const staffDeltaMap = new Map<string, { id: bigint; currentRep: number; delta: number }>();
      for (const entry of bestPerClubStaff.values()) {
        const sKey = entry.id.toString();
        const prev = staffDeltaMap.get(sKey);
        if (prev) {
          prev.delta += entry.delta;
        } else {
          staffDeltaMap.set(sKey, { ...entry });
        }
      }

      for (const item of staffDeltaMap.values()) {
        const nextRep = applyReputationDelta(item.currentRep, item.delta);
        if (nextRep !== item.currentRep) {
          staffUpdates.push({ id: item.id, nextRep });
        }
      }
    }

    // 6. Persist updates using bulk CASE WHEN batches
    await this.bulkUpdateReputation('clubs', clubUpdates);
    await this.bulkUpdateReputation('players', playerUpdates);
    await this.bulkUpdateReputation('staff', staffUpdates);

    this.logger.log(
      `⭐ [Reputation] End-of-season S${seasonNumber} (world ${worldId}): ` +
        `updated ${clubUpdates.length} clubs, ${playerUpdates.length} players, ${staffUpdates.length} staff.`,
    );

    return {
      clubsUpdated: clubUpdates.length,
      playersUpdated: playerUpdates.length,
      staffUpdated: staffUpdates.length,
    };
  }

  private async bulkUpdateReputation(
    table: 'clubs' | 'players' | 'staff',
    updates: Array<{ id: bigint; nextRep: number }>,
  ): Promise<void> {
    if (updates.length === 0) return;
    const CHUNK = 200;
    const tableSql = Prisma.raw(table);

    for (let i = 0; i < updates.length; i += CHUNK) {
      const slice = updates.slice(i, i + CHUNK);
      const whenClauses = slice.map((u) => Prisma.sql`WHEN ${u.id} THEN ${u.nextRep}`);
      const ids = slice.map((u) => u.id);
      await this.prisma.$executeRaw(
        Prisma.sql`UPDATE ${tableSql} SET reputation = CASE id ${Prisma.join(whenClauses, ' ')} END WHERE id IN (${Prisma.join(ids)})`,
      );
    }
  }
}
