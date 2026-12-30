import { staff_contracts_role, staff_staff_type } from '@prisma/client';
import { calculateStaffWageValuation } from '@/common/wage-valuation';
import {
  getAiTierConfig,
  normalizeClubTier,
  pickStaggeredStaffRenewalSeasons,
  staffTypeForRole,
} from './ai-club-maintenance.rules';

/** Runs independently every day at 00:20 UTC (after 00:00 advanceDay + settleDay and 00:10 rankings). */
export const AI_STAFF_MAINTENANCE_CRON = '0 20 0 * * *';

export const AI_COACH_MIDSEASON_DAY = 18;
export const AI_COACH_CRISIS_LOSS_STREAK = 5;
export const ELITE_AI_SACK_OUTSIDE_TOP_RANK = 10;
export const ELITE_AI_SACK_WINLESS_STREAK = 5;
export const AI_COACH_MIN_TENURE_DAYS = 10;
export const AI_COACH_END_SEASON_MIN_TENURE_DAYS = 8;
export const AI_COACH_YOUTH_PROMOTION_CHANCE = 0.35;
export const AI_STAFF_MAX_REJECTIONS_BEFORE_FALLBACK = 2;
export const AI_STAFF_MAX_BIDS_PER_FREE_AGENT = 3;

export type AiCoachSackingReason =
  | 'DAILY_BOTTOM_LOSING_STREAK'
  | 'ELITE_DAILY_OUTSIDE_TOP10_WINLESS'
  | 'MIDSEASON_RELEGATION'
  | 'MIDSEASON_UNDERPERFORM'
  | 'END_SEASON_RELEGATION'
  | 'END_SEASON_UNDERPERFORM';

export interface CoachTenureInput {
  startSeasonNumber: number;
  startSeasonDay: number;
  currentSeasonNumber: number;
  currentSeasonDay: number;
  seasonDays?: number;
}

/** Returns elapsed game days since the current coach started. */
export function coachTenureDays(input: CoachTenureInput): number {
  const daysPerSeason = Math.max(1, input.seasonDays || 36);
  const seasonDiff = input.currentSeasonNumber - input.startSeasonNumber;
  const dayDiff = input.currentSeasonDay - input.startSeasonDay;
  return seasonDiff * daysPerSeason + dayDiff;
}

/** Protects newly hired coaches from being sacked immediately before having a fair run. */
export function isCoachInGracePeriod(
  input: CoachTenureInput,
  minTenureDays: number = AI_COACH_MIN_TENURE_DAYS,
): boolean {
  return coachTenureDays(input) < minTenureDays;
}

export interface LeagueMatchOutcomeInput {
  seasonDay: number;
  homeClubId: bigint;
  awayClubId: bigint;
  homeScore: number;
  awayScore: number;
}

/**
 * Computes the club's current consecutive league losing streak under the current coach.
 * Matches played before the current coach took charge in this season are ignored so
 * a newly appointed coach never inherits their predecessor's losing streak.
 */
export function computeConsecutiveLeagueLosses(
  finishedLeagueMatchesNewestFirst: LeagueMatchOutcomeInput[],
  clubId: bigint,
  currentSeasonNumber: number,
  coachStartSeasonNumber: number,
  coachStartSeasonDay: number,
): number {
  let streak = 0;
  for (const m of finishedLeagueMatchesNewestFirst) {
    if (coachStartSeasonNumber > currentSeasonNumber) break;
    if (coachStartSeasonNumber === currentSeasonNumber && m.seasonDay < coachStartSeasonDay) {
      break;
    }
    const isHome = m.homeClubId === clubId;
    const isAway = m.awayClubId === clubId;
    if (!isHome && !isAway) continue;
    const myScore = isHome ? m.homeScore : m.awayScore;
    const oppScore = isHome ? m.awayScore : m.homeScore;
    if (myScore < oppScore) {
      streak++;
    } else {
      break;
    }
  }
  return streak;
}

/**
 * Computes the club's current consecutive league winless streak (draws or losses) under the current coach.
 * Matches played before the current coach took charge in this season are ignored.
 */
export function computeConsecutiveLeagueWinless(
  finishedLeagueMatchesNewestFirst: LeagueMatchOutcomeInput[],
  clubId: bigint,
  currentSeasonNumber: number,
  coachStartSeasonNumber: number,
  coachStartSeasonDay: number,
): number {
  let streak = 0;
  for (const m of finishedLeagueMatchesNewestFirst) {
    if (coachStartSeasonNumber > currentSeasonNumber) break;
    if (coachStartSeasonNumber === currentSeasonNumber && m.seasonDay < coachStartSeasonDay) {
      break;
    }
    const isHome = m.homeClubId === clubId;
    const isAway = m.awayClubId === clubId;
    if (!isHome && !isAway) continue;
    const myScore = isHome ? m.homeScore : m.awayScore;
    const oppScore = isHome ? m.awayScore : m.homeScore;
    if (myScore <= oppScore) {
      streak++;
    } else {
      break;
    }
  }
  return streak;
}

export interface EliteDailySackingInput {
  position: number;
  consecutiveWinless: number;
  tenure: CoachTenureInput;
}

/**
 * Strict daily sacking rule for ELITE AI clubs:
 * Sacks HEAD_COACH when ALL three conditions hold simultaneously:
 * 1. League standing is outside Top 10 (`position > 10`), AND
 * 2. Coach has been in charge for at least 10 game days (`tenureDays >= 10`), AND
 * 3. Club has 5 consecutive winless league matches (draws or losses) under this coach.
 */
export function evaluateEliteDailySacking(
  input: EliteDailySackingInput,
): { sack: boolean; reason: AiCoachSackingReason | null } {
  if (isCoachInGracePeriod(input.tenure, AI_COACH_MIN_TENURE_DAYS)) {
    return { sack: false, reason: null };
  }
  if (
    input.position > ELITE_AI_SACK_OUTSIDE_TOP_RANK &&
    input.consecutiveWinless >= ELITE_AI_SACK_WINLESS_STREAK
  ) {
    return { sack: true, reason: 'ELITE_DAILY_OUTSIDE_TOP10_WINLESS' };
  }
  return { sack: false, reason: null };
}

/**
 * Computes expected rank (1..N) for every club in a league table based on club reputation (desc).
 */
export function buildExpectedRankMap(
  clubsInGroup: Array<{ clubId: bigint; reputation: number }>,
): Map<bigint, number> {
  const sorted = [...clubsInGroup].sort(
    (a, b) => b.reputation - a.reputation || (a.clubId < b.clubId ? -1 : a.clubId > b.clubId ? 1 : 0),
  );
  const map = new Map<bigint, number>();
  sorted.forEach((entry, idx) => map.set(entry.clubId, idx + 1));
  return map;
}

export interface DailyCrisisSackingInput {
  position: number;
  teamCount: number;
  consecutiveLosses: number;
  tenure: CoachTenureInput;
}

/**
 * Daily crisis check: sacks AI HEAD_COACH when the club is at the bottom of the league
 * (`position >= teamCount - 1`, i.e., bottom 2 / relegation places) AND has lost
 * `>= 5` consecutive league matches under this coach (outside grace period).
 */
export function evaluateDailyCrisisSacking(
  input: DailyCrisisSackingInput,
): { sack: boolean; reason: AiCoachSackingReason | null } {
  if (input.teamCount < 4) return { sack: false, reason: null };
  if (isCoachInGracePeriod(input.tenure, AI_COACH_MIN_TENURE_DAYS)) {
    return { sack: false, reason: null };
  }
  const bottomThreshold = Math.max(1, input.teamCount - 1);
  if (input.position >= bottomThreshold && input.consecutiveLosses >= AI_COACH_CRISIS_LOSS_STREAK) {
    return { sack: true, reason: 'DAILY_BOTTOM_LOSING_STREAK' };
  }
  return { sack: false, reason: null };
}

export interface CheckpointSackingInput {
  position: number;
  teamCount: number;
  expectedRank: number;
  played: number;
  points: number;
  tenure: CoachTenureInput;
}

/**
 * Day 18 mid-season checkpoint: checks relegation-zone AI clubs and major underperformers.
 */
export function evaluateMidseasonSacking(
  input: CheckpointSackingInput,
  random: () => number = Math.random,
): { sack: boolean; reason: AiCoachSackingReason | null } {
  if (input.teamCount < 4 || input.played < 8) return { sack: false, reason: null };
  if (isCoachInGracePeriod(input.tenure, AI_COACH_MIN_TENURE_DAYS)) {
    return { sack: false, reason: null };
  }

  const relegationThreshold = Math.max(1, input.teamCount - 1);
  const ppg = input.played > 0 ? input.points / input.played : 0;
  const rankDrop = input.position - input.expectedRank;

  if (input.position >= relegationThreshold) {
    if (rankDrop >= 3 || ppg < 0.75) {
      const prob = rankDrop >= 5 ? 0.85 : 0.6;
      if (random() < prob) return { sack: true, reason: 'MIDSEASON_RELEGATION' };
    }
    return { sack: false, reason: null };
  }

  // Expected top-4 contender languishing in bottom third (>= 11th in 16-team table)
  if (input.expectedRank <= 4 && input.position >= Math.max(10, input.teamCount - 5)) {
    if (random() < 0.65) return { sack: true, reason: 'MIDSEASON_UNDERPERFORM' };
  }

  return { sack: false, reason: null };
}

/**
 * End-of-season checkpoint (Day 36 / Season Transition): checks relegated AI clubs and major failures.
 */
export function evaluateEndOfSeasonSacking(
  input: CheckpointSackingInput,
  random: () => number = Math.random,
): { sack: boolean; reason: AiCoachSackingReason | null } {
  if (input.teamCount < 4 || input.played < 10) return { sack: false, reason: null };
  if (isCoachInGracePeriod(input.tenure, AI_COACH_END_SEASON_MIN_TENURE_DAYS)) {
    return { sack: false, reason: null };
  }

  const relegationThreshold = Math.max(1, input.teamCount - 1);
  if (input.position >= relegationThreshold) {
    const prob = input.expectedRank <= input.teamCount - 3 ? 0.85 : 0.55;
    if (random() < prob) return { sack: true, reason: 'END_SEASON_RELEGATION' };
    return { sack: false, reason: null };
  }

  // Expected title/continental contender finishing in bottom half
  if (input.expectedRank <= 4 && input.position >= Math.max(9, Math.ceil(input.teamCount / 2) + 1)) {
    if (random() < 0.65) return { sack: true, reason: 'END_SEASON_UNDERPERFORM' };
  }

  return { sack: false, reason: null };
}

/**
 * Decides whether a club that just sacked its HEAD_COACH promotes its own HEAD_COACH_YOUTH internally.
 */
export function shouldPromoteYouthCoachToHead(
  youthCoach: { age: number; ovr: number } | null | undefined,
  clubTier: number | null | undefined,
  random: () => number = Math.random,
): boolean {
  if (!youthCoach) return false;
  if (youthCoach.age >= 65) return false;
  const tierConfig = getAiTierConfig(clubTier);
  if (youthCoach.ovr < tierConfig.coachOvrMin - 4) return false;
  const chance =
    youthCoach.ovr >= tierConfig.coachOvrMin + 2
      ? 0.5
      : AI_COACH_YOUTH_PROMOTION_CHANCE;
  return random() < chance;
}

export interface FreeAgentCoachCandidate {
  id: bigint;
  age: number;
  ovr: number;
  potential: number;
  reputation: number;
  nationalityId: bigint;
  staffType?: staff_staff_type;
  coachingLicense: string | null;
  tacticalStyle: string | null;
  attributes?: {
    tactical?: number | null;
    man_management?: number | null;
    motivating?: number | null;
    fitness?: number | null;
    gk_stopping?: number | null;
    sports_science?: number | null;
    youth_dev?: number | null;
    judge_ability?: number | null;
    judge_potential?: number | null;
    scout_network?: number | null;
    tac_knowledge?: number | null;
    physiotherapy?: number | null;
    injury_prevent?: number | null;
    rehabilitation?: number | null;
    technical?: number | null;
    discipline?: number | null;
  } | null;
}

export interface SelectCoachForOfferInput {
  pool: FreeAgentCoachCandidate[];
  clubTier: number | null | undefined;
  clubCountryId: bigint;
  role: staff_contracts_role;
  excludedStaffIds?: ReadonlySet<bigint>;
  avoidTacticalStyle?: string | null;
  bidCountByStaffId?: ReadonlyMap<bigint, number>;
  maxBidsPerStaff?: number;
}

function roleAttributeFitScore(
  candidate: FreeAgentCoachCandidate,
  role: staff_contracts_role,
): number {
  const a = candidate.attributes;
  if (!a) return candidate.ovr;
  const num = (v?: number | null) => (typeof v === 'number' && Number.isFinite(v) ? v : candidate.ovr);
  if (role === 'HEAD_COACH') {
    return (num(a.tactical) * 0.4 + num(a.man_management) * 0.35 + num(a.motivating) * 0.25);
  }
  if (role === 'FITNESS_COACH') {
    return (num(a.fitness) * 0.6 + num(a.sports_science) * 0.4);
  }
  if (role === 'GOALKEEPING_COACH') {
    return (num(a.gk_stopping) * 0.65 + num(a.technical) * 0.2 + num(a.discipline) * 0.15);
  }
  if (role === 'PHYSIO') {
    return (num(a.physiotherapy) * 0.4 + num(a.injury_prevent) * 0.3 + num(a.rehabilitation) * 0.3);
  }
  if (role === 'SCOUT') {
    return (num(a.judge_ability) * 0.35 + num(a.judge_potential) * 0.35 + num(a.scout_network) * 0.2 + num(a.tac_knowledge) * 0.1);
  }
  if (role === 'HEAD_COACH_YOUTH' || role === 'ASSISTANT_COACH_YOUTH') {
    return (num(a.youth_dev) * 0.55 + num(a.judge_potential) * 0.25 + num(a.technical) * 0.2);
  }
  return (num(a.tactical) * 0.35 + num(a.technical) * 0.35 + num(a.discipline) * 0.3);
}

/**
 * Selects the best free-agent coach for an AI club to send a `staff_offers` bid to:
 * - Respects club tier OVR band (`[coachOvrMin - 6 .. coachOvrMax + 4]`).
 * - Excludes recently sacked/rejected staff IDs (`excludedStaffIds`).
 * - Spreads bids across candidates (`maxBidsPerStaff`) so hundreds of AI clubs don't pile onto 1 coach.
 * - Prefers role-fitting attributes, domestic nationality, and a different `tactical_style` after a sacking.
 */
export function selectFreeAgentCoachForOffer(
  input: SelectCoachForOfferInput,
): FreeAgentCoachCandidate | null {
  const cfg = getAiTierConfig(input.clubTier);
  const maxBids = input.maxBidsPerStaff ?? AI_STAFF_MAX_BIDS_PER_FREE_AGENT;
  const minOvr = cfg.coachOvrMin - 6;
  const maxOvr = cfg.coachOvrMax + 4;
  const avoidStyle = input.avoidTacticalStyle ? input.avoidTacticalStyle.toUpperCase() : null;

  const expectedStaffType = staffTypeForRole(input.role);
  let best: FreeAgentCoachCandidate | null = null;
  let bestScore = -Infinity;

  for (const candidate of input.pool) {
    if (input.excludedStaffIds?.has(candidate.id)) continue;
    const candidateType = candidate.staffType ?? 'COACH';
    if (candidateType !== expectedStaffType) continue;
    if (candidate.ovr > maxOvr || candidate.ovr < minOvr) continue;
    const currentBids = input.bidCountByStaffId?.get(candidate.id) ?? 0;
    if (currentBids >= maxBids) continue;

    const fit = roleAttributeFitScore(candidate, input.role);
    const domesticBonus = candidate.nationalityId === input.clubCountryId ? 6 : 0;
    const styleChangeBonus =
      avoidStyle && candidate.tacticalStyle && candidate.tacticalStyle.toUpperCase() !== avoidStyle
        ? 4
        : 0;
    const congestionPenalty = currentBids * 4;
    const score = candidate.ovr * 0.55 + fit * 0.45 + domesticBonus + styleChangeBonus - congestionPenalty;

    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return best;
}

/**
 * Builds realistic `staff_offers` wage & contract length for an AI club competing on the free-agent market.
 */
export function buildAiStaffOfferTerms(
  candidate: FreeAgentCoachCandidate,
  clubTier: number | null | undefined,
  role: staff_contracts_role,
  random: () => number = Math.random,
  dbRoleValuation?: { recommendedWage: number; minAcceptableWage: number } | null,
): { proposedWage: number; contractYears: number } {
  const tier = normalizeClubTier(clubTier);
  const staffType = candidate.staffType ?? staffTypeForRole(role);
  const valuation = calculateStaffWageValuation({
    ovr: candidate.ovr,
    potential: candidate.potential,
    age: candidate.age,
    reputation: candidate.reputation,
    staffType,
    roleOffered: role,
    coachingLicense: candidate.coachingLicense,
    isFreeAgent: true,
    isRenewal: false,
    previousTier: tier,
  });

  const baseRecommended = dbRoleValuation
    ? Math.max(valuation.recommendedWage, dbRoleValuation.recommendedWage)
    : valuation.recommendedWage;
  const floorWage = dbRoleValuation
    ? Math.max(valuation.minAcceptableWage, dbRoleValuation.minAcceptableWage)
    : valuation.minAcceptableWage;

  // Realistic competitive bid between 95% and 112% of recommended wage (always >= minAcceptableWage)
  const multiplier = 0.95 + Math.min(0.999999, Math.max(0, random())) * 0.17;
  const proposedWage = Math.max(
    floorWage,
    Math.round((baseRecommended * multiplier) / 50) * 50,
  );
  const contractYears = pickStaggeredStaffRenewalSeasons(candidate.age, random);
  return { proposedWage, contractYears };
}
