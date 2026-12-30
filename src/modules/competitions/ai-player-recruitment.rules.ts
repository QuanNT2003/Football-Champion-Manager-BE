import { calculatePlayerWageValuation } from '@/common/wage-valuation';
import { FIRST_TEAM_SQUAD_LIMIT, isYouthSquadType } from '../players/squad-limits';
import {
  AI_MIN_FIRST_TEAM_GK,
  AI_MIN_FIRST_TEAM_SIZE,
  AI_TARGET_FIRST_TEAM_SIZE,
  classifyPositionCategory,
  getAiFirstTeamSizeThresholds,
  getAiTierConfig,
  normalizeClubTier,
  pickStaggeredPlayerRenewalSeasons,
} from './ai-club-maintenance.rules';

/** Runs once daily at 00:35 UTC (after 00:00 advanceDay/settleDay, 00:20 AI staff, 00:30 AI transfer offers). */
export const AI_PLAYER_RECRUITMENT_CRON = '0 35 0 * * *';

export type PositionCategory = 'GK' | 'DEF' | 'MID' | 'ATT';

/** Minimum positional depth for an AI First Team squad (20–23 target). */
export const AI_FIRST_TEAM_MIN_BY_CATEGORY: Readonly<Record<PositionCategory, number>> = {
  GK: AI_MIN_FIRST_TEAM_GK, // 2
  DEF: 6,
  MID: 6,
  ATT: 4,
};

/** Ideal outfield share used when topping up total squad size from <20 to target 23. */
const OUTFIELD_TARGET_SHARE: Readonly<Record<'DEF' | 'MID' | 'ATT', number>> = {
  DEF: 0.36,
  MID: 0.36,
  ATT: 0.28,
};

/** Max AI clubs allowed to bid on the same Free Agent on a given day (enables competition without piling). */
export const AI_PLAYER_MAX_BIDS_PER_FREE_AGENT = 3;

/** Max age of Free Agent players AI clubs will actively bid on. */
export const AI_PLAYER_RECRUITMENT_MAX_AGE = 35;

/** Rejections in the same season before falling back to senior generation when below critical floor. */
export const AI_PLAYER_MAX_REJECTIONS_BEFORE_FALLBACK = 2;

export interface AiFirstTeamPlayerSummary {
  id: bigint;
  squadType: string | null;
  positionCategory: PositionCategory;
}

export interface AiPositionRecruitmentNeed {
  category: PositionCategory;
  /** True when filling a hard floor (GK < 2 or total < 20) where fallback generation is allowed if pool is empty. */
  isCriticalFloor: boolean;
}

export interface AiClubPositionShortagePlan {
  currentFirstTeamCount: number;
  pendingOfferCount: number;
  countsByCategory: Record<PositionCategory, number>;
  pendingByCategory: Record<PositionCategory, number>;
  needs: AiPositionRecruitmentNeed[];
}

/**
 * Computes which positions (GK / DEF / MID / ATT) an unowned AI club needs to recruit
 * via Free Agent `transfer_offers`, taking existing First Team players AND already-PENDING
 * free-agent offers into account.
 *
 * Rules:
 * 1. Never exceeds `FIRST_TEAM_SQUAD_LIMIT` (28) when counting current First Team + pending offers.
 * 2. Covers positional minimums first: GK >= 2, DEF >= 6, MID >= 6, ATT >= 4.
 * 3. If total projected squad (current + pending + positional needs) is still below `AI_MIN_FIRST_TEAM_SIZE` (20),
 *    adds outfield needs up to `AI_TARGET_FIRST_TEAM_SIZE` (23) balanced by DEF 36% / MID 36% / ATT 28%.
 */
export function planAiClubPositionShortages(
  players: AiFirstTeamPlayerSummary[],
  pendingOfferCategories: PositionCategory[] = [],
  aiProfile?: string | null,
): AiClubPositionShortagePlan {
  const { minFirstTeamSize, targetFirstTeamSize } = getAiFirstTeamSizeThresholds(aiProfile);
  const countsByCategory: Record<PositionCategory, number> = { GK: 0, DEF: 0, MID: 0, ATT: 0 };
  let currentFirstTeamCount = 0;

  for (const p of players) {
    if (isYouthSquadType(p.squadType) || p.squadType === 'RESERVES') continue;
    currentFirstTeamCount++;
    countsByCategory[p.positionCategory]++;
  }

  const pendingByCategory: Record<PositionCategory, number> = { GK: 0, DEF: 0, MID: 0, ATT: 0 };
  for (const cat of pendingOfferCategories) {
    pendingByCategory[cat]++;
  }
  const pendingOfferCount = pendingOfferCategories.length;

  const projectedCounts: Record<PositionCategory, number> = {
    GK: countsByCategory.GK + pendingByCategory.GK,
    DEF: countsByCategory.DEF + pendingByCategory.DEF,
    MID: countsByCategory.MID + pendingByCategory.MID,
    ATT: countsByCategory.ATT + pendingByCategory.ATT,
  };
  let projectedTotal = currentFirstTeamCount + pendingOfferCount;
  let openSlots = Math.max(0, FIRST_TEAM_SQUAD_LIMIT - projectedTotal);

  const needs: AiPositionRecruitmentNeed[] = [];

  // 1. Positional minimums (GK first so goalkeeper floor is always prioritized)
  const categoryOrder: PositionCategory[] = ['GK', 'DEF', 'MID', 'ATT'];
  for (const category of categoryOrder) {
    const minRequired = AI_FIRST_TEAM_MIN_BY_CATEGORY[category];
    while (projectedCounts[category] < minRequired && openSlots > 0) {
      const isCriticalFloor =
        category === 'GK' || projectedTotal < minFirstTeamSize;
      needs.push({ category, isCriticalFloor });
      projectedCounts[category]++;
      projectedTotal++;
      openSlots--;
    }
  }

  // 2. If overall First Team is still below floor (< 20 standard, < 25 elite), top up toward target by outfield deficit
  if (projectedTotal < minFirstTeamSize && openSlots > 0) {
    const targetTotal = Math.min(FIRST_TEAM_SQUAD_LIMIT, targetFirstTeamSize);
    while (projectedTotal < targetTotal && openSlots > 0) {
      const outfieldTotal = Math.max(
        1,
        projectedCounts.DEF + projectedCounts.MID + projectedCounts.ATT,
      );
      const bestOutfield = (['DEF', 'MID', 'ATT'] as const)
        .map((cat) => ({
          cat,
          deficit: OUTFIELD_TARGET_SHARE[cat] - projectedCounts[cat] / outfieldTotal,
        }))
        .sort((a, b) => b.deficit - a.deficit)[0].cat;

      needs.push({
        category: bestOutfield,
        isCriticalFloor: projectedTotal < minFirstTeamSize,
      });
      projectedCounts[bestOutfield]++;
      projectedTotal++;
      openSlots--;
    }
  }

  return {
    currentFirstTeamCount,
    pendingOfferCount,
    countsByCategory,
    pendingByCategory,
    needs,
  };
}

export interface FreeAgentPlayerCandidate {
  id: bigint;
  age: number;
  ovr: number;
  potential: number;
  reputation: number;
  nationalityId: bigint;
  positionCategory: PositionCategory;
  greed: number;
}

export interface SelectFreeAgentPlayerInput {
  pool: FreeAgentPlayerCandidate[];
  clubTier: number | null | undefined;
  clubCountryId: bigint;
  category: PositionCategory;
  excludedPlayerIds?: ReadonlySet<bigint>;
  bidCountByPlayerId?: ReadonlyMap<bigint, number>;
  maxBidsPerPlayer?: number;
}

/**
 * Selects the best available Free Agent player matching the club's needed position & tier OVR band.
 * - Allows up to `maxBidsPerPlayer` (default 3) competing AI clubs per player so clubs compete
 *   against each other AND against human clubs on the free-agent market.
 * - Prefers higher OVR, younger upside, domestic nationality, and less-crowded targets.
 */
export function selectFreeAgentPlayerForOffer(
  input: SelectFreeAgentPlayerInput,
): FreeAgentPlayerCandidate | null {
  const cfg = getAiTierConfig(input.clubTier);
  const maxBids = input.maxBidsPerPlayer ?? AI_PLAYER_MAX_BIDS_PER_FREE_AGENT;
  const minOvr = cfg.minFreeAgentOvr - 4;
  const maxOvr = cfg.maxFreeAgentOvr;

  let best: FreeAgentPlayerCandidate | null = null;
  let bestScore = -Infinity;

  for (const candidate of input.pool) {
    if (candidate.positionCategory !== input.category) continue;
    if (input.excludedPlayerIds?.has(candidate.id)) continue;
    if (candidate.ovr > maxOvr || candidate.ovr < minOvr) continue;
    const currentBids = input.bidCountByPlayerId?.get(candidate.id) ?? 0;
    if (currentBids >= maxBids) continue;

    const domesticBonus = candidate.nationalityId === input.clubCountryId ? 5 : 0;
    const potentialBonus = Math.max(0, candidate.potential - candidate.ovr) * 0.2;
    const agePenalty = candidate.age >= 32 ? (candidate.age - 31) * 1.5 : 0;
    const congestionPenalty = currentBids * 3;
    const score = candidate.ovr + potentialBonus + domesticBonus - agePenalty - congestionPenalty;

    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return best;
}

/**
 * Builds competitive `transfer_offers` wage & contract length for an AI club bidding on a Free Agent.
 * Randomizes between 95% and 115% of recommended wage (always >= minAcceptableWage) so competing
 * clubs naturally create real wage auctions.
 */
export function buildAiPlayerOfferTerms(
  candidate: FreeAgentPlayerCandidate,
  clubTier: number | null | undefined,
  random: () => number = Math.random,
  dbValuation?: { recommendedWage: number; minAcceptableWage: number } | null,
): { proposedWage: number; contractYears: number } {
  const tier = normalizeClubTier(clubTier);
  const valuation = calculatePlayerWageValuation({
    ovr: candidate.ovr,
    potential: candidate.potential,
    age: candidate.age,
    reputation: candidate.reputation,
    isFreeAgent: true,
    isRenewal: false,
    isYouthSquad: false,
    isGoalkeeper: candidate.positionCategory === 'GK',
    previousTier: tier,
    greed: candidate.greed,
  });

  const baseRecommended = dbValuation
    ? Math.max(valuation.recommendedWage, dbValuation.recommendedWage)
    : valuation.recommendedWage;
  const floorWage = dbValuation
    ? Math.max(valuation.minAcceptableWage, dbValuation.minAcceptableWage)
    : valuation.minAcceptableWage;

  const roll = Math.min(0.999999, Math.max(0, random()));
  const multiplier = 0.95 + roll * 0.2;
  const proposedWage = Math.max(
    floorWage,
    Math.round((baseRecommended * multiplier) / 50) * 50,
  );
  const contractYears = pickStaggeredPlayerRenewalSeasons(candidate.age, random);
  return { proposedWage, contractYears };
}

export function extractPrimaryPositionCategory(
  playerPositions?: Array<{ is_preferred?: boolean | null; positions?: { code?: string | null } | null }> | null,
): PositionCategory {
  const code =
    playerPositions?.find((pos) => pos.is_preferred)?.positions?.code ||
    playerPositions?.[0]?.positions?.code ||
    'CM';
  return classifyPositionCategory(code);
}

export interface AiYouthPromotionCandidate {
  id: bigint;
  age: number;
  ovr: number;
  potential: number;
  positionCategory: PositionCategory;
}

export interface AiPostWindowPromotionPlan {
  promoteYouthIds: bigint[];
  remainingCriticalNeeds: AiPositionRecruitmentNeed[];
}

/**
 * After a transfer window closes (Day 2 -> Day 3 or Day 19 -> Day 20), determines which
 * youth players (`YOUTH_U21`) an unowned AI club should promote to `FIRST_TEAM` to cover
 * positional or squad-size shortages left over after free-agent signings and sales.
 *
 * Rules:
 * - Prefers youth players matching the exact missing position category (`GK`, `DEF`, `MID`, `ATT`),
 *   ordered by age >= 18 first, then OVR desc, potential desc.
 * - Keeps the youth squad above its minimum playable floor (`>= 17` players and `>= 2` GK).
 * - Any remaining critical First Team needs (`GK < 2` or total `< 20`) that youth could not fill
 *   are returned in `remainingCriticalNeeds` for fallback senior generation.
 */
export function planPostWindowYouthPromotions(
  firstTeamPlayers: AiFirstTeamPlayerSummary[],
  youthPlayers: AiYouthPromotionCandidate[],
  minYouthSize: number = 17,
  minYouthGk: number = 2,
  aiProfile?: string | null,
): AiPostWindowPromotionPlan {
  const shortagePlan = planAiClubPositionShortages(firstTeamPlayers, [], aiProfile);
  if (shortagePlan.needs.length === 0) {
    return { promoteYouthIds: [], remainingCriticalNeeds: [] };
  }

  let youthCount = youthPlayers.length;
  let youthGkCount = youthPlayers.filter((y) => y.positionCategory === 'GK').length;
  const availableYouth = [...youthPlayers].sort((a, b) => {
    const aMature = a.age >= 18 ? 1 : 0;
    const bMature = b.age >= 18 ? 1 : 0;
    if (bMature !== aMature) return bMature - aMature;
    if (b.ovr !== a.ovr) return b.ovr - a.ovr;
    if (b.potential !== a.potential) return b.potential - a.potential;
    return b.age - a.age;
  });

  const promotedSet = new Set<bigint>();
  const promoteYouthIds: bigint[] = [];
  const remainingCriticalNeeds: AiPositionRecruitmentNeed[] = [];

  for (const need of shortagePlan.needs) {
    if (youthCount <= minYouthSize) {
      if (need.isCriticalFloor) remainingCriticalNeeds.push(need);
      continue;
    }

    const canTakeGk = youthGkCount > minYouthGk;
    // Try exact position match first; if non-GK critical shortage and no exact match, allow any outfield youth
    let picked = availableYouth.find(
      (y) =>
        !promotedSet.has(y.id) &&
        y.positionCategory === need.category &&
        (y.positionCategory !== 'GK' || canTakeGk),
    );
    if (!picked && need.category !== 'GK' && need.isCriticalFloor) {
      picked = availableYouth.find(
        (y) => !promotedSet.has(y.id) && y.positionCategory !== 'GK',
      );
    }

    if (picked) {
      promotedSet.add(picked.id);
      promoteYouthIds.push(picked.id);
      youthCount--;
      if (picked.positionCategory === 'GK') youthGkCount--;
    } else if (need.isCriticalFloor) {
      remainingCriticalNeeds.push(need);
    }
  }

  return { promoteYouthIds, remainingCriticalNeeds };
}
