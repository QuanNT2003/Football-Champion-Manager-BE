export type StandingsQualificationActionType =
  | 'CHAMPION'
  | 'QUALIFY_CONTINENTAL_C1'
  | 'QUALIFY_CONTINENTAL_C2'
  | 'QUALIFY_CONTINENTAL_C3'
  | 'QUALIFY_KNOCKOUT'
  | 'PROMOTION'
  | 'PROMOTION_PLAYOFF'
  | 'RELEGATION_PLAYOFF'
  | 'RELEGATION'
  | 'QUALIFY_SUPER_CUP';

export interface StandingsZoneRule {
  actionType: StandingsQualificationActionType;
  minPosition: number;
  maxPosition: number;
  targetCompetitionId?: string | null;
  targetTier?: number | null;
  description?: string | null;
}

export interface ContinentalSlotsInfo {
  c1: number;
  c2: number;
  c3: number;
  isQualifyingC3?: boolean;
  rank: number;
  confedCode: string;
}

export interface DbQualificationRuleLike {
  action_type: string;
  min_position: number;
  max_position: number;
  target_competition_id?: bigint | null;
  description?: string | null;
}

export interface BuildStandingsQualificationInput {
  competitionType?: string | null;
  formatType: 'LEAGUE' | 'KNOCKOUT' | 'GROUP_KNOCKOUT';
  tier?: number | null;
  teamCount: number;
  continentalSlots?: ContinentalSlotsInfo | null;
  dbRules?: DbQualificationRuleLike[];
}

const VALID_ACTIONS = new Set<StandingsQualificationActionType>([
  'CHAMPION',
  'QUALIFY_CONTINENTAL_C1',
  'QUALIFY_CONTINENTAL_C2',
  'QUALIFY_CONTINENTAL_C3',
  'QUALIFY_KNOCKOUT',
  'PROMOTION',
  'PROMOTION_PLAYOFF',
  'RELEGATION_PLAYOFF',
  'RELEGATION',
  'QUALIFY_SUPER_CUP',
]);

function normalizeDbRules(
  dbRules: DbQualificationRuleLike[] | undefined,
  maxAllowedPosition: number,
): StandingsZoneRule[] {
  if (!Array.isArray(dbRules) || dbRules.length === 0) return [];
  const cap = Math.max(1, maxAllowedPosition);
  const out: StandingsZoneRule[] = [];
  for (const r of dbRules) {
    const action = String(r.action_type || '').toUpperCase() as StandingsQualificationActionType;
    if (!VALID_ACTIONS.has(action)) continue;
    const minPos = Math.trunc(Number(r.min_position));
    const maxPos = Math.trunc(Number(r.max_position));
    if (!Number.isFinite(minPos) || !Number.isFinite(maxPos) || minPos < 1 || maxPos < minPos) continue;
    if (minPos > cap) continue;
    out.push({
      actionType: action,
      minPosition: minPos,
      maxPosition: Math.min(maxPos, cap),
      targetCompetitionId: r.target_competition_id != null ? r.target_competition_id.toString() : null,
      description: r.description ?? null,
    });
  }
  return out;
}

/**
 * Resolves the authoritative standings qualification/promotion/relegation zones for a competition table.
 * Matches the live Season Transition rules (`processPromotionsAndRelegations` & `getContinentalSlotsByCountry`)
 * while honoring valid DB qualification rules for custom/larger-table leagues.
 */
export function buildStandingsQualificationRules(
  input: BuildStandingsQualificationInput,
): StandingsZoneRule[] {
  const teamCount = Math.max(0, Math.trunc(Number(input.teamCount) || 0));
  const effectiveTeamCount = teamCount > 0 ? teamCount : 16;

  if (input.formatType === 'GROUP_KNOCKOUT') {
    return [
      {
        actionType: 'QUALIFY_KNOCKOUT',
        minPosition: 1,
        maxPosition: Math.min(2, effectiveTeamCount),
        description: 'Top 2 giành vé vào Vòng Knockout',
      },
    ];
  }

  const tier = input.tier != null ? Math.trunc(Number(input.tier)) : null;
  const isDomesticLeague =
    input.competitionType === 'DOMESTIC_LEAGUE' ||
    (input.formatType === 'LEAGUE' && tier != null && tier >= 1 && tier <= 4);

  const validDbRules = normalizeDbRules(input.dbRules, effectiveTeamCount);

  if (!isDomesticLeague || tier == null) {
    return validDbRules;
  }

  const rules: StandingsZoneRule[] = [];

  if (tier === 1) {
    // 1. Champion (Position 1)
    rules.push({
      actionType: 'CHAMPION',
      minPosition: 1,
      maxPosition: 1,
      description: 'Vô địch Quốc gia',
    });

    // 2. Dynamic continental slots from LEAGUE_COEFFICIENT (exact match with Season Transition)
    if (input.continentalSlots) {
      const { c1, c2, c3, rank, confedCode } = input.continentalSlots;
      let ptr = 1;
      if (c1 > 0 && ptr <= effectiveTeamCount) {
        const end = Math.min(effectiveTeamCount, ptr + c1 - 1);
        rules.push({
          actionType: 'QUALIFY_CONTINENTAL_C1',
          minPosition: ptr,
          maxPosition: end,
          targetCompetitionId: '8',
          description: `Cúp C1 Châu Lục (${confedCode} #${rank})`,
        });
        ptr = end + 1;
      }
      if (c2 > 0 && ptr <= effectiveTeamCount) {
        const end = Math.min(effectiveTeamCount, ptr + c2 - 1);
        rules.push({
          actionType: 'QUALIFY_CONTINENTAL_C2',
          minPosition: ptr,
          maxPosition: end,
          targetCompetitionId: '9',
          description: `Cúp C2 Châu Lục (${confedCode} #${rank})`,
        });
        ptr = end + 1;
      }
      if (c3 > 0 && ptr <= effectiveTeamCount) {
        const end = Math.min(effectiveTeamCount, ptr + c3 - 1);
        rules.push({
          actionType: 'QUALIFY_CONTINENTAL_C3',
          minPosition: ptr,
          maxPosition: end,
          targetCompetitionId: '10',
          description: `Cúp C3 Châu Lục (${confedCode} #${rank})`,
        });
      }
    } else {
      for (const r of validDbRules) {
        if (
          r.actionType === 'QUALIFY_CONTINENTAL_C1' ||
          r.actionType === 'QUALIFY_CONTINENTAL_C2' ||
          r.actionType === 'QUALIFY_CONTINENTAL_C3'
        ) {
          rules.push(r);
        }
      }
    }

    // 3. Relegation: standard 16-team pyramid relegates bottom 2 (15..16 -> Tier 2)
    if (effectiveTeamCount <= 16) {
      if (effectiveTeamCount >= 4) {
        rules.push({
          actionType: 'RELEGATION',
          minPosition: effectiveTeamCount - 1,
          maxPosition: effectiveTeamCount,
          targetCompetitionId: '2',
          targetTier: 2,
          description: 'Xuống hạng Tier 2',
        });
      }
    } else {
      const dbRel = validDbRules.filter(
        (r) => r.actionType === 'RELEGATION' || r.actionType === 'RELEGATION_PLAYOFF',
      );
      if (dbRel.length > 0) {
        rules.push(...dbRel.map((r) => ({ ...r, targetTier: 2 })));
      } else {
        rules.push({
          actionType: 'RELEGATION',
          minPosition: effectiveTeamCount - 1,
          maxPosition: effectiveTeamCount,
          targetCompetitionId: '2',
          targetTier: 2,
          description: 'Xuống hạng Tier 2',
        });
      }
    }

    return rules;
  }

  // Tier 2, 3, 4
  if (effectiveTeamCount <= 16) {
    // Standard 4-tier 240-club pyramid: 1st promotes, bottom 2 (15-16) relegate
    rules.push({
      actionType: 'PROMOTION',
      minPosition: 1,
      maxPosition: 1,
      targetCompetitionId: String(tier - 1),
      targetTier: tier - 1,
      description: `Vô địch & Thăng hạng Tier ${tier - 1}`,
    });
    if (effectiveTeamCount >= 4) {
      rules.push({
        actionType: 'RELEGATION',
        minPosition: effectiveTeamCount - 1,
        maxPosition: effectiveTeamCount,
        targetCompetitionId: tier < 4 ? String(tier + 1) : null,
        targetTier: tier < 4 ? tier + 1 : 0,
        description: tier < 4 ? `Xuống hạng Tier ${tier + 1}` : 'Xuống hạng phong trào',
      });
    }
    return rules;
  }

  // Larger custom table (> 16 teams): honor DB rules if present
  const customRules = validDbRules.filter((r) => r.actionType !== 'QUALIFY_SUPER_CUP');
  if (customRules.length > 0) return customRules;

  rules.push({
    actionType: 'PROMOTION',
    minPosition: 1,
    maxPosition: 1,
    targetCompetitionId: String(tier - 1),
    targetTier: tier - 1,
  });
  rules.push({
    actionType: 'RELEGATION',
    minPosition: effectiveTeamCount - 1,
    maxPosition: effectiveTeamCount,
    targetCompetitionId: tier < 4 ? String(tier + 1) : null,
    targetTier: tier < 4 ? tier + 1 : 0,
  });
  return rules;
}

export interface RoundSummaryLike {
  roundNo: number;
  seasonDay: number;
  matchCount: number;
  finishedCount: number;
}

/**
 * Selects the default active round for "Lịch đấu trong vòng này":
 * 1. Exact round scheduled on `currentSeasonDay` (if any).
 * 2. Otherwise, the earliest round that still has unfinished matches (`finishedCount < matchCount`).
 * 3. Otherwise (season finished), the last round.
 */
export function selectDefaultRoundNo(
  rounds: RoundSummaryLike[],
  currentSeasonDay?: number | null,
): number | null {
  if (!rounds.length) return null;
  const sorted = [...rounds].sort((a, b) => a.roundNo - b.roundNo || a.seasonDay - b.seasonDay);

  if (typeof currentSeasonDay === 'number' && Number.isFinite(currentSeasonDay)) {
    const exactDayRound = sorted.find((r) => r.seasonDay === currentSeasonDay);
    if (exactDayRound) return exactDayRound.roundNo;
  }

  const nextUnfinished = sorted.find((r) => r.matchCount > 0 && r.finishedCount < r.matchCount);
  if (nextUnfinished) return nextUnfinished.roundNo;

  if (typeof currentSeasonDay === 'number' && Number.isFinite(currentSeasonDay)) {
    const upcomingByDay = sorted.find((r) => r.seasonDay >= currentSeasonDay);
    if (upcomingByDay) return upcomingByDay.roundNo;
  }

  return sorted[sorted.length - 1].roundNo;
}

export interface ChampionClubBrief {
  id: string;
  name: string;
  short_name?: string | null;
  logo_url?: string | null;
  points?: number | null;
}

export interface CompetitionSeasonHistoryItem {
  seasonId: string;
  seasonNumber: number;
  seasonName: string;
  groupName?: string | null;
  achievedAt?: string | null;
  champion: ChampionClubBrief | null;
  runnerUp: ChampionClubBrief | null;
  thirdPlace?: ChampionClubBrief | null;
  finalScore?: string | null;
}

export interface CompetitionMostTitlesItem {
  club: {
    id: string;
    name: string;
    short_name?: string | null;
    logo_url?: string | null;
  };
  titles: number;
  runnerUps: number;
  seasons: number[];
}

/**
 * Sorts season champion entries (newest season first) and computes the all-time Roll of Honour (`mostTitles`).
 */
export function buildCompetitionHistorySummary(
  entries: CompetitionSeasonHistoryItem[],
): {
  seasons: CompetitionSeasonHistoryItem[];
  mostTitles: CompetitionMostTitlesItem[];
} {
  const seasons = [...entries].sort((a, b) => {
    if (b.seasonNumber !== a.seasonNumber) return b.seasonNumber - a.seasonNumber;
    return String(a.groupName || '').localeCompare(String(b.groupName || ''));
  });

  const tally = new Map<string, CompetitionMostTitlesItem>();
  const ensureClub = (club: ChampionClubBrief) => {
    let row = tally.get(club.id);
    if (!row) {
      row = {
        club: {
          id: club.id,
          name: club.name,
          short_name: club.short_name ?? null,
          logo_url: club.logo_url ?? null,
        },
        titles: 0,
        runnerUps: 0,
        seasons: [],
      };
      tally.set(club.id, row);
    }
    return row;
  };

  for (const item of seasons) {
    if (item.champion) {
      const row = ensureClub(item.champion);
      row.titles++;
      if (!row.seasons.includes(item.seasonNumber)) {
        row.seasons.push(item.seasonNumber);
      }
    }
    if (item.runnerUp) {
      const row = ensureClub(item.runnerUp);
      row.runnerUps++;
    }
  }

  const mostTitles = Array.from(tally.values())
    .filter((row) => row.titles > 0)
    .map((row) => ({ ...row, seasons: [...row.seasons].sort((a, b) => b - a) }))
    .sort((a, b) => b.titles - a.titles || b.runnerUps - a.runnerUps || a.club.name.localeCompare(b.club.name));

  return { seasons, mostTitles };
}
