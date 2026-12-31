export interface DomesticLeaguePrizeScale {
  first: number;
  second: number;
  top4: number;
  rest: number;
  matchWin: number;
  matchDraw: number;
}

export interface ContinentalPrizeConfig {
  champion: number;
  runnerUp: number;
  semiFinal: number;
  quarterFinal: number;
  round16: number;
  groupWin: number;
  groupDraw: number;
}

export interface KnockoutCupPrizeConfig {
  champion: number;
  runnerUp: number;
  semiFinal?: number;
  quarterFinal?: number;
  round16?: number;
  matchWin?: number;
  matchDraw?: number;
}

/**
 * Fallback base end-of-season & match prize scale (CASH) for Domestic Leagues by Tier.
 * Mirrors the seeded `competition_prizes` rows (ids 1..24) when DB rows are absent.
 */
export const DOMESTIC_LEAGUE_PRIZE_SCALE_BY_TIER: Record<number, DomesticLeaguePrizeScale> = {
  1: { first: 20_000_000, second: 12_000_000, top4: 8_000_000, rest: 2_000_000, matchWin: 200_000, matchDraw: 75_000 },
  2: { first: 10_000_000, second: 6_000_000, top4: 4_000_000, rest: 1_000_000, matchWin: 100_000, matchDraw: 40_000 },
  3: { first: 5_000_000, second: 3_000_000, top4: 2_000_000, rest: 500_000, matchWin: 50_000, matchDraw: 20_000 },
  4: { first: 2_500_000, second: 1_500_000, top4: 1_000_000, rest: 300_000, matchWin: 25_000, matchDraw: 10_000 },
  5: { first: 1_000_000, second: 600_000, top4: 400_000, rest: 100_000, matchWin: 15_000, matchDraw: 5_000 },
};

/**
 * Fallback base prize config (CASH) for Domestic National Cup (id=6) & Super Cup (id=7).
 * Scaled by `country_prize_modifiers`. Mirrors seeded `competition_prizes` rows (ids 25..32).
 */
export const DOMESTIC_CUP_DEFAULT_PRIZES: KnockoutCupPrizeConfig = {
  champion: 8_000_000,
  runnerUp: 4_000_000,
  semiFinal: 2_000_000,
  quarterFinal: 1_000_000,
  round16: 500_000,
  matchWin: 100_000,
  matchDraw: 0,
};

export const DOMESTIC_SUPER_CUP_DEFAULT_PRIZES: KnockoutCupPrizeConfig = {
  champion: 5_000_000,
  runnerUp: 2_000_000,
  matchWin: 0,
  matchDraw: 0,
};

/**
 * Fallback fixed prize config (CASH) for Continental Club Cups (not scaled by country rank).
 * Mirrors seeded `competition_prizes` rows (ids 33..56).
 */
export const CONTINENTAL_FIXED_PRIZE_CONFIG: Record<string, ContinentalPrizeConfig> = {
  // Cúp C1: Champions League (comp.id: 8)
  '8': {
    champion: 50_000_000,
    runnerUp: 30_000_000,
    semiFinal: 15_000_000,
    quarterFinal: 8_000_000,
    round16: 5_000_000,
    groupWin: 2_000_000,
    groupDraw: 1_000_000,
  },
  // Cúp C2: Cup 2 (comp.id: 9) - 60% of C1
  '9': {
    champion: 30_000_000,
    runnerUp: 18_000_000,
    semiFinal: 9_000_000,
    quarterFinal: 5_000_000,
    round16: 3_000_000,
    groupWin: 1_200_000,
    groupDraw: 600_000,
  },
  // Cúp C3: Cup 3 (comp.id: 10) - 40% of C1
  '10': {
    champion: 20_000_000,
    runnerUp: 12_000_000,
    semiFinal: 6_000_000,
    quarterFinal: 3_500_000,
    round16: 2_000_000,
    groupWin: 800_000,
    groupDraw: 400_000,
  },
};

/**
 * Fallback fixed prize config (CASH) for Youth U21 Cups (ids 13 & 14).
 * Mirrors seeded `competition_prizes` rows (ids 57..64).
 */
export const YOUTH_CUP_DEFAULT_PRIZES: Record<string, KnockoutCupPrizeConfig> = {
  '13': {
    champion: 1_500_000,
    runnerUp: 800_000,
    semiFinal: 400_000,
    quarterFinal: 200_000,
  },
  '14': {
    champion: 2_500_000,
    runnerUp: 1_200_000,
    semiFinal: 600_000,
    quarterFinal: 300_000,
  },
};

/** Home club ticket revenue per spectator (`MatchSimulatorService`). */
export const MATCHDAY_TICKET_PRICE_CASH = 25;

export interface DbCompetitionPrizeLike {
  prize_type: string;
  amount: number | string | { toNumber(): number } | null;
  rank_from: number;
  rank_to: number;
}

export interface DbCountryPrizeModifierLike {
  min_rank: number;
  max_rank: number;
  multiplier: number | string | { toNumber(): number } | null;
}

function toFiniteNumber(val: number | string | { toNumber(): number } | null | undefined, fallback = 0): number {
  if (val == null) return fallback;
  if (typeof val === 'object' && typeof val.toNumber === 'function') {
    const num = val.toNumber();
    return Number.isFinite(num) ? num : fallback;
  }
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * Default country prize multiplier from `LEAGUE_COEFFICIENT` rank when `country_prize_modifiers` has no matching row.
 */
export function getCountryPrizeMultiplierByRank(countryRank?: number | null): number {
  const rank =
    countryRank != null && Number.isFinite(Number(countryRank)) && Number(countryRank) > 0
      ? Math.trunc(Number(countryRank))
      : 20;

  if (rank <= 4) return 2.0;
  if (rank <= 10) return 1.5;
  if (rank <= 18) return 1.2;
  if (rank <= 25) return 1.0;
  return 0.8;
}

/**
 * Resolves the country prize multiplier using DB `country_prize_modifiers` first,
 * falling back to `getCountryPrizeMultiplierByRank`.
 */
export function resolveCountryPrizeMultiplier(
  countryRank?: number | null,
  dbModifiers?: DbCountryPrizeModifierLike[] | null,
): number {
  const rank =
    countryRank != null && Number.isFinite(Number(countryRank)) && Number(countryRank) > 0
      ? Math.trunc(Number(countryRank))
      : 20;

  if (Array.isArray(dbModifiers) && dbModifiers.length > 0) {
    const matched = dbModifiers.find(
      (mod) => rank >= Math.trunc(Number(mod.min_rank)) && rank <= Math.trunc(Number(mod.max_rank)),
    );
    if (matched) {
      const mult = toFiniteNumber(matched.multiplier, 0);
      if (mult > 0) return mult;
    }
  }

  return getCountryPrizeMultiplierByRank(rank);
}

export type CompetitionPrizeRowKey =
  | 'RANK_1'
  | 'RANK_2'
  | 'RANK_3_4'
  | 'RANK_5_PLUS'
  | 'CHAMPION'
  | 'RUNNER_UP'
  | 'SEMI_FINAL'
  | 'QUARTER_FINAL'
  | 'ROUND_16'
  | 'GROUP_STAGE';

export interface CompetitionPrizeTierItem {
  key: CompetitionPrizeRowKey;
  rankMin?: number | null;
  rankMax?: number | null;
  baseAmount: number;
  amount: number;
}

export interface CompetitionPrizeMatchBonus {
  key: 'MATCH_WIN' | 'MATCH_DRAW' | 'HOME_TICKET';
  amount: number;
  unit: 'CASH' | 'CASH_PER_SPECTATOR';
}

export interface CompetitionPrizeRules {
  currency: 'CASH';
  competitionType: string;
  hasPrizePool: boolean;
  payoutMode: 'FINAL_POSITION' | 'HIGHEST_ROUND_REACHED' | 'NONE';
  isFixed: boolean;
  tier?: number | null;
  teamCount?: number | null;
  countryRank?: number | null;
  countryMultiplier: number;
  rows: CompetitionPrizeTierItem[];
  matchBonuses: CompetitionPrizeMatchBonus[];
}

export interface BuildCompetitionPrizeRulesInput {
  competitionId: bigint | number | string;
  competitionType?: string | null;
  scope?: string | null;
  participantType?: string | null;
  tier?: number | null;
  teamCount?: number | null;
  countryRank?: number | null;
  dbPrizes?: DbCompetitionPrizeLike[] | null;
  dbModifiers?: DbCountryPrizeModifierLike[] | null;
}

const CUP_STAGE_ORDER: Record<CompetitionPrizeRowKey, number> = {
  RANK_1: 1,
  RANK_2: 2,
  RANK_3_4: 3,
  RANK_5_PLUS: 4,
  CHAMPION: 1,
  RUNNER_UP: 2,
  SEMI_FINAL: 3,
  QUARTER_FINAL: 4,
  ROUND_16: 5,
  GROUP_STAGE: 6,
};

function resolveContinentalConfigKey(
  competitionId: bigint | number | string,
  competitionType?: string | null,
): string | null {
  const idStr = competitionId.toString();
  if (CONTINENTAL_FIXED_PRIZE_CONFIG[idStr]) return idStr;
  if (competitionType === 'CONTINENTAL_CLUB_C1') return '8';
  if (competitionType === 'CONTINENTAL_CLUB_C2') return '9';
  if (competitionType === 'CONTINENTAL_CLUB_C3') return '10';
  return null;
}

function resolveYouthCupConfigKey(
  competitionId: bigint | number | string,
  competitionType?: string | null,
): string | null {
  const idStr = competitionId.toString();
  if (YOUTH_CUP_DEFAULT_PRIZES[idStr]) return idStr;
  if (competitionType === 'DOMESTIC_YOUTH_CUP') return '13';
  if (competitionType === 'INVITATIONAL_YOUTH_CUP') return '14';
  return null;
}

function mapFinalRankKey(rankFrom: number, rankTo: number): CompetitionPrizeRowKey {
  if (rankFrom === 1 && rankTo === 1) return 'RANK_1';
  if (rankFrom === 2 && rankTo === 2) return 'RANK_2';
  if (rankFrom === 3 && rankTo <= 4) return 'RANK_3_4';
  return 'RANK_5_PLUS';
}

function isStagePrizeType(prizeType: string): prizeType is CompetitionPrizeRowKey {
  return (
    prizeType === 'CHAMPION' ||
    prizeType === 'RUNNER_UP' ||
    prizeType === 'SEMI_FINAL' ||
    prizeType === 'QUARTER_FINAL' ||
    prizeType === 'ROUND_16' ||
    prizeType === 'GROUP_STAGE'
  );
}

/**
 * Builds the authoritative prize rules for any competition, preferring DB rows from
 * `competition_prizes` & `country_prize_modifiers` and falling back to built-in defaults.
 */
export function buildCompetitionPrizeRules(
  input: BuildCompetitionPrizeRulesInput,
): CompetitionPrizeRules {
  const compType = String(input.competitionType || '').toUpperCase();
  const scope = String(input.scope || '').toUpperCase();
  const participantType = String(input.participantType || 'CLUB').toUpperCase();
  const tier = input.tier != null ? Math.trunc(Number(input.tier)) : null;
  const teamCount =
    input.teamCount != null && Number(input.teamCount) > 0
      ? Math.trunc(Number(input.teamCount))
      : 16;

  const isClubCompetition = participantType !== 'NATIONAL_TEAM';
  const isDomesticLeague =
    compType === 'DOMESTIC_LEAGUE' ||
    (scope === 'DOMESTIC' && tier != null && tier >= 1 && tier <= 4);
  const isDomesticCup = compType === 'DOMESTIC_CUP';
  const isDomesticSuperCup = compType === 'DOMESTIC_SUPER_CUP';
  const isDomesticScaled = isDomesticLeague || isDomesticCup || isDomesticSuperCup;

  const effectiveCountryRank =
    isDomesticScaled && input.countryRank != null && Number(input.countryRank) > 0
      ? Math.trunc(Number(input.countryRank))
      : null;

  const countryMultiplier = isDomesticScaled
    ? resolveCountryPrizeMultiplier(effectiveCountryRank, input.dbModifiers)
    : 1.0;

  const scaleAmount = (base: number) =>
    isDomesticScaled ? Math.round(base * countryMultiplier) : Math.round(base);

  const dbPrizes = Array.isArray(input.dbPrizes) ? input.dbPrizes : [];

  // 1. If DB `competition_prizes` rows are present, build directly from DB
  if (dbPrizes.length > 0) {
    const rows: CompetitionPrizeTierItem[] = [];
    let matchWinBase = 0;
    let matchDrawBase = 0;
    let hasFinalRankRows = false;
    let hasStageRows = false;

    for (const raw of dbPrizes) {
      const pType = String(raw.prize_type || '').toUpperCase();
      const baseAmount = Math.max(0, Math.round(toFiniteNumber(raw.amount, 0)));
      if (baseAmount <= 0) continue;

      if (pType === 'MATCH_WIN') {
        matchWinBase = baseAmount;
      } else if (pType === 'MATCH_DRAW') {
        matchDrawBase = baseAmount;
      } else if (pType === 'FINAL_RANK') {
        hasFinalRankRows = true;
        const rankFrom = Math.max(1, Math.trunc(Number(raw.rank_from) || 1));
        const rankTo = Math.max(rankFrom, Math.trunc(Number(raw.rank_to) || rankFrom));
        rows.push({
          key: mapFinalRankKey(rankFrom, rankTo),
          rankMin: rankFrom,
          rankMax: rankTo,
          baseAmount,
          amount: scaleAmount(baseAmount),
        });
      } else if (isStagePrizeType(pType)) {
        hasStageRows = true;
        const rankFrom = Math.max(1, Math.trunc(Number(raw.rank_from) || 1));
        const rankTo = Math.max(rankFrom, Math.trunc(Number(raw.rank_to) || rankFrom));
        rows.push({
          key: pType,
          rankMin: rankFrom,
          rankMax: rankTo,
          baseAmount,
          amount: scaleAmount(baseAmount),
        });
      }
    }

    rows.sort(
      (a, b) =>
        (a.rankMin ?? CUP_STAGE_ORDER[a.key]) - (b.rankMin ?? CUP_STAGE_ORDER[b.key]) ||
        CUP_STAGE_ORDER[a.key] - CUP_STAGE_ORDER[b.key],
    );

    const matchBonuses: CompetitionPrizeMatchBonus[] = isClubCompetition
      ? [
          { key: 'MATCH_WIN', amount: scaleAmount(matchWinBase), unit: 'CASH' },
          { key: 'MATCH_DRAW', amount: scaleAmount(matchDrawBase), unit: 'CASH' },
          { key: 'HOME_TICKET', amount: MATCHDAY_TICKET_PRICE_CASH, unit: 'CASH_PER_SPECTATOR' },
        ]
      : [];

    return {
      currency: 'CASH',
      competitionType: compType,
      hasPrizePool: rows.length > 0,
      payoutMode: hasFinalRankRows
        ? 'FINAL_POSITION'
        : hasStageRows
        ? 'HIGHEST_ROUND_REACHED'
        : 'NONE',
      isFixed: !isDomesticScaled,
      tier: isDomesticLeague ? tier : null,
      teamCount,
      countryRank: effectiveCountryRank,
      countryMultiplier,
      rows,
      matchBonuses,
    };
  }

  // 2. Fallback when `competition_prizes` is not yet seeded in DB
  if (isDomesticLeague && tier != null && tier >= 1) {
    const scale =
      DOMESTIC_LEAGUE_PRIZE_SCALE_BY_TIER[tier] || DOMESTIC_LEAGUE_PRIZE_SCALE_BY_TIER[1];

    const rows: CompetitionPrizeTierItem[] = [
      { key: 'RANK_1', rankMin: 1, rankMax: 1, baseAmount: scale.first, amount: scaleAmount(scale.first) },
      { key: 'RANK_2', rankMin: 2, rankMax: 2, baseAmount: scale.second, amount: scaleAmount(scale.second) },
      { key: 'RANK_3_4', rankMin: 3, rankMax: Math.min(4, teamCount), baseAmount: scale.top4, amount: scaleAmount(scale.top4) },
    ];
    if (teamCount >= 5) {
      rows.push({
        key: 'RANK_5_PLUS',
        rankMin: 5,
        rankMax: teamCount,
        baseAmount: scale.rest,
        amount: scaleAmount(scale.rest),
      });
    }

    return {
      currency: 'CASH',
      competitionType: compType || 'DOMESTIC_LEAGUE',
      hasPrizePool: true,
      payoutMode: 'FINAL_POSITION',
      isFixed: false,
      tier,
      teamCount,
      countryRank: effectiveCountryRank,
      countryMultiplier,
      rows,
      matchBonuses: [
        { key: 'MATCH_WIN', amount: scaleAmount(scale.matchWin), unit: 'CASH' },
        { key: 'MATCH_DRAW', amount: scaleAmount(scale.matchDraw), unit: 'CASH' },
        { key: 'HOME_TICKET', amount: MATCHDAY_TICKET_PRICE_CASH, unit: 'CASH_PER_SPECTATOR' },
      ],
    };
  }

  if (isDomesticCup) {
    const cfg = DOMESTIC_CUP_DEFAULT_PRIZES;
    return {
      currency: 'CASH',
      competitionType: compType,
      hasPrizePool: true,
      payoutMode: 'HIGHEST_ROUND_REACHED',
      isFixed: false,
      tier: null,
      teamCount,
      countryRank: effectiveCountryRank,
      countryMultiplier,
      rows: [
        { key: 'CHAMPION', rankMin: 1, rankMax: 1, baseAmount: cfg.champion, amount: scaleAmount(cfg.champion) },
        { key: 'RUNNER_UP', rankMin: 2, rankMax: 2, baseAmount: cfg.runnerUp, amount: scaleAmount(cfg.runnerUp) },
        { key: 'SEMI_FINAL', rankMin: 3, rankMax: 4, baseAmount: cfg.semiFinal || 0, amount: scaleAmount(cfg.semiFinal || 0) },
        { key: 'QUARTER_FINAL', rankMin: 5, rankMax: 8, baseAmount: cfg.quarterFinal || 0, amount: scaleAmount(cfg.quarterFinal || 0) },
        { key: 'ROUND_16', rankMin: 9, rankMax: 16, baseAmount: cfg.round16 || 0, amount: scaleAmount(cfg.round16 || 0) },
      ],
      matchBonuses: [
        { key: 'MATCH_WIN', amount: scaleAmount(cfg.matchWin || 0), unit: 'CASH' },
        { key: 'MATCH_DRAW', amount: 0, unit: 'CASH' },
        { key: 'HOME_TICKET', amount: MATCHDAY_TICKET_PRICE_CASH, unit: 'CASH_PER_SPECTATOR' },
      ],
    };
  }

  if (isDomesticSuperCup) {
    const cfg = DOMESTIC_SUPER_CUP_DEFAULT_PRIZES;
    return {
      currency: 'CASH',
      competitionType: compType,
      hasPrizePool: true,
      payoutMode: 'HIGHEST_ROUND_REACHED',
      isFixed: false,
      tier: null,
      teamCount,
      countryRank: effectiveCountryRank,
      countryMultiplier,
      rows: [
        { key: 'CHAMPION', rankMin: 1, rankMax: 1, baseAmount: cfg.champion, amount: scaleAmount(cfg.champion) },
        { key: 'RUNNER_UP', rankMin: 2, rankMax: 2, baseAmount: cfg.runnerUp, amount: scaleAmount(cfg.runnerUp) },
      ],
      matchBonuses: [
        { key: 'MATCH_WIN', amount: 0, unit: 'CASH' },
        { key: 'MATCH_DRAW', amount: 0, unit: 'CASH' },
        { key: 'HOME_TICKET', amount: MATCHDAY_TICKET_PRICE_CASH, unit: 'CASH_PER_SPECTATOR' },
      ],
    };
  }

  const continentalKey =
    scope === 'CONTINENTAL' && isClubCompetition
      ? resolveContinentalConfigKey(input.competitionId, compType)
      : null;

  if (continentalKey) {
    const cfg = CONTINENTAL_FIXED_PRIZE_CONFIG[continentalKey];
    return {
      currency: 'CASH',
      competitionType: compType,
      hasPrizePool: true,
      payoutMode: 'HIGHEST_ROUND_REACHED',
      isFixed: true,
      tier: null,
      teamCount,
      countryRank: null,
      countryMultiplier: 1.0,
      rows: [
        { key: 'CHAMPION', rankMin: 1, rankMax: 1, baseAmount: cfg.champion, amount: cfg.champion },
        { key: 'RUNNER_UP', rankMin: 2, rankMax: 2, baseAmount: cfg.runnerUp, amount: cfg.runnerUp },
        { key: 'SEMI_FINAL', rankMin: 3, rankMax: 4, baseAmount: cfg.semiFinal, amount: cfg.semiFinal },
        { key: 'QUARTER_FINAL', rankMin: 5, rankMax: 8, baseAmount: cfg.quarterFinal, amount: cfg.quarterFinal },
        { key: 'ROUND_16', rankMin: 9, rankMax: 16, baseAmount: cfg.round16, amount: cfg.round16 },
        { key: 'GROUP_STAGE', rankMin: 17, rankMax: 32, baseAmount: cfg.groupWin, amount: cfg.groupWin },
      ],
      matchBonuses: [
        { key: 'MATCH_WIN', amount: cfg.groupWin, unit: 'CASH' },
        { key: 'MATCH_DRAW', amount: cfg.groupDraw, unit: 'CASH' },
        { key: 'HOME_TICKET', amount: MATCHDAY_TICKET_PRICE_CASH, unit: 'CASH_PER_SPECTATOR' },
      ],
    };
  }

  const youthKey = isClubCompetition ? resolveYouthCupConfigKey(input.competitionId, compType) : null;
  if (youthKey) {
    const cfg = YOUTH_CUP_DEFAULT_PRIZES[youthKey];
    return {
      currency: 'CASH',
      competitionType: compType,
      hasPrizePool: true,
      payoutMode: 'HIGHEST_ROUND_REACHED',
      isFixed: true,
      tier: null,
      teamCount,
      countryRank: null,
      countryMultiplier: 1.0,
      rows: [
        { key: 'CHAMPION', rankMin: 1, rankMax: 1, baseAmount: cfg.champion, amount: cfg.champion },
        { key: 'RUNNER_UP', rankMin: 2, rankMax: 2, baseAmount: cfg.runnerUp, amount: cfg.runnerUp },
        { key: 'SEMI_FINAL', rankMin: 3, rankMax: 4, baseAmount: cfg.semiFinal || 0, amount: cfg.semiFinal || 0 },
        { key: 'QUARTER_FINAL', rankMin: 5, rankMax: 8, baseAmount: cfg.quarterFinal || 0, amount: cfg.quarterFinal || 0 },
      ],
      matchBonuses: [
        { key: 'MATCH_WIN', amount: 0, unit: 'CASH' },
        { key: 'MATCH_DRAW', amount: 0, unit: 'CASH' },
        { key: 'HOME_TICKET', amount: MATCHDAY_TICKET_PRICE_CASH, unit: 'CASH_PER_SPECTATOR' },
      ],
    };
  }

  return {
    currency: 'CASH',
    competitionType: compType,
    hasPrizePool: false,
    payoutMode: 'NONE',
    isFixed: true,
    tier: null,
    teamCount,
    countryRank: null,
    countryMultiplier: 1.0,
    rows: [],
    matchBonuses: isClubCompetition
      ? [
          { key: 'MATCH_WIN', amount: 0, unit: 'CASH' },
          { key: 'MATCH_DRAW', amount: 0, unit: 'CASH' },
          { key: 'HOME_TICKET', amount: MATCHDAY_TICKET_PRICE_CASH, unit: 'CASH_PER_SPECTATOR' },
        ]
      : [],
  };
}

/** Resolves final-rank prize amount from a built `CompetitionPrizeRules` object. */
export function resolvePrizeAmountForRank(rules: CompetitionPrizeRules, rank: number): number {
  const row = rules.rows.find(
    (r) => r.rankMin != null && r.rankMax != null && rank >= r.rankMin && rank <= r.rankMax,
  );
  return row ? row.amount : 0;
}

/** Resolves knockout/group stage prize amount from a built `CompetitionPrizeRules` object. */
export function resolvePrizeAmountForStage(
  rules: CompetitionPrizeRules,
  stageKey: CompetitionPrizeRowKey,
): number {
  const row = rules.rows.find((r) => r.key === stageKey);
  return row ? row.amount : 0;
}

/** Resolves per-match win/draw bonus amounts (CASH) from `CompetitionPrizeRules`. */
export function resolveMatchBonusAmounts(rules: CompetitionPrizeRules): {
  winBonus: number;
  drawBonus: number;
} {
  const winBonus = rules.matchBonuses.find((b) => b.key === 'MATCH_WIN')?.amount ?? 0;
  const drawBonus = rules.matchBonuses.find((b) => b.key === 'MATCH_DRAW')?.amount ?? 0;
  return { winBonus, drawBonus };
}

export interface LoadCompetitionPrizeRulesParams {
  competitionId: bigint;
  competitionType?: string | null;
  scope?: string | null;
  participantType?: string | null;
  tier?: number | null;
  teamCount?: number | null;
  competitionSeasonId?: bigint | null;
  countryId?: bigint | null;
  worldId?: bigint | null;
  countryRank?: number | null;
}

/**
 * Loads `competition_prizes` (season override first, then `competition_id` template),
 * `country_prize_modifiers`, and `country_rankings` (`LEAGUE_COEFFICIENT`) from DB and
 * builds the authoritative `CompetitionPrizeRules`.
 * Gracefully falls back to built-in defaults if DB tables/columns are not yet seeded/migrated.
 */
export async function loadCompetitionPrizeRulesFromDb(
  prisma: any,
  params: LoadCompetitionPrizeRulesParams,
): Promise<CompetitionPrizeRules> {
  let dbPrizes: DbCompetitionPrizeLike[] = [];
  let dbModifiers: DbCountryPrizeModifierLike[] = [];
  let resolvedCountryRank = params.countryRank ?? null;

  // 1. Query competition_prizes (season-specific override first, then competition template)
  if (typeof prisma?.competition_prizes?.findMany === 'function') {
    try {
      if (params.competitionSeasonId != null) {
        dbPrizes = await prisma.competition_prizes.findMany({
          where: { competition_season_id: params.competitionSeasonId },
          select: { prize_type: true, amount: true, rank_from: true, rank_to: true },
        });
      }
      if (dbPrizes.length === 0) {
        dbPrizes = await prisma.competition_prizes.findMany({
          where: { competition_id: params.competitionId, competition_season_id: null },
          select: { prize_type: true, amount: true, rank_from: true, rank_to: true },
        });
      }
    } catch {
      dbPrizes = [];
    }
  }

  // 2. Query country_prize_modifiers for this competition
  if (typeof prisma?.country_prize_modifiers?.findMany === 'function') {
    try {
      dbModifiers = await prisma.country_prize_modifiers.findMany({
        where: { competition_id: params.competitionId },
        select: { min_rank: true, max_rank: true, multiplier: true },
      });
    } catch {
      dbModifiers = [];
    }
  }

  // 3. Query latest LEAGUE_COEFFICIENT rank for country if not provided
  if (
    resolvedCountryRank == null &&
    params.countryId != null &&
    typeof prisma?.country_rankings?.findFirst === 'function'
  ) {
    try {
      const rankWhere: any = {
        country_id: params.countryId,
        ranking_type: 'LEAGUE_COEFFICIENT',
      };
      if (params.worldId != null) rankWhere.world_id = params.worldId;
      const latestRank = await prisma.country_rankings.findFirst({
        where: rankWhere,
        orderBy: [{ ranking_date: 'desc' }, { id: 'desc' }],
        select: { rank: true },
      });
      resolvedCountryRank = latestRank?.rank ?? null;
    } catch {
      resolvedCountryRank = null;
    }
  }

  return buildCompetitionPrizeRules({
    competitionId: params.competitionId,
    competitionType: params.competitionType,
    scope: params.scope,
    participantType: params.participantType,
    tier: params.tier,
    teamCount: params.teamCount,
    countryRank: resolvedCountryRank,
    dbPrizes,
    dbModifiers,
  });
}

