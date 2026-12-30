import { PlayStyle } from '@/common/player-play-styles';
import { calculatePlayerWageValuation } from '@/common/wage-valuation';
import { coachPositionPresets, CoachPresetSlot } from '../tactics/coach-tactic-preset';
import { recruitmentNeeds } from '../scouting/scouting.rules';
import {
  ELITE_AI_MAX_YOUTH_AGE,
  ELITE_AI_MIN_YOUTH_POTENTIAL,
  estimateDistressReferenceValue,
  getAiProfileConfig,
  getAiTierConfig,
  normalizeAiClubProfile,
  normalizeClubTier,
  pickStaggeredPlayerRenewalSeasons,
} from './ai-club-maintenance.rules';

/** Runs every 30 minutes during open transfer windows. */
export const AI_MARKET_SHOPPING_CRON = '0 */30 * * * *';

/** Number of financially healthy AI clubs checked per 30-minute tick. */
export const AI_MARKET_SHOPPING_CLUBS_PER_TICK = 10;

/** Max concurrent PENDING paid transfer offers an AI club can hold at once. */
export const AI_MARKET_SHOPPING_MAX_PENDING_OFFERS = 2;

/** Max concurrent PENDING paid transfer offers for an ELITE AI club. */
export const ELITE_AI_MARKET_SHOPPING_MAX_PENDING_OFFERS = 4;

/** Minimum spendable budget above tier cash reserve required to enter the paid transfer market. */
export const AI_MARKET_SHOPPING_MIN_BUDGET = 250_000;

/** Max age for AI paid transfer targets. */
export const AI_MARKET_SHOPPING_MAX_AGE = 32;

const TIER_SHOPPING_OVR_MAX: Readonly<Record<1 | 2 | 3 | 4, number>> = {
  1: 88,
  2: 72,
  3: 66,
  4: 60,
};

export interface AiShoppingTargetNeed {
  position: string;
  deficit: number;
  minOvr: number;
  maxOvr: number;
  roleCodes: string[];
  styleIds: number[];
}

export interface AiShoppingCandidate {
  id: bigint;
  clubId: bigint;
  clubCountryId: bigint | null;
  nationalityId: bigint;
  age: number;
  ovr: number;
  potential: number;
  reputation: number;
  marketValue: number;
  isTransferListed: boolean;
  askingPrice: number | null;
  primaryStyleId: number | null;
  secondaryStyleId: number | null;
  greed: number;
}

/**
 * Computes spendable transfer budget for an unowned AI club without risking financial distress.
 * Keeps 100% of `tierConfig.minCashReserve` untouched and allocates up to 65% of surplus cash.
 */
export function computeAiSpendableTransferBudget(
  balanceCash: number,
  clubTier: number | null | undefined,
  aiProfile?: string | null,
): number {
  const safeBalance = Number(balanceCash);
  if (!Number.isFinite(safeBalance)) return 0;
  const minReserve = getAiTierConfig(clubTier).minCashReserve;
  const surplus = safeBalance - minReserve;
  if (surplus <= 0) return 0;
  const spendRatio = getAiProfileConfig(aiProfile).marketSpendRatio;
  return Math.floor(surplus * spendRatio);
}

/**
 * Prioritizes financially healthy ELITE & SELLING_CLUB AI clubs first, then randomly samples STANDARD AI clubs.
 */
export function sampleHealthyAiClubsWithPriority<T extends { ai_profile?: string | null }>(
  eligibleClubs: T[],
  limit: number = AI_MARKET_SHOPPING_CLUBS_PER_TICK,
  random: () => number = Math.random,
): T[] {
  const priorityClubs = eligibleClubs.filter((c) => {
    const p = normalizeAiClubProfile(c.ai_profile);
    return p === 'ELITE' || p === 'SELLING_CLUB';
  });
  const standardClubs = eligibleClubs.filter((c) => normalizeAiClubProfile(c.ai_profile) === 'STANDARD');
  const prioritySample = sampleHealthyAiClubs(priorityClubs, Math.min(priorityClubs.length, Math.max(limit, 10)), random);
  const remainingSlots = Math.max(0, limit - Math.min(prioritySample.length, Math.floor(limit / 2)));
  const standardSample = sampleHealthyAiClubs(standardClubs, remainingSlots, random);
  return [...prioritySample, ...standardSample];
}

/**
 * Randomly selects up to `limit` clubs from the eligible financially healthy pool
 * using a partial Fisher-Yates shuffle so all healthy clubs rotate across 30-minute ticks.
 */
export function sampleHealthyAiClubs<T>(
  eligibleClubs: T[],
  limit: number = AI_MARKET_SHOPPING_CLUBS_PER_TICK,
  random: () => number = Math.random,
): T[] {
  const copy = [...eligibleClubs];
  const take = Math.min(Math.max(0, limit), copy.length);
  for (let i = 0; i < take; i++) {
    const roll = Math.min(0.999999, Math.max(0, random()));
    const j = i + Math.floor(roll * (copy.length - i));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy.slice(0, take);
}

/**
 * Mirrors the Scouting screen (`ScoutingService.recommendations`) to determine exact
 * position & play-style targets based on the club's Head Coach formation and tactical style.
 *
 * - Primary: positions with depth deficit (`available < starters * 2`) from `recruitmentNeeds`.
 * - Fallback (when squad already has 2x depth everywhere): weakest starter position in the formation
 *   so wealthy AI clubs can still upgrade their starting XI.
 */
export function buildCoachDrivenShoppingNeeds(
  slots: Array<CoachPresetSlot & { positions: { code: string } }>,
  roster: Array<{ ovr: number; player_positions: Array<{ is_preferred: boolean; positions: { code: string } }> }>,
  tacticalStyle: string | null | undefined,
  playStylesCatalog: PlayStyle[],
  clubTier: number | null | undefined,
  pendingPositions: ReadonlySet<string> = new Set(),
  aiProfile?: string | null,
): AiShoppingTargetNeed[] {
  if (!slots.length) return [];

  const tier = normalizeClubTier(clubTier);
  const tierCfg = getAiTierConfig(tier);
  const presets = coachPositionPresets(slots, tacticalStyle || 'BALANCED');
  const styleIdByCode = new Map<string, number>(
    playStylesCatalog.map((s) => [s.code.toUpperCase(), s.id]),
  );

  const rolesByPos = new Map<string, string[]>();
  slots.forEach((slot, idx) => {
    const posCode = slot.positions.code;
    const preset = presets[idx];
    if (!preset) return;
    const list = rolesByPos.get(posCode) ?? [];
    if (!list.includes(preset.role)) list.push(preset.role);
    rolesByPos.set(posCode, list);
  });

  const toStyleIds = (roleCodes: string[]): number[] =>
    roleCodes
      .map((code) => styleIdByCode.get(code.toUpperCase()))
      .filter((id): id is number => typeof id === 'number' && id > 0);

  const squadAvgOvr = roster.length
    ? Math.round(roster.reduce((sum, p) => sum + (Number(p.ovr) || 50), 0) / roster.length)
    : tierCfg.targetOvrMin;
  const maxOvr =
    normalizeAiClubProfile(aiProfile) === 'ELITE' && tier === 1
      ? 95
      : TIER_SHOPPING_OVR_MAX[tier];

  const rawNeeds = recruitmentNeeds(slots, roster);
  if (rawNeeds.length > 0) {
    const mapped = rawNeeds
      .filter((need) => !pendingPositions.has(need.position))
      .map((need) => {
        const roleCodes = rolesByPos.get(need.position) ?? [];
        return {
          position: need.position,
          deficit: need.deficit,
          minOvr: Math.max(tierCfg.targetOvrMin - 2, Math.min(maxOvr - 2, need.minOvr - 2)),
          maxOvr,
          roleCodes,
          styleIds: toStyleIds(roleCodes),
        };
      });
    if (mapped.length > 0) return mapped;
  }

  // No depth deficit: find weakest starter position in the formation for a targeted upgrade
  const bestOvrByPos = new Map<string, number>();
  for (const slot of slots) {
    const posCode = slot.positions.code;
    if (bestOvrByPos.has(posCode)) continue;
    let best = 0;
    for (const p of roster) {
      if (p.player_positions.some((pp) => pp.positions.code === posCode)) {
        if (p.ovr > best) best = p.ovr;
      }
    }
    bestOvrByPos.set(posCode, best);
  }

  return [...bestOvrByPos.entries()]
    .filter(([pos]) => !pendingPositions.has(pos))
    .sort((a, b) => a[1] - b[1])
    .slice(0, 2)
    .map(([position, currentBest]) => {
      const roleCodes = rolesByPos.get(position) ?? [];
      return {
        position,
        deficit: 0,
        minOvr: Math.max(tierCfg.targetOvrMin, Math.min(maxOvr - 1, Math.max(currentBest + 1, squadAvgOvr))),
        maxOvr,
        roleCodes,
        styleIds: toStyleIds(roleCodes),
      };
    });
}

/**
 * Computes realistic transfer fee for an AI shopping bid:
 * - Transfer-listed with asking_price: offers asking_price (returns null if unaffordable).
 * - Unlisted scouted target: offers 95%–112% of market value (returns null if unaffordable).
 */
export function computeAiShoppingOfferAmount(
  candidate: AiShoppingCandidate,
  spendableBudget: number,
  random: () => number = Math.random,
): number | null {
  if (spendableBudget < AI_MARKET_SHOPPING_MIN_BUDGET) return null;

  if (candidate.isTransferListed && candidate.askingPrice != null && candidate.askingPrice > 0) {
    const asking = Math.round(candidate.askingPrice);
    return asking <= spendableBudget ? asking : null;
  }

  const refValue = estimateDistressReferenceValue(candidate.marketValue, candidate.ovr);
  const roll = Math.min(0.999999, Math.max(0, random()));
  const multiplier = 0.95 + roll * 0.17;
  const offerAmount = Math.max(100_000, Math.round((refValue * multiplier) / 10_000) * 10_000);
  if (offerAmount > spendableBudget) return null;
  return offerAmount;
}

/**
 * Picks the best affordable candidate matching position + coach play style.
 * Prefers primary play-style match, transfer-listed bargains, higher OVR/upside, and domestic players.
 */
export function selectAiShoppingCandidate(
  candidates: AiShoppingCandidate[],
  need: AiShoppingTargetNeed,
  clubCountryId: bigint,
  spendableBudget: number,
  excludedPlayerIds: ReadonlySet<bigint>,
  random: () => number = Math.random,
): { candidate: AiShoppingCandidate; offerAmount: number } | null {
  const styleSet = new Set<number>(need.styleIds);

  let best: { candidate: AiShoppingCandidate; offerAmount: number; score: number } | null = null;

  for (const candidate of candidates) {
    if (excludedPlayerIds.has(candidate.id)) continue;
    if (candidate.ovr < need.minOvr || candidate.ovr > need.maxOvr) continue;

    // Require play-style fit when coach specifies preferred roles for this position
    const matchesPrimary = candidate.primaryStyleId != null && styleSet.has(candidate.primaryStyleId);
    const matchesSecondary =
      candidate.secondaryStyleId != null && styleSet.has(candidate.secondaryStyleId);
    if (styleSet.size > 0 && !matchesPrimary && !matchesSecondary) continue;

    const offerAmount = computeAiShoppingOfferAmount(candidate, spendableBudget, random);
    if (offerAmount == null) continue;

    const styleBonus = matchesPrimary ? 10 : matchesSecondary ? 5 : 0;
    const listedBonus = candidate.isTransferListed ? 8 : 0;
    const potentialBonus = candidate.age <= 24 ? Math.max(0, candidate.potential - candidate.ovr) * 0.35 : 0;
    const domesticBonus = candidate.nationalityId === clubCountryId ? 4 : 0;
    const agePenalty = candidate.age >= 30 ? (candidate.age - 29) * 2 : 0;
    const score = candidate.ovr + styleBonus + listedBonus + potentialBonus + domesticBonus - agePenalty;

    if (!best || score > best.score) {
      best = { candidate, offerAmount, score };
    }
  }

  return best ? { candidate: best.candidate, offerAmount: best.offerAmount } : null;
}

export function buildAiShoppingWageAndYears(
  candidate: AiShoppingCandidate,
  clubTier: number | null | undefined,
  isGoalkeeper: boolean,
  random: () => number = Math.random,
  dbValuation?: { recommendedWage: number; minAcceptableWage: number } | null,
): { proposedWage: number; contractYears: number } {
  const tier = normalizeClubTier(clubTier);
  const valuation = calculatePlayerWageValuation({
    ovr: candidate.ovr,
    potential: candidate.potential,
    age: candidate.age,
    reputation: candidate.reputation,
    isFreeAgent: false,
    isRenewal: false,
    isYouthSquad: false,
    isGoalkeeper,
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
  const proposedWage = Math.max(
    floorWage,
    Math.round((baseRecommended * (0.98 + roll * 0.14)) / 50) * 50,
  );
  const contractYears = pickStaggeredPlayerRenewalSeasons(candidate.age, random);
  return { proposedWage, contractYears };
}

/**
 * Picks the best affordable high-potential youth player (age <= 20, potential >= minPotential)
 * for ELITE or SELLING_CLUB mandatory seasonal youth signing quotas.
 */
export function selectEliteYouthShoppingCandidate(
  candidates: AiShoppingCandidate[],
  clubCountryId: bigint,
  spendableBudget: number,
  excludedPlayerIds: ReadonlySet<bigint>,
  random: () => number = Math.random,
  minPotential: number = ELITE_AI_MIN_YOUTH_POTENTIAL,
): { candidate: AiShoppingCandidate; offerAmount: number } | null {
  let best: { candidate: AiShoppingCandidate; offerAmount: number; score: number } | null = null;
  for (const candidate of candidates) {
    if (excludedPlayerIds.has(candidate.id)) continue;
    if (candidate.age > ELITE_AI_MAX_YOUTH_AGE) continue;
    if (candidate.potential < minPotential) continue;

    const offerAmount = computeAiShoppingOfferAmount(candidate, spendableBudget, random);
    if (offerAmount == null) continue;

    const listedBonus = candidate.isTransferListed ? 6 : 0;
    const domesticBonus = candidate.nationalityId === clubCountryId ? 3 : 0;
    const score = candidate.potential * 1.5 + candidate.ovr * 0.5 + listedBonus + domesticBonus - candidate.age;
    if (!best || score > best.score) {
      best = { candidate, offerAmount, score };
    }
  }
  return best ? { candidate: best.candidate, offerAmount: best.offerAmount } : null;
}
