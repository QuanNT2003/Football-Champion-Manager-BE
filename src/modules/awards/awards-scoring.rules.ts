export type GlobalAwardCode =
  | 'BALLON_DOR'
  | 'GOLDEN_BOOT_GLOBAL'
  | 'PLAYMAKER_AWARD'
  | 'YASHIN_TROPHY'
  | 'GOLDEN_BOY';

export type CompetitionAwardMetric = 'GOLDEN_BOOT' | 'PLAYMAKER' | 'BEST_PLAYER';

export type WorldXiLine = 'GK' | 'DEF' | 'MID' | 'FWD';

export interface WorldXiSlotDefinition {
  slotRank: number;
  slotCode: string;
  line: WorldXiLine;
  preferredPositions: string[];
  x: number;
  y: number;
}

export const TEAM_AWARD_CODE = 'FIFPRO_WORLD_XI' as const;

export const GLOBAL_AWARD_DEFINITIONS: ReadonlyArray<{
  code: GlobalAwardCode;
  name: string;
  categoryCode: 'INDIVIDUAL_GLOBAL' | 'INDIVIDUAL_YOUTH';
  frequency: 'YEARLY' | 'SEASONAL';
  trophyUrl: string;
  metricLabel: string;
}> = [
  {
    code: 'BALLON_DOR',
    name: "Ballon d'Or (Quả Bóng Vàng Thế Giới)",
    categoryCode: 'INDIVIDUAL_GLOBAL',
    frequency: 'YEARLY',
    trophyUrl: '/assets/trophies/ballon_dor.png',
    metricLabel: 'Điểm tổng hợp',
  },
  {
    code: 'GOLDEN_BOOT_GLOBAL',
    name: 'European Golden Boot (Chiếc Giày Vàng Toàn Cầu)',
    categoryCode: 'INDIVIDUAL_GLOBAL',
    frequency: 'SEASONAL',
    trophyUrl: '/assets/trophies/golden_boot.png',
    metricLabel: 'Điểm ghi bàn quy đổi',
  },
  {
    code: 'PLAYMAKER_AWARD',
    name: 'Global Playmaker (Vua Kiến Tạo Toàn Cầu)',
    categoryCode: 'INDIVIDUAL_GLOBAL',
    frequency: 'SEASONAL',
    trophyUrl: '/assets/trophies/playmaker.png',
    metricLabel: 'Điểm kiến tạo quy đổi',
  },
  {
    code: 'YASHIN_TROPHY',
    name: 'Yashin Trophy (Thủ Môn Xuất Sắc Nhất Thế Giới)',
    categoryCode: 'INDIVIDUAL_GLOBAL',
    frequency: 'YEARLY',
    trophyUrl: '/assets/trophies/yashin_trophy.png',
    metricLabel: 'Điểm thủ môn',
  },
  {
    code: 'GOLDEN_BOY',
    name: 'Golden Boy (Cậu Bé Vàng U21)',
    categoryCode: 'INDIVIDUAL_YOUTH',
    frequency: 'YEARLY',
    trophyUrl: '/assets/trophies/golden_boy.png',
    metricLabel: 'Điểm tài năng trẻ',
  },
];

export const LEGACY_AWARD_ALIASES: Record<string, string> = {
  GOLDEN_BOOT: 'GOLDEN_BOOT_GLOBAL',
  PLAYER_OF_THE_SEASON: 'BALLON_DOR',
  GOLDEN_GLOVE: 'YASHIN_TROPHY',
};

export const WORLD_XI_SLOTS: ReadonlyArray<WorldXiSlotDefinition> = [
  { slotRank: 1, slotCode: 'GK', line: 'GK', preferredPositions: ['GK'], x: 50, y: 88 },
  { slotRank: 2, slotCode: 'LB', line: 'DEF', preferredPositions: ['LB', 'LWB'], x: 16, y: 69 },
  { slotRank: 3, slotCode: 'CB1', line: 'DEF', preferredPositions: ['CB'], x: 38, y: 72 },
  { slotRank: 4, slotCode: 'CB2', line: 'DEF', preferredPositions: ['CB'], x: 62, y: 72 },
  { slotRank: 5, slotCode: 'RB', line: 'DEF', preferredPositions: ['RB', 'RWB'], x: 84, y: 69 },
  { slotRank: 6, slotCode: 'CM1', line: 'MID', preferredPositions: ['LCM', 'LM', 'CM', 'CDM', 'CAM'], x: 24, y: 47 },
  { slotRank: 7, slotCode: 'CM2', line: 'MID', preferredPositions: ['CDM', 'CM', 'CAM'], x: 50, y: 50 },
  { slotRank: 8, slotCode: 'CM3', line: 'MID', preferredPositions: ['RCM', 'RM', 'CM', 'CAM', 'CDM'], x: 76, y: 47 },
  { slotRank: 9, slotCode: 'LW', line: 'FWD', preferredPositions: ['LW', 'LF'], x: 20, y: 22 },
  { slotRank: 10, slotCode: 'ST', line: 'FWD', preferredPositions: ['ST', 'CF'], x: 50, y: 17 },
  { slotRank: 11, slotCode: 'RW', line: 'FWD', preferredPositions: ['RW', 'RF'], x: 80, y: 22 },
];

const DEF_POSITIONS = new Set(['CB', 'LB', 'RB', 'LWB', 'RWB', 'SW', 'DEF']);
const MID_POSITIONS = new Set(['CDM', 'CM', 'CAM', 'LM', 'RM', 'LCM', 'RCM', 'MID']);
const FWD_POSITIONS = new Set(['ST', 'CF', 'LW', 'RW', 'LF', 'RF', 'SS', 'FWD']);

function compareBigInt(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeAwardCode(code: string): string {
  const upper = String(code || '').trim().toUpperCase();
  return LEGACY_AWARD_ALIASES[upper] || upper;
}

export function getCountryCoefficientFactor(rank?: number | null): number {
  const r = Number(rank || 0);
  if (r >= 1 && r <= 4) return 1.5;
  if (r >= 5 && r <= 10) return 1.35;
  if (r >= 11 && r <= 18) return 1.2;
  if (r >= 19 && r <= 22) return 1.08;
  return 1.0;
}

export function getDomesticLeagueTierMultiplier(tier?: number | null): number {
  const t = Number(tier || 0);
  if (t === 1) return 1.0;
  if (t === 2) return 0.62;
  if (t === 3) return 0.4;
  return 0.25;
}

export function isYouthCompetition(competitionType?: string | null, isYouth?: boolean | null): boolean {
  if (isYouth) return true;
  const ct = String(competitionType || '').toUpperCase();
  return ct === 'DOMESTIC_YOUTH_CUP' || ct === 'INVITATIONAL_YOUTH_CUP';
}

export function getCompetitionEffectiveWeight(
  competitionType?: string | null,
  tier?: number | null,
  countryFactor = 1.0,
  isYouth = false,
): number {
  const ct = String(competitionType || '').toUpperCase();
  if (isYouth || ct === 'DOMESTIC_YOUTH_CUP' || ct === 'INVITATIONAL_YOUTH_CUP') {
    return Number((0.35 * countryFactor).toFixed(4));
  }
  switch (ct) {
    case 'DOMESTIC_LEAGUE':
      return Number((getDomesticLeagueTierMultiplier(tier) * countryFactor).toFixed(4));
    case 'DOMESTIC_CUP':
      return Number((0.85 * countryFactor).toFixed(4));
    case 'DOMESTIC_SUPER_CUP':
      return Number((0.8 * countryFactor).toFixed(4));
    case 'CONTINENTAL_CLUB_C1':
      return 1.65;
    case 'CONTINENTAL_CLUB_C2':
      return 1.3;
    case 'CONTINENTAL_CLUB_C3':
      return 1.1;
    case 'WORLD_NATIONAL':
      return 1.8;
    case 'CONTINENTAL_NATIONAL':
      return 1.5;
    default:
      return Number((0.5 * countryFactor).toFixed(4));
  }
}

export function getTrophyBonus(
  competitionType?: string | null,
  tier?: number | null,
  countryFactor = 1.0,
): number {
  const ct = String(competitionType || '').toUpperCase();
  switch (ct) {
    case 'CONTINENTAL_CLUB_C1':
      return 18;
    case 'CONTINENTAL_CLUB_C2':
      return 10;
    case 'CONTINENTAL_CLUB_C3':
      return 7;
    case 'DOMESTIC_LEAGUE':
      return Number(tier) === 1 ? Number((12 * (countryFactor / 1.5)).toFixed(2)) : 0;
    case 'DOMESTIC_CUP':
      return 6;
    case 'DOMESTIC_SUPER_CUP':
      return 2;
    case 'WORLD_NATIONAL':
      return 20;
    case 'CONTINENTAL_NATIONAL':
      return 14;
    default:
      return 0;
  }
}

export function stripSeasonSuffix(rawName: string): string {
  return String(rawName || '')
    .replace(/\s*[-–—]\s*(season|mùa)\s*\d+$/i, '')
    .replace(/\s*\((season|mùa|s)\s*\d+\)$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildCompetitionAwardBaseName(input: {
  competitionSeasonName?: string | null;
  competitionName?: string | null;
  countryName?: string | null;
  confederationName?: string | null;
  competitionType?: string | null;
  tier?: number | null;
}): string {
  const csName = stripSeasonSuffix(input.competitionSeasonName || '');
  if (csName) return csName;

  const ct = String(input.competitionType || '').toUpperCase();
  const country = String(input.countryName || '').trim();
  const confed = String(input.confederationName || '').trim();

  if (ct === 'DOMESTIC_LEAGUE' && country && input.tier) {
    return `${country} League ${input.tier}`;
  }
  if (ct === 'DOMESTIC_CUP' && country) {
    return `${country} Cup`;
  }
  if (ct === 'DOMESTIC_SUPER_CUP' && country) {
    return `${country} Super Cup`;
  }
  if (ct === 'DOMESTIC_YOUTH_CUP' && country) {
    return `${country} U21 Cup`;
  }
  if (ct === 'CONTINENTAL_CLUB_C1' && confed) {
    return `${confed} Champions League`;
  }
  if (ct === 'CONTINENTAL_CLUB_C2' && confed) {
    return `${confed} Cup 2`;
  }
  if (ct === 'CONTINENTAL_CLUB_C3' && confed) {
    return `${confed} Cup 3`;
  }

  return stripSeasonSuffix(input.competitionName || 'Competition') || 'Competition';
}

function deterministicHex6(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, '0').slice(0, 6).toUpperCase();
}

const METRIC_META: Record<CompetitionAwardMetric, { short: string; suffix: string }> = {
  GOLDEN_BOOT: { short: 'GB', suffix: 'Golden Boot' },
  PLAYMAKER: { short: 'PM', suffix: 'Playmaker' },
  BEST_PLAYER: { short: 'BP', suffix: 'Best Player' },
};

export function buildCompetitionAwardKey(
  baseName: string,
  metric: CompetitionAwardMetric,
): { code: string; name: string } {
  const cleanBase = stripSeasonSuffix(baseName) || 'Competition';
  const meta = METRIC_META[metric];
  const fullName = `${cleanBase} ${meta.suffix}`.slice(0, 150);

  const asciiSlug = cleanBase
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase();

  const hash = deterministicHex6(`${metric}:${cleanBase.toLowerCase()}`);
  const prefix = `C_${meta.short}_`;
  const suffix = `_${hash}`;
  const maxSlugLen = 50 - prefix.length - suffix.length;
  const trimmedSlug = (asciiSlug || 'COMP').slice(0, maxSlugLen).replace(/_+$/g, '') || 'COMP';
  const code = `${prefix}${trimmedSlug}${suffix}`;

  return { code, name: fullName };
}

export interface PlayerStatWeightRow {
  playerId: bigint;
  playerName: string;
  photoUrl: string | null;
  age: number;
  potential: number;
  primaryPosition: string;
  positions: string[];
  clubId: bigint | null;
  clubName: string;
  clubLogoUrl: string | null;
  competitionType: string | null;
  tier: number | null;
  isYouth: boolean;
  countryId: bigint | null;
  appearances: number;
  goals: number;
  assists: number;
  cleanSheets: number;
  motm: number;
  averageRating: number;
}

export interface ClubTrophyRecord {
  clubId: bigint;
  competitionType: string | null;
  tier: number | null;
  countryId: bigint | null;
}

export interface GlobalPlayerProfile {
  playerId: bigint;
  playerName: string;
  photoUrl: string | null;
  age: number;
  potential: number;
  primaryPosition: string;
  positions: string[];
  isGoalkeeper: boolean;
  clubId: bigint | null;
  clubName: string;
  clubLogoUrl: string | null;
  totalAppearances: number;
  seniorAppearances: number;
  leagueAppearances: number;
  rawGoals: number;
  rawLeagueGoals: number;
  rawAssists: number;
  rawCleanSheets: number;
  rawMotm: number;
  rawAvgRating: number;
  weightedAvgRating: number;
  weightedGoals: number;
  weightedLeagueGoals: number;
  weightedAssists: number;
  weightedCleanSheets: number;
  weightedMotm: number;
  trophyBonus: number;
  ballonDorScore: number;
  goldenBootScore: number;
  playmakerScore: number;
  yashinScore: number;
  goldenBoyScore: number;
  defScore: number;
  midScore: number;
  fwdScore: number;
}

export function classifyPlayerLines(positions: string[], primaryPosition: string): Set<WorldXiLine> {
  const lines = new Set<WorldXiLine>();
  const all = [primaryPosition, ...positions].map((p) => String(p || '').toUpperCase()).filter(Boolean);
  for (const pos of all) {
    if (pos === 'GK') lines.add('GK');
    if (DEF_POSITIONS.has(pos)) lines.add('DEF');
    if (MID_POSITIONS.has(pos)) lines.add('MID');
    if (FWD_POSITIONS.has(pos)) lines.add('FWD');
  }
  return lines;
}

export function aggregateGlobalPlayerProfiles(
  rows: PlayerStatWeightRow[],
  countryRankByCountryId: Map<string, number>,
  championTrophiesByClubId: Map<string, ClubTrophyRecord[]>,
): GlobalPlayerProfile[] {
  const map = new Map<
    string,
    {
      base: GlobalPlayerProfile;
      rawRatingWeightedApps: number;
      weightedRatingNumerator: number;
      weightedRatingDenominator: number;
      youthWeightedGoals: number;
      youthWeightedAssists: number;
      youthWeightedCleanSheets: number;
      youthWeightedMotm: number;
      youthWeightedRatingNumerator: number;
      youthWeightedRatingDenominator: number;
      seniorWeightSum: number;
      seniorAppsForClub: Map<string, number>;
      primaryClubApps: number;
    }
  >();

  for (const row of rows) {
    const apps = Math.max(0, Number(row.appearances || 0));
    if (apps <= 0) continue;

    const pKey = row.playerId.toString();
    const cIdStr = row.countryId != null ? row.countryId.toString() : null;
    const countryRank = cIdStr ? countryRankByCountryId.get(cIdStr) ?? null : null;
    const countryFactor = getCountryCoefficientFactor(countryRank);
    const youth = isYouthCompetition(row.competitionType, row.isYouth);
    const weight = getCompetitionEffectiveWeight(row.competitionType, row.tier, countryFactor, youth);
    const ct = String(row.competitionType || '').toUpperCase();
    const isDomesticLeague = ct === 'DOMESTIC_LEAGUE' && !youth;
    const rating = Math.max(0, Number(row.averageRating || 0));

    let entry = map.get(pKey);
    if (!entry) {
      const primPos = String(row.primaryPosition || row.positions[0] || '').toUpperCase();
      entry = {
        base: {
          playerId: row.playerId,
          playerName: row.playerName,
          photoUrl: row.photoUrl,
          age: Number(row.age || 0),
          potential: Number(row.potential || 0),
          primaryPosition: primPos,
          positions: row.positions.map((p) => String(p || '').toUpperCase()).filter(Boolean),
          isGoalkeeper: primPos === 'GK',
          clubId: row.clubId,
          clubName: row.clubName,
          clubLogoUrl: row.clubLogoUrl,
          totalAppearances: 0,
          seniorAppearances: 0,
          leagueAppearances: 0,
          rawGoals: 0,
          rawLeagueGoals: 0,
          rawAssists: 0,
          rawCleanSheets: 0,
          rawMotm: 0,
          rawAvgRating: 0,
          weightedAvgRating: 0,
          weightedGoals: 0,
          weightedLeagueGoals: 0,
          weightedAssists: 0,
          weightedCleanSheets: 0,
          weightedMotm: 0,
          trophyBonus: 0,
          ballonDorScore: 0,
          goldenBootScore: 0,
          playmakerScore: 0,
          yashinScore: 0,
          goldenBoyScore: 0,
          defScore: 0,
          midScore: 0,
          fwdScore: 0,
        },
        rawRatingWeightedApps: 0,
        weightedRatingNumerator: 0,
        weightedRatingDenominator: 0,
        youthWeightedGoals: 0,
        youthWeightedAssists: 0,
        youthWeightedCleanSheets: 0,
        youthWeightedMotm: 0,
        youthWeightedRatingNumerator: 0,
        youthWeightedRatingDenominator: 0,
        seniorWeightSum: 0,
        seniorAppsForClub: new Map(),
        primaryClubApps: 0,
      };
      map.set(pKey, entry);
    }

    const b = entry.base;
    b.totalAppearances += apps;
    b.rawGoals += row.goals;
    b.rawAssists += row.assists;
    b.rawCleanSheets += row.cleanSheets;
    b.rawMotm += row.motm;

    if (rating > 0) {
      entry.rawRatingWeightedApps += rating * apps;
    }

    if (!youth) {
      b.seniorAppearances += apps;
      entry.seniorWeightSum += weight * apps;
      b.weightedGoals += row.goals * weight;
      b.weightedAssists += row.assists * weight;
      b.weightedCleanSheets += row.cleanSheets * weight;
      b.weightedMotm += row.motm * weight;

      if (rating > 0) {
        entry.weightedRatingNumerator += rating * apps * weight;
        entry.weightedRatingDenominator += apps * weight;
      }

      if (row.clubId != null) {
        const clubKey = row.clubId.toString();
        const nextClubApps = (entry.seniorAppsForClub.get(clubKey) || 0) + apps;
        entry.seniorAppsForClub.set(clubKey, nextClubApps);
        if (nextClubApps > entry.primaryClubApps) {
          entry.primaryClubApps = nextClubApps;
          b.clubId = row.clubId;
          b.clubName = row.clubName;
          b.clubLogoUrl = row.clubLogoUrl;
        }
      }
    } else {
      // Accumulate youth-only stats separately so order of DB rows never affects senior players
      entry.youthWeightedGoals += row.goals * weight;
      entry.youthWeightedAssists += row.assists * weight;
      entry.youthWeightedCleanSheets += row.cleanSheets * weight;
      entry.youthWeightedMotm += row.motm * weight;
      if (rating > 0) {
        entry.youthWeightedRatingNumerator += rating * apps * weight;
        entry.youthWeightedRatingDenominator += apps * weight;
      }
    }

    if (isDomesticLeague) {
      b.leagueAppearances += apps;
      b.rawLeagueGoals += row.goals;
      b.weightedLeagueGoals += row.goals * weight;
    }
  }

  const results: GlobalPlayerProfile[] = [];
  for (const entry of map.values()) {
    const b = entry.base;
    b.rawAvgRating = b.totalAppearances > 0 ? entry.rawRatingWeightedApps / b.totalAppearances : 0;

    if (b.seniorAppearances === 0) {
      b.weightedGoals = entry.youthWeightedGoals;
      b.weightedAssists = entry.youthWeightedAssists;
      b.weightedCleanSheets = entry.youthWeightedCleanSheets;
      b.weightedMotm = entry.youthWeightedMotm;
      entry.weightedRatingNumerator = entry.youthWeightedRatingNumerator;
      entry.weightedRatingDenominator = entry.youthWeightedRatingDenominator;
    }

    // Normalize weighted average rating by competition level factor so Tier 4 8.5 cannot outrank Tier 1 + C1 7.8
    const baseWeightedRating =
      entry.weightedRatingDenominator > 0
        ? entry.weightedRatingNumerator / entry.weightedRatingDenominator
        : b.rawAvgRating;
    const avgCompWeight =
      b.seniorAppearances > 0 ? entry.seniorWeightSum / b.seniorAppearances : 0.35;
    const levelPrestigeMultiplier = Math.min(1.35, Math.max(0.55, 0.5 + avgCompWeight * 0.5));
    b.weightedAvgRating = Number((baseWeightedRating * levelPrestigeMultiplier).toFixed(4));

    // Team trophy bonus for clubs where player played >= 5 senior appearances
    let trophyBonus = 0;
    for (const [clubKey, clubApps] of entry.seniorAppsForClub.entries()) {
      if (clubApps < 5) continue;
      const trophies = championTrophiesByClubId.get(clubKey) || [];
      for (const trophy of trophies) {
        const cRank =
          trophy.countryId != null ? countryRankByCountryId.get(trophy.countryId.toString()) ?? null : null;
        const cFactor = getCountryCoefficientFactor(cRank);
        trophyBonus += getTrophyBonus(trophy.competitionType, trophy.tier, cFactor);
      }
    }
    b.trophyBonus = Number(trophyBonus.toFixed(2));

    b.weightedGoals = Number(b.weightedGoals.toFixed(2));
    b.weightedLeagueGoals = Number(b.weightedLeagueGoals.toFixed(2));
    b.weightedAssists = Number(b.weightedAssists.toFixed(2));
    b.weightedCleanSheets = Number(b.weightedCleanSheets.toFixed(2));
    b.weightedMotm = Number(b.weightedMotm.toFixed(2));

    b.ballonDorScore = Number(
      (
        b.weightedAvgRating * 12 +
        b.weightedGoals * 2.5 +
        b.weightedAssists * 1.8 +
        b.weightedMotm * 4 +
        b.trophyBonus
      ).toFixed(2),
    );
    b.goldenBootScore = Number(b.weightedLeagueGoals.toFixed(2));
    b.playmakerScore = Number(b.weightedAssists.toFixed(2));
    b.yashinScore = Number(
      (
        b.weightedCleanSheets * 3.5 +
        b.weightedAvgRating * 12 +
        b.weightedMotm * 3 +
        b.trophyBonus * 0.5
      ).toFixed(2),
    );
    b.goldenBoyScore = Number(
      (
        b.weightedAvgRating * 10 +
        b.weightedGoals * 2 +
        b.weightedAssists * 1.5 +
        b.potential * 0.25
      ).toFixed(2),
    );
    b.defScore = Number(
      (
        b.weightedAvgRating * 13 +
        b.weightedCleanSheets * 2.2 +
        b.weightedGoals * 1.5 +
        b.weightedAssists * 1.5 +
        b.weightedMotm * 3.5
      ).toFixed(2),
    );
    b.midScore = Number(
      (
        b.weightedAvgRating * 12 +
        b.weightedAssists * 2.2 +
        b.weightedGoals * 2.0 +
        b.weightedMotm * 4.0
      ).toFixed(2),
    );
    b.fwdScore = Number(
      (
        b.weightedAvgRating * 11 +
        b.weightedGoals * 2.8 +
        b.weightedAssists * 1.8 +
        b.weightedMotm * 4.0
      ).toFixed(2),
    );

    results.push(b);
  }

  return results;
}

export interface RankedAwardCandidate {
  rank: number;
  profile: GlobalPlayerProfile;
  score: number;
  primaryStatText: string;
}

export function rankGlobalAward(
  profiles: GlobalPlayerProfile[],
  awardCode: GlobalAwardCode,
  limit = 3,
  options: { minAppearancesOverride?: number } = {},
): RankedAwardCandidate[] {
  const minApps = options.minAppearancesOverride;

  let eligible: GlobalPlayerProfile[] = [];
  let getScore: (p: GlobalPlayerProfile) => number;
  let formatStat: (p: GlobalPlayerProfile) => string;

  switch (awardCode) {
    case 'BALLON_DOR': {
      const threshold = minApps ?? 15;
      eligible = profiles.filter((p) => p.seniorAppearances >= threshold);
      getScore = (p) => p.ballonDorScore;
      formatStat = (p) => `${p.rawGoals}G · ${p.rawAssists}A · ${p.rawAvgRating.toFixed(2)}`;
      break;
    }
    case 'GOLDEN_BOOT_GLOBAL': {
      const threshold = minApps ?? 10;
      eligible = profiles.filter((p) => p.leagueAppearances >= threshold && p.rawLeagueGoals > 0);
      getScore = (p) => p.goldenBootScore;
      formatStat = (p) => `${p.rawLeagueGoals} bàn (${p.goldenBootScore.toFixed(1)} đ)`;
      break;
    }
    case 'PLAYMAKER_AWARD': {
      const threshold = minApps ?? 10;
      eligible = profiles.filter((p) => p.seniorAppearances >= threshold && p.rawAssists > 0);
      getScore = (p) => p.playmakerScore;
      formatStat = (p) => `${p.rawAssists} kiến tạo (${p.playmakerScore.toFixed(1)} đ)`;
      break;
    }
    case 'YASHIN_TROPHY': {
      const threshold = minApps ?? 12;
      eligible = profiles.filter((p) => p.isGoalkeeper && p.seniorAppearances >= threshold);
      getScore = (p) => p.yashinScore;
      formatStat = (p) => `${p.rawCleanSheets} sạch lưới · ${p.rawAvgRating.toFixed(2)}`;
      break;
    }
    case 'GOLDEN_BOY': {
      const threshold = minApps ?? 10;
      eligible = profiles.filter((p) => p.age > 0 && p.age <= 21 && p.totalAppearances >= threshold);
      getScore = (p) => p.goldenBoyScore;
      formatStat = (p) => `U${p.age} · ${p.rawGoals}G ${p.rawAssists}A · ${p.rawAvgRating.toFixed(2)}`;
      break;
    }
  }

  const sorted = [...eligible].sort((a, b) => {
    const diff = getScore(b) - getScore(a);
    if (diff !== 0) return diff;
    if (b.weightedAvgRating !== a.weightedAvgRating) return b.weightedAvgRating - a.weightedAvgRating;
    return compareBigInt(a.playerId, b.playerId);
  });

  return sorted.slice(0, limit).map((profile, idx) => ({
    rank: idx + 1,
    profile,
    score: getScore(profile),
    primaryStatText: formatStat(profile),
  }));
}

export interface WorldXiSelectionSlot {
  slotRank: number;
  slotCode: string;
  line: WorldXiLine;
  x: number;
  y: number;
  profile: GlobalPlayerProfile | null;
  score: number;
}

export function selectWorldXi(
  profiles: GlobalPlayerProfile[],
  minAppearances = 10,
): WorldXiSelectionSlot[] {
  let pool = profiles.filter((p) => p.seniorAppearances >= minAppearances);
  if (pool.length < 11) {
    pool = profiles.filter((p) => p.seniorAppearances > 0);
  }

  const usedPlayerIds = new Set<string>();

  const scoreForLine = (p: GlobalPlayerProfile, line: WorldXiLine): number => {
    switch (line) {
      case 'GK':
        return p.yashinScore;
      case 'DEF':
        return p.defScore;
      case 'MID':
        return p.midScore;
      case 'FWD':
        return p.fwdScore;
    }
  };

  const hasPreferredPos = (p: GlobalPlayerProfile, preferred: string[]): boolean => {
    const all = [p.primaryPosition, ...p.positions];
    return preferred.some((pos) => all.includes(pos));
  };

  const results: WorldXiSelectionSlot[] = [];

  for (const slot of WORLD_XI_SLOTS) {
    const lineEligible = pool.filter((p) => {
      if (usedPlayerIds.has(p.playerId.toString())) return false;
      const lines = classifyPlayerLines(p.positions, p.primaryPosition);
      if (slot.line === 'GK') return p.isGoalkeeper || lines.has('GK');
      return lines.has(slot.line) && !p.isGoalkeeper;
    });

    // Prefer exact natural slot position first, then any player in the same line
    const exactMatch = lineEligible.filter((p) => hasPreferredPos(p, slot.preferredPositions));
    const candidates = exactMatch.length > 0 ? exactMatch : lineEligible;

    candidates.sort((a, b) => {
      const diff = scoreForLine(b, slot.line) - scoreForLine(a, slot.line);
      if (diff !== 0) return diff;
      return compareBigInt(a.playerId, b.playerId);
    });

    const chosen = candidates[0] || null;
    if (chosen) {
      usedPlayerIds.add(chosen.playerId.toString());
    }

    results.push({
      slotRank: slot.slotRank,
      slotCode: slot.slotCode,
      line: slot.line,
      x: slot.x,
      y: slot.y,
      profile: chosen,
      score: chosen ? scoreForLine(chosen, slot.line) : 0,
    });
  }

  return results;
}

export interface CompetitionPlayerStatInput {
  playerId: bigint;
  playerName: string;
  photoUrl: string | null;
  clubId: bigint | null;
  clubName: string;
  clubLogoUrl: string | null;
  appearances: number;
  goals: number;
  assists: number;
  motm: number;
  averageRating: number;
}

export interface CompetitionTopOneWinner {
  playerId: bigint;
  playerName: string;
  photoUrl: string | null;
  clubId: bigint | null;
  clubName: string;
  clubLogoUrl: string | null;
  score: number;
  primaryStatText: string;
}

export interface CompetitionSeasonAwardsResult {
  topScorer: CompetitionTopOneWinner | null;
  topAssists: CompetitionTopOneWinner | null;
  bestPlayer: CompetitionTopOneWinner | null;
}

export function rankCompetitionAwards(rows: CompetitionPlayerStatInput[]): CompetitionSeasonAwardsResult {
  // Aggregate by player_id in case a player switched clubs mid-season in the same competition
  const aggMap = new Map<
    string,
    {
      playerId: bigint;
      playerName: string;
      photoUrl: string | null;
      clubId: bigint | null;
      clubName: string;
      clubLogoUrl: string | null;
      appearances: number;
      goals: number;
      assists: number;
      motm: number;
      ratingSum: number;
      avgRating: number;
      bestPlayerScore: number;
      maxClubApps: number;
    }
  >();

  for (const r of rows) {
    const apps = Math.max(0, Number(r.appearances || 0));
    if (apps <= 0) continue;
    const key = r.playerId.toString();
    let agg = aggMap.get(key);
    if (!agg) {
      agg = {
        playerId: r.playerId,
        playerName: r.playerName,
        photoUrl: r.photoUrl,
        clubId: r.clubId,
        clubName: r.clubName,
        clubLogoUrl: r.clubLogoUrl,
        appearances: 0,
        goals: 0,
        assists: 0,
        motm: 0,
        ratingSum: 0,
        avgRating: 0,
        bestPlayerScore: 0,
        maxClubApps: 0,
      };
      aggMap.set(key, agg);
    }
    agg.appearances += apps;
    agg.goals += r.goals;
    agg.assists += r.assists;
    agg.motm += r.motm;
    if (r.averageRating > 0) {
      agg.ratingSum += r.averageRating * apps;
    }
    if (apps >= agg.maxClubApps) {
      agg.maxClubApps = apps;
      agg.clubId = r.clubId;
      agg.clubName = r.clubName;
      agg.clubLogoUrl = r.clubLogoUrl;
    }
  }

  const list = Array.from(aggMap.values()).map((a) => {
    const avgRating = a.appearances > 0 ? a.ratingSum / a.appearances : 0;
    const bestPlayerScore = Number(
      (avgRating * 10 + a.motm * 3 + a.goals * 1.5 + a.assists).toFixed(2),
    );
    return { ...a, avgRating, bestPlayerScore };
  });

  const topScorerRow =
    [...list]
      .filter((a) => a.goals > 0)
      .sort((a, b) => b.goals - a.goals || b.avgRating - a.avgRating || compareBigInt(a.playerId, b.playerId))[0] ||
    null;

  const topAssistsRow =
    [...list]
      .filter((a) => a.assists > 0)
      .sort((a, b) => b.assists - a.assists || b.avgRating - a.avgRating || compareBigInt(a.playerId, b.playerId))[0] ||
    null;

  const bestPlayerRow =
    [...list]
      .filter((a) => a.appearances > 0)
      .sort(
        (a, b) =>
          b.bestPlayerScore - a.bestPlayerScore ||
          b.avgRating - a.avgRating ||
          compareBigInt(a.playerId, b.playerId),
      )[0] || null;

  return {
    topScorer: topScorerRow
      ? {
          playerId: topScorerRow.playerId,
          playerName: topScorerRow.playerName,
          photoUrl: topScorerRow.photoUrl,
          clubId: topScorerRow.clubId,
          clubName: topScorerRow.clubName,
          clubLogoUrl: topScorerRow.clubLogoUrl,
          score: topScorerRow.goals,
          primaryStatText: `${topScorerRow.goals} bàn`,
        }
      : null,
    topAssists: topAssistsRow
      ? {
          playerId: topAssistsRow.playerId,
          playerName: topAssistsRow.playerName,
          photoUrl: topAssistsRow.photoUrl,
          clubId: topAssistsRow.clubId,
          clubName: topAssistsRow.clubName,
          clubLogoUrl: topAssistsRow.clubLogoUrl,
          score: topAssistsRow.assists,
          primaryStatText: `${topAssistsRow.assists} kiến tạo`,
        }
      : null,
    bestPlayer: bestPlayerRow
      ? {
          playerId: bestPlayerRow.playerId,
          playerName: bestPlayerRow.playerName,
          photoUrl: bestPlayerRow.photoUrl,
          clubId: bestPlayerRow.clubId,
          clubName: bestPlayerRow.clubName,
          clubLogoUrl: bestPlayerRow.clubLogoUrl,
          score: bestPlayerRow.bestPlayerScore,
          primaryStatText: `${bestPlayerRow.avgRating.toFixed(2)} TB`,
        }
      : null,
  };
}
