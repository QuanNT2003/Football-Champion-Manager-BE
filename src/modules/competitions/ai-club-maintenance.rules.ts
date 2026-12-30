import {
  players_preferred_foot,
  staff_coaching_license,
  staff_contracts_role,
  staff_contracts_squad_type,
  staff_staff_type,
} from '@prisma/client';
import { calculatePlayerWageValuation, calculateStaffWageValuation } from '@/common/wage-valuation';
import { NameGenerator } from '@/common/utils/name-generator';
import { AvatarGenerator } from '@/common/utils/avatar-generator';
import {
  defaultStyleForPosition,
  PlayStyle,
  PLAYER_TACTIC_HABITS,
  PlayerTacticsCreateData,
} from '@/common/player-play-styles';
import { academyRules, AcademyProfile, generateCandidate } from '../academy/academy.rules';
import {
  clampAcademyLevel,
  FIRST_TEAM_SQUAD_LIMIT,
  isYouthSquadType,
  youthSquadLimit,
} from '../players/squad-limits';
import { calculateDynamicOvr } from '../players/players.service';

export const PLAYER_RETIREMENT_MIN_AGE = 34;
export const PLAYER_FORCED_RETIREMENT_AGE = 40;
export const MAX_MARKET_PLAYER_AGE = 40;

export const STAFF_RETIREMENT_MIN_AGE = 65;
export const STAFF_FORCED_RETIREMENT_AGE = 70;
export const MAX_MARKET_STAFF_AGE = 70;

export type AiClubProfile = 'STANDARD' | 'ELITE' | 'SELLING_CLUB';

export type AiDailyTrainingMode = 'NONE' | 'ALL' | 'YOUTH_AND_U23';

export interface AiProfileConfig {
  profile: AiClubProfile;
  minFirstTeamSize: number;
  targetFirstTeamSize: number;
  seasonalBudgetGrant: number;
  cashCap: number;
  marketSpendRatio: number;
  maxPendingOffers: number;
  maxShoppingAge: number;
  seasonalYouthQuota: number;
  minYouthPotential: number;
  dailyTrainingMode: AiDailyTrainingMode;
  dailyTrainingFirstTeamMaxAge: number | null;
  strictEliteSacking: boolean;
  preserveListingsOnDistressRefresh: boolean;
  sellingClubProfitAcceptRatio: number | null;
  matchEngineAttributeBonus: number;
}

export function normalizeAiClubProfile(profile?: string | null): AiClubProfile {
  const upper = String(profile || '').trim().toUpperCase();
  if (upper === 'ELITE') return 'ELITE';
  if (upper === 'SELLING_CLUB') return 'SELLING_CLUB';
  return 'STANDARD';
}

export const AI_MIN_FIRST_TEAM_SIZE = 20;
export const AI_TARGET_FIRST_TEAM_SIZE = 23;
export const ELITE_AI_MIN_FIRST_TEAM_SIZE = 25;
export const ELITE_AI_TARGET_FIRST_TEAM_SIZE = 26;
export const SELLING_CLUB_MIN_FIRST_TEAM_SIZE = 22;
export const SELLING_CLUB_TARGET_FIRST_TEAM_SIZE = 23;
export const AI_MIN_FIRST_TEAM_GK = 2;

export const ELITE_AI_SEASONAL_BUDGET_GRANT = 100_000_000;
export const ELITE_AI_CASH_CAP = 500_000_000;

export const ELITE_AI_SELLOFF_RATING_THRESHOLD = 6.3;
export const ELITE_AI_SELLOFF_MIN_APPEARANCES_FOR_RATING = 5;
export const ELITE_AI_SELLOFF_LOW_APPEARANCES_THRESHOLD = 6;

export const ELITE_AI_MIN_YOUTH_POTENTIAL = 78;
export const ELITE_AI_MAX_YOUTH_AGE = 20;

export const SELLING_CLUB_MAX_SHOPPING_AGE = 22;
export const SELLING_CLUB_MIN_YOUTH_POTENTIAL = 75;
export const SELLING_CLUB_SEASONAL_YOUTH_QUOTA = 2;
export const SELLING_CLUB_FIRST_TEAM_TRAINING_MAX_AGE = 23;
export const SELLING_CLUB_PROFIT_ACCEPT_RATIO = 1.15;

export const AI_PROFILE_CONFIG: Readonly<Record<AiClubProfile, AiProfileConfig>> = {
  STANDARD: {
    profile: 'STANDARD',
    minFirstTeamSize: AI_MIN_FIRST_TEAM_SIZE,
    targetFirstTeamSize: AI_TARGET_FIRST_TEAM_SIZE,
    seasonalBudgetGrant: 0,
    cashCap: 0,
    marketSpendRatio: 0.65,
    maxPendingOffers: 2,
    maxShoppingAge: 32,
    seasonalYouthQuota: 0,
    minYouthPotential: 0,
    dailyTrainingMode: 'NONE',
    dailyTrainingFirstTeamMaxAge: null,
    strictEliteSacking: false,
    preserveListingsOnDistressRefresh: false,
    sellingClubProfitAcceptRatio: null,
    matchEngineAttributeBonus: 0,
  },
  ELITE: {
    profile: 'ELITE',
    minFirstTeamSize: ELITE_AI_MIN_FIRST_TEAM_SIZE,
    targetFirstTeamSize: ELITE_AI_TARGET_FIRST_TEAM_SIZE,
    seasonalBudgetGrant: ELITE_AI_SEASONAL_BUDGET_GRANT,
    cashCap: ELITE_AI_CASH_CAP,
    marketSpendRatio: 0.8,
    maxPendingOffers: 4,
    maxShoppingAge: 32,
    seasonalYouthQuota: 1,
    minYouthPotential: ELITE_AI_MIN_YOUTH_POTENTIAL,
    dailyTrainingMode: 'ALL',
    dailyTrainingFirstTeamMaxAge: null,
    strictEliteSacking: true,
    preserveListingsOnDistressRefresh: true,
    sellingClubProfitAcceptRatio: null,
    matchEngineAttributeBonus: 8,
  },
  SELLING_CLUB: {
    profile: 'SELLING_CLUB',
    minFirstTeamSize: SELLING_CLUB_MIN_FIRST_TEAM_SIZE,
    targetFirstTeamSize: SELLING_CLUB_TARGET_FIRST_TEAM_SIZE,
    seasonalBudgetGrant: 0,
    cashCap: 0,
    marketSpendRatio: 0.7,
    maxPendingOffers: 3,
    maxShoppingAge: SELLING_CLUB_MAX_SHOPPING_AGE,
    seasonalYouthQuota: SELLING_CLUB_SEASONAL_YOUTH_QUOTA,
    minYouthPotential: SELLING_CLUB_MIN_YOUTH_POTENTIAL,
    dailyTrainingMode: 'YOUTH_AND_U23',
    dailyTrainingFirstTeamMaxAge: SELLING_CLUB_FIRST_TEAM_TRAINING_MAX_AGE,
    strictEliteSacking: false,
    preserveListingsOnDistressRefresh: true,
    sellingClubProfitAcceptRatio: SELLING_CLUB_PROFIT_ACCEPT_RATIO,
    matchEngineAttributeBonus: 0,
  },
};

export function getAiProfileConfig(aiProfile?: string | null): AiProfileConfig {
  return AI_PROFILE_CONFIG[normalizeAiClubProfile(aiProfile)];
}

export function getAiFirstTeamSizeThresholds(aiProfile?: string | null): {
  minFirstTeamSize: number;
  targetFirstTeamSize: number;
} {
  const cfg = getAiProfileConfig(aiProfile);
  return {
    minFirstTeamSize: cfg.minFirstTeamSize,
    targetFirstTeamSize: cfg.targetFirstTeamSize,
  };
}

export const AI_MIN_YOUTH_SIZE = 17;
export const AI_TARGET_YOUTH_SIZE = 20;
export const AI_MIN_YOUTH_GK = 2;

export const AI_YOUTH_GRADUATION_AGE = 22;
export const AI_NATURAL_CHURN_RATE = 0.1;

export interface AiBaselineStaffRoleSpec {
  role: staff_contracts_role;
  squadType: staff_contracts_squad_type;
  staffType: staff_staff_type;
}

export const AI_BASELINE_STAFF_ROLES: readonly AiBaselineStaffRoleSpec[] = [
  { role: 'HEAD_COACH', squadType: 'FIRST_TEAM', staffType: 'COACH' },
  { role: 'ASSISTANT_COACH', squadType: 'FIRST_TEAM', staffType: 'COACH' },
  { role: 'FITNESS_COACH', squadType: 'FIRST_TEAM', staffType: 'COACH' },
  { role: 'GOALKEEPING_COACH', squadType: 'FIRST_TEAM', staffType: 'COACH' },
  { role: 'PHYSIO', squadType: 'FIRST_TEAM', staffType: 'PHYSIO' },
  { role: 'HEAD_COACH_YOUTH', squadType: 'YOUTH_U21', staffType: 'COACH' },
  { role: 'ASSISTANT_COACH_YOUTH', squadType: 'YOUTH_U21', staffType: 'COACH' },
];

export const AI_TOP_TIER_EXTRA_STAFF_ROLES: readonly AiBaselineStaffRoleSpec[] = [
  { role: 'SCOUT', squadType: 'FIRST_TEAM', staffType: 'SCOUT' },
];

export const AI_SELLING_CLUB_EXTRA_STAFF_ROLES: readonly AiBaselineStaffRoleSpec[] = [
  { role: 'YOUTH_DIRECTOR', squadType: 'FIRST_TEAM', staffType: 'DIRECTOR' },
  { role: 'SCOUT_DIRECTOR', squadType: 'FIRST_TEAM', staffType: 'DIRECTOR' },
];

export const AI_DIRECTOR_STAFF_ROLES: readonly AiBaselineStaffRoleSpec[] = [
  ...AI_SELLING_CLUB_EXTRA_STAFF_ROLES,
  { role: 'PHYSIO_DIRECTOR', squadType: 'FIRST_TEAM', staffType: 'DIRECTOR' },
  { role: 'FINANCIAL_DIRECTOR', squadType: 'FIRST_TEAM', staffType: 'DIRECTOR' },
];

export const AI_ALL_MANAGED_STAFF_ROLES: readonly AiBaselineStaffRoleSpec[] = [
  ...AI_BASELINE_STAFF_ROLES,
  ...AI_TOP_TIER_EXTRA_STAFF_ROLES,
];

export const AI_SELLING_CLUB_MANAGED_STAFF_ROLES: readonly AiBaselineStaffRoleSpec[] = [
  ...AI_ALL_MANAGED_STAFF_ROLES,
  ...AI_SELLING_CLUB_EXTRA_STAFF_ROLES,
];

export const AI_ELITE_MANAGED_STAFF_ROLES: readonly AiBaselineStaffRoleSpec[] = [
  ...AI_ALL_MANAGED_STAFF_ROLES,
  ...AI_DIRECTOR_STAFF_ROLES,
];

/**
 * Returns required AI staff roles:
 * - ELITE AI: all 12 roles (7 baseline + SCOUT + 4 Directors).
 * - SELLING_CLUB AI: 10 roles (7 baseline + SCOUT + YOUTH_DIRECTOR + SCOUT_DIRECTOR).
 * - STANDARD AI: Tier 1–2: 7 baseline + SCOUT (8); Tier 3–4: 7 baseline.
 */
export function getAiRequiredStaffRoles(
  clubTier?: number | null,
  aiProfile?: string | null,
): readonly AiBaselineStaffRoleSpec[] {
  const profile = normalizeAiClubProfile(aiProfile);
  if (profile === 'ELITE') {
    return AI_ELITE_MANAGED_STAFF_ROLES;
  }
  if (profile === 'SELLING_CLUB') {
    return AI_SELLING_CLUB_MANAGED_STAFF_ROLES;
  }
  const tier = normalizeClubTier(clubTier);
  return tier <= 2 ? AI_ALL_MANAGED_STAFF_ROLES : AI_BASELINE_STAFF_ROLES;
}

export function staffTypeForRole(role: staff_contracts_role): staff_staff_type {
  if (role === 'PHYSIO') return 'PHYSIO';
  if (role === 'SCOUT') return 'SCOUT';
  if (role.endsWith('_DIRECTOR')) return 'DIRECTOR';
  return 'COACH';
}

export const AI_COACH_TACTICAL_STYLES = [
  'BALANCED',
  'CONTROL_POSSESSION',
  'DIRECT_ATTACK',
  'FLUID_COUNTER',
  'GEGENPRESSING',
  'PARK_THE_BUS',
  'TIKI_TAKA',
  'VERTICAL_TIKI_TAKA',
] as const;

export interface AiTierConfig {
  tier: 1 | 2 | 3 | 4;
  /** Max OVR an AI club at this tier can auto-renew; null means uncapped (Tier 1). */
  autoRenewOvrCeiling: number | null;
  targetOvrMin: number;
  targetOvrMax: number;
  minFreeAgentOvr: number;
  maxFreeAgentOvr: number;
  coachOvrMin: number;
  coachOvrMax: number;
  coachReputationMin: number;
  coachReputationMax: number;
  coachLicenses: readonly staff_coaching_license[];
  minCashReserve: number;
  sponsorCount: number;
  sponsorCap: number;
}

export const AI_TIER_CONFIG: Readonly<Record<1 | 2 | 3 | 4, AiTierConfig>> = {
  1: {
    tier: 1,
    autoRenewOvrCeiling: null,
    targetOvrMin: 54,
    targetOvrMax: 65,
    minFreeAgentOvr: 50,
    maxFreeAgentOvr: 82,
    coachOvrMin: 56,
    coachOvrMax: 72,
    coachReputationMin: 3500,
    coachReputationMax: 7200,
    coachLicenses: ['PRO', 'A', 'B'],
    minCashReserve: 5_000_000,
    sponsorCount: 2,
    sponsorCap: 8_000_000,
  },
  2: {
    tier: 2,
    autoRenewOvrCeiling: 68,
    targetOvrMin: 50,
    targetOvrMax: 61,
    minFreeAgentOvr: 47,
    maxFreeAgentOvr: 67,
    coachOvrMin: 52,
    coachOvrMax: 66,
    coachReputationMin: 2400,
    coachReputationMax: 5200,
    coachLicenses: ['A', 'B', 'C'],
    minCashReserve: 3_000_000,
    sponsorCount: 2,
    sponsorCap: 5_000_000,
  },
  3: {
    tier: 3,
    autoRenewOvrCeiling: 63,
    targetOvrMin: 47,
    targetOvrMax: 58,
    minFreeAgentOvr: 44,
    maxFreeAgentOvr: 62,
    coachOvrMin: 48,
    coachOvrMax: 60,
    coachReputationMin: 1600,
    coachReputationMax: 3800,
    coachLicenses: ['B', 'C', 'D'],
    minCashReserve: 1_500_000,
    sponsorCount: 2,
    sponsorCap: 3_000_000,
  },
  4: {
    tier: 4,
    autoRenewOvrCeiling: 57,
    targetOvrMin: 44,
    targetOvrMax: 54,
    minFreeAgentOvr: 40,
    maxFreeAgentOvr: 56,
    coachOvrMin: 44,
    coachOvrMax: 56,
    coachReputationMin: 1000,
    coachReputationMax: 2800,
    coachLicenses: ['C', 'D', 'E'],
    minCashReserve: 800_000,
    sponsorCount: 2,
    sponsorCap: 2_000_000,
  },
};

const PLAYER_ATTR_KEYS = [
  'pac', 'acc', 'sta', 'str', 'agi', 'bal', 'jum', 'fin', 'lsh', 'hea',
  'dri', 'fir', 'pas', 'cro', 'tec', 'tac', 'mar', 'vis', 'dec', 'cmp',
  'pos', 'otb', 'wor', 'gk_ref', 'gk_han', 'gk_aer', 'gk_ooo', 'gk_kic',
] as const;

const MENTALITY_KEYS = [
  'professionalism', 'determination', 'complacency', 'leadership', 'temperament',
  'pressure_handling', 'greed', 'ambition', 'loyalty', 'adaptability', 'injury_proneness',
] as const;

const STAFF_ATTR_KEYS = [
  'attacking', 'defending', 'tactical', 'technical', 'fitness', 'gk_stopping',
  'youth_dev', 'man_management', 'motivating', 'discipline', 'determination',
  'adaptability', 'judge_ability', 'judge_potential', 'tac_knowledge',
  'scout_network', 'physiotherapy', 'sports_science', 'injury_prevent', 'rehabilitation',
] as const;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function randomInt(min: number, max: number, random: () => number): number {
  if (max <= min) return min;
  return min + Math.floor(clamp(random(), 0, 0.9999999) * (max - min + 1));
}

export function normalizeClubTier(tier?: number | null): 1 | 2 | 3 | 4 {
  const parsed = Math.trunc(Number(tier));
  if (parsed === 1) return 1;
  if (parsed === 2) return 2;
  if (parsed === 3) return 3;
  return 4;
}

export function getAiTierConfig(tier?: number | null): AiTierConfig {
  return AI_TIER_CONFIG[normalizeClubTier(tier)];
}

/**
 * Computes the maximum player OVR an unowned/AI club in the given tier can auto-renew.
 * - Tier 1: null (no OVR ceiling).
 * - Tier 2: 68 base, Tier 3: 63 base, Tier 4: 57 base.
 * - Modulated by player mentality (loyalty grants grace, ambition lowers ceiling), clamped to [-3, +3].
 */
export function tierAutoRenewalOvrCeiling(
  tier?: number | null,
  mentality?: { loyalty?: number | null; ambition?: number | null } | null,
): number | null {
  const baseCeiling = getAiTierConfig(tier).autoRenewOvrCeiling;
  if (baseCeiling === null) return null;

  const loyalty = Number(mentality?.loyalty ?? 50);
  const ambition = Number(mentality?.ambition ?? 50);

  let adjustment = 0;
  if (Number.isFinite(loyalty)) {
    if (loyalty >= 80) adjustment += 2;
    else if (loyalty <= 25) adjustment -= 1;
  }
  if (Number.isFinite(ambition)) {
    if (ambition >= 75) adjustment -= 2;
    else if (ambition <= 30) adjustment += 1;
  }
  adjustment = clamp(adjustment, -3, 3);
  return baseCeiling + adjustment;
}

export interface PlayerRetirementOptions {
  professionalism?: number | null;
  injuryProneness?: number | null;
  isGoalkeeper?: boolean;
  ovr?: number | null;
}

const PLAYER_BASE_RETIREMENT_CHANCE: Readonly<Record<number, number>> = {
  34: 0.1,
  35: 0.2,
  36: 0.35,
  37: 0.5,
  38: 0.68,
  39: 0.85,
};

const STAFF_BASE_RETIREMENT_CHANCE: Readonly<Record<number, number>> = {
  65: 0.15,
  66: 0.28,
  67: 0.45,
  68: 0.65,
  69: 0.85,
};

export function playerRetirementChance(
  age: number,
  options?: number | PlayerRetirementOptions | null,
): number {
  if (!Number.isFinite(age) || age < PLAYER_RETIREMENT_MIN_AGE) return 0;
  if (age >= PLAYER_FORCED_RETIREMENT_AGE) return 1;

  const opts: PlayerRetirementOptions =
    typeof options === 'number' ? { professionalism: options } : (options ?? {});
  const roundedAge = Math.trunc(age);
  const baseChance = PLAYER_BASE_RETIREMENT_CHANCE[roundedAge] ?? 0.85;

  const prof = Number(opts.professionalism ?? 50);
  const profMod = Number.isFinite(prof)
    ? prof >= 85
      ? -0.1
      : prof >= 70
        ? -0.04
        : prof <= 35
          ? 0.1
          : 0
    : 0;

  const injury = Number(opts.injuryProneness ?? 50);
  const injuryMod = Number.isFinite(injury) && injury >= 75 ? 0.1 : 0;

  const gkMod = opts.isGoalkeeper && roundedAge <= 38 ? -0.1 : 0;
  const lowOvrMod = typeof opts.ovr === 'number' && opts.ovr < 48 ? 0.05 : 0;

  return clamp(baseChance + profMod + injuryMod + gkMod + lowOvrMod, 0.03, 0.95);
}

export function shouldPlayerRetire(
  age: number,
  options?: number | PlayerRetirementOptions | null,
  random: () => number = Math.random,
): boolean {
  const chance = playerRetirementChance(age, options);
  if (chance <= 0) return false;
  if (chance >= 1) return true;
  return random() < chance;
}

export function staffRetirementChance(age: number): number {
  if (!Number.isFinite(age) || age < STAFF_RETIREMENT_MIN_AGE) return 0;
  if (age >= STAFF_FORCED_RETIREMENT_AGE) return 1;
  return STAFF_BASE_RETIREMENT_CHANCE[Math.trunc(age)] ?? 0.85;
}

export function shouldStaffRetire(age: number, random: () => number = Math.random): boolean {
  const chance = staffRetirementChance(age);
  if (chance <= 0) return false;
  if (chance >= 1) return true;
  return random() < chance;
}

export function isPlayerRetired(player: {
  is_retired?: boolean | null;
  age?: number | null;
  hasRetiredContract?: boolean;
  player_contracts?: Array<{ status?: string | null }>;
}): boolean {
  if (player.is_retired) return true;
  if (player.hasRetiredContract) return true;
  if (Array.isArray(player.player_contracts) && player.player_contracts.some((c) => c.status === 'RETIRED')) {
    return true;
  }
  return typeof player.age === 'number' && Number.isFinite(player.age) && player.age > MAX_MARKET_PLAYER_AGE;
}

export function isStaffRetired(staff: {
  is_retired?: boolean | null;
  age?: number | null;
  hasRetiredContract?: boolean;
  staff_contracts?: Array<{ status?: string | null }>;
}): boolean {
  if (staff.is_retired) return true;
  if (staff.hasRetiredContract) return true;
  if (Array.isArray(staff.staff_contracts) && staff.staff_contracts.some((c) => c.status === 'RETIRED')) {
    return true;
  }
  return typeof staff.age === 'number' && Number.isFinite(staff.age) && staff.age > MAX_MARKET_STAFF_AGE;
}

/** Staggers AI renewal lengths across 1..4 seasons to avoid synchronized mass-expiry cliffs. */
export function pickStaggeredPlayerRenewalSeasons(
  age: number,
  random: () => number = Math.random,
): number {
  const roll = clamp(random(), 0, 0.9999999);
  if (age >= 33) return 1;
  if (age >= 31) return roll < 0.6 ? 1 : 2;
  if (age >= 26) {
    if (roll < 0.45) return 2;
    if (roll < 0.85) return 3;
    return 4;
  }
  // Younger players (< 26): mostly 2..4 seasons
  if (roll < 0.25) return 2;
  if (roll < 0.65) return 3;
  return 4;
}

export function pickStaggeredStaffRenewalSeasons(
  age: number,
  random: () => number = Math.random,
): number {
  const roll = clamp(random(), 0, 0.9999999);
  if (age >= 64) return 1;
  if (age >= 61) return roll < 0.55 ? 1 : 2;
  if (roll < 0.34) return 2;
  if (roll < 0.72) return 3;
  return 4;
}

export interface AiExpiringPlayerCandidate {
  contractId: bigint;
  playerId: bigint;
  clubId: bigint;
  age: number;
  ovr: number;
  potential: number;
  reputation: number;
  squadType: string | null;
  isGoalkeeper: boolean;
  currentSalary: number;
  currentEndSeasonId: bigint;
  currentEndDate: Date | null;
  squadRole: string;
  mentality?: {
    loyalty?: number | null;
    ambition?: number | null;
    greed?: number | null;
  } | null;
}

export type AiRenewalDecisionReason =
  | 'RETAINED'
  | 'FLOOR_NEEDED'
  | 'OUTGREW_TIER'
  | 'SQUAD_OVER_CAP'
  | 'AGING_TURNOVER'
  | 'NATURAL_CHURN';

export interface AiPlayerRenewalDecision {
  candidate: AiExpiringPlayerCandidate;
  renew: boolean;
  reason: AiRenewalDecisionReason;
  additionalSeasons?: number;
  newSalary?: number;
}

export interface AiSquadRetainedSnapshot {
  firstTeamCount: number;
  firstTeamGkCount: number;
  youthCount: number;
  youthGkCount: number;
}

/**
 * Evaluates all expiring contracts for one unowned/AI club.
 * Guarantees:
 * - Players whose OVR exceeds the club's current competition tier ceiling ALWAYS refuse auto-renewal
 *   and enter Free Agency (`OUTGREW_TIER`), regardless of squad count.
 * - Squad hard caps (First Team 28, Youth 20 + academyLevel) are never exceeded.
 * - Priority goes to higher OVR players (and GKs when short on GKs) so the club retains its best eligible talent.
 */
export function planAiClubExpiringPlayerDecisions(
  clubTier: number | null | undefined,
  academyLevel: number | null | undefined,
  retainedSquad: AiSquadRetainedSnapshot,
  expiringPlayers: AiExpiringPlayerCandidate[],
  random: () => number = Math.random,
  options?: { aiProfile?: string | null },
): {
  toRenew: AiPlayerRenewalDecision[];
  toRelease: AiPlayerRenewalDecision[];
} {
  const tierConfig = getAiTierConfig(clubTier);
  const youthLimit = youthSquadLimit(clampAcademyLevel(academyLevel));
  const { minFirstTeamSize } = getAiFirstTeamSizeThresholds(options?.aiProfile);

  let firstCount = Math.max(0, retainedSquad.firstTeamCount);
  let firstGk = Math.max(0, retainedSquad.firstTeamGkCount);
  let youthCount = Math.max(0, retainedSquad.youthCount);
  let youthGk = Math.max(0, retainedSquad.youthGkCount);

  const toRenew: AiPlayerRenewalDecision[] = [];
  const toRelease: AiPlayerRenewalDecision[] = [];

  // Process GKs first if short, then by OVR desc, potential desc, younger age asc.
  const sorted = [...expiringPlayers].sort((a, b) => {
    const aYouth = isYouthSquadType(a.squadType);
    const bYouth = isYouthSquadType(b.squadType);
    if (aYouth !== bYouth) return aYouth ? 1 : -1;
    if (b.ovr !== a.ovr) return b.ovr - a.ovr;
    if (b.potential !== a.potential) return b.potential - a.potential;
    return a.age - b.age;
  });

  // Track remaining eligible players in each bucket so we know when floor protection applies.
  const remainingEligible = {
    first: 0,
    firstGk: 0,
    youth: 0,
    youthGk: 0,
  };
  const ceilingByContract = new Map<bigint, number | null>();
  for (const candidate of sorted) {
    const ceiling = tierAutoRenewalOvrCeiling(tierConfig.tier, candidate.mentality);
    ceilingByContract.set(candidate.contractId, ceiling);
    const fitsTier = ceiling === null || candidate.ovr <= ceiling;
    if (!fitsTier) continue;
    if (isYouthSquadType(candidate.squadType)) {
      remainingEligible.youth++;
      if (candidate.isGoalkeeper) remainingEligible.youthGk++;
    } else {
      remainingEligible.first++;
      if (candidate.isGoalkeeper) remainingEligible.firstGk++;
    }
  }

  for (const candidate of sorted) {
    const isYouth = isYouthSquadType(candidate.squadType);
    const ceiling = ceilingByContract.get(candidate.contractId) ?? null;

    // 1. Strict Tier OVR Ceiling: high-OVR player refuses to renew at a low-tier club!
    if (ceiling !== null && candidate.ovr > ceiling) {
      toRelease.push({ candidate, renew: false, reason: 'OUTGREW_TIER' });
      continue;
    }

    if (isYouth) {
      remainingEligible.youth--;
      if (candidate.isGoalkeeper) remainingEligible.youthGk--;
    } else {
      remainingEligible.first--;
      if (candidate.isGoalkeeper) remainingEligible.firstGk--;
    }

    const currentCount = isYouth ? youthCount : firstCount;
    const currentGk = isYouth ? youthGk : firstGk;
    const cap = isYouth ? youthLimit : FIRST_TEAM_SQUAD_LIMIT;
    const minFloor = isYouth ? AI_MIN_YOUTH_SIZE : minFirstTeamSize;
    const minGk = isYouth ? AI_MIN_YOUTH_GK : AI_MIN_FIRST_TEAM_GK;
    const remTotal = isYouth ? remainingEligible.youth : remainingEligible.first;
    const remGk = isYouth ? remainingEligible.youthGk : remainingEligible.firstGk;

    // 2. Hard squad cap check
    if (currentCount >= cap) {
      toRelease.push({ candidate, renew: false, reason: 'SQUAD_OVER_CAP' });
      continue;
    }

    // 3. Floor protection: if releasing would leave us short of floor (even counting remaining eligible players)
    const needsForSizeFloor = currentCount + remTotal < minFloor;
    const needsForGkFloor = candidate.isGoalkeeper && currentGk + remGk < minGk;
    const mustKeepForFloor = (needsForSizeFloor || needsForGkFloor) && candidate.age < 36;

    let decisionReason: AiRenewalDecisionReason = 'RETAINED';
    let shouldRenew = true;

    if (mustKeepForFloor) {
      decisionReason = 'FLOOR_NEEDED';
      shouldRenew = true;
    } else {
      // 4. Aging non-star turnover
      const isAgingNonStar =
        candidate.age >= 34 ||
        (candidate.age >= 33 && candidate.ovr < tierConfig.targetOvrMin + 4);
      if (isAgingNonStar && random() < 0.6) {
        shouldRenew = false;
        decisionReason = 'AGING_TURNOVER';
      } else if (
        currentCount + remTotal >= minFloor &&
        (!candidate.isGoalkeeper || currentGk + remGk >= minGk) &&
        random() < AI_NATURAL_CHURN_RATE
      ) {
        // 5. Controlled ~10% natural market churn to keep Free Agent pool vibrant
        shouldRenew = false;
        decisionReason = 'NATURAL_CHURN';
      }
    }

    if (!shouldRenew) {
      toRelease.push({ candidate, renew: false, reason: decisionReason });
      continue;
    }

    const additionalSeasons = pickStaggeredPlayerRenewalSeasons(candidate.age, random);
    const valuation = calculatePlayerWageValuation({
      ovr: candidate.ovr,
      potential: candidate.potential,
      age: candidate.age,
      reputation: candidate.reputation,
      isRenewal: true,
      isYouthSquad: isYouth,
      isGoalkeeper: candidate.isGoalkeeper,
      currentContractSalary: candidate.currentSalary,
      previousTier: tierConfig.tier,
      greed: candidate.mentality?.greed ?? 50,
    });

    if (isYouth) {
      youthCount++;
      if (candidate.isGoalkeeper) youthGk++;
    } else {
      firstCount++;
      if (candidate.isGoalkeeper) firstGk++;
    }

    toRenew.push({
      candidate,
      renew: true,
      reason: decisionReason,
      additionalSeasons,
      newSalary: valuation.recommendedWage,
    });
  }

  return { toRenew, toRelease };
}

export interface AiRosterPlayerSummary {
  id: bigint;
  age: number;
  ovr: number;
  potential: number;
  squadType: string | null;
  squadNumber: number | null;
  isGoalkeeper: boolean;
  positionCategory: 'GK' | 'DEF' | 'MID' | 'ATT';
}

export interface AiClubSquadActionPlan {
  promoteToFirstTeamIds: bigint[];
  releaseOverflowYouthIds: bigint[];
  firstTeamSignNeeded: number;
  firstTeamGkSignNeeded: number;
  youthRegenNeeded: number;
  youthRegenGkNeeded: number;
  youthCategoryCounts: Record<'DEF' | 'MID' | 'ATT', number>;
}

/**
 * Plans post-aging squad actions for one unowned/AI club:
 * 1. Graduate all over-age youth (`age >= 22`) to FIRST_TEAM (up to 28 cap; overflow released to Free Agents).
 * 2. If First Team is still short (`< 20` or `< 2` GK), optionally promote top 19-21 surplus youth while keeping youth >= 17 & >= 2 GK.
 * 3. Compute exact First Team Free-Agent signings needed (target up to 22-23, min 20, min 2 GK).
 * 4. Compute exact Youth Regens to auto-generate when Youth drops below 17 or < 2 GK (filling up to min(youthLimit, 20)).
 */
export function planAiClubSquadActions(
  academyLevel: number | null | undefined,
  players: AiRosterPlayerSummary[],
  options?: { skipEarlyYouthPromotion?: boolean; aiProfile?: string | null },
): AiClubSquadActionPlan {
  const youthLimit = youthSquadLimit(clampAcademyLevel(academyLevel));
  const { minFirstTeamSize, targetFirstTeamSize } = getAiFirstTeamSizeThresholds(options?.aiProfile);

  const firstTeam = players.filter((p) => !isYouthSquadType(p.squadType) && p.squadType !== 'RESERVES');
  const youthTeam = players.filter((p) => isYouthSquadType(p.squadType));

  let firstCount = firstTeam.length;
  let firstGk = firstTeam.filter((p) => p.isGoalkeeper).length;

  const overAgeYouth = youthTeam
    .filter((p) => p.age >= AI_YOUTH_GRADUATION_AGE)
    .sort((a, b) => b.ovr - a.ovr || b.potential - a.potential);
  const eligibleYouth = youthTeam
    .filter((p) => p.age < AI_YOUTH_GRADUATION_AGE)
    .sort((a, b) => b.ovr - a.ovr || b.potential - a.potential);

  const promoteToFirstTeamIds: bigint[] = [];
  const releaseOverflowYouthIds: bigint[] = [];

  // 1. Over-age U21 graduation
  for (const player of overAgeYouth) {
    if (firstCount < FIRST_TEAM_SQUAD_LIMIT) {
      promoteToFirstTeamIds.push(player.id);
      firstCount++;
      if (player.isGoalkeeper) firstGk++;
    } else {
      releaseOverflowYouthIds.push(player.id);
    }
  }

  let remainingYouth = [...eligibleYouth];
  let youthCount = remainingYouth.length;
  let youthGk = remainingYouth.filter((p) => p.isGoalkeeper).length;

  // 2. Promote surplus 19-21 youth if First Team needs players or GKs
  //    (skipped at season transition when deferred until after the transfer window closes)
  if (
    !options?.skipEarlyYouthPromotion &&
    (firstCount < minFirstTeamSize || firstGk < AI_MIN_FIRST_TEAM_GK)
  ) {
    const promotable = remainingYouth
      .filter((p) => p.age >= 19)
      .sort((a, b) => b.ovr - a.ovr || b.potential - a.potential);
    const promotedSet = new Set<bigint>();

    for (const candidate of promotable) {
      if (firstCount >= minFirstTeamSize && firstGk >= AI_MIN_FIRST_TEAM_GK) break;
      if (firstCount >= FIRST_TEAM_SQUAD_LIMIT) break;
      if (youthCount <= AI_MIN_YOUTH_SIZE) break;
      if (candidate.isGoalkeeper && youthGk <= AI_MIN_YOUTH_GK) continue;

      const needGkOnly = firstCount >= minFirstTeamSize && firstGk < AI_MIN_FIRST_TEAM_GK;
      if (needGkOnly && !candidate.isGoalkeeper) continue;

      promoteToFirstTeamIds.push(candidate.id);
      promotedSet.add(candidate.id);
      firstCount++;
      if (candidate.isGoalkeeper) {
        firstGk++;
        youthGk--;
      }
      youthCount--;
    }

    if (promotedSet.size > 0) {
      remainingYouth = remainingYouth.filter((p) => !promotedSet.has(p.id));
    }
  }

  // 3. First Team shortage to fill from Free Agents / fallback
  const firstOpenSlots = Math.max(0, FIRST_TEAM_SQUAD_LIMIT - firstCount);
  const firstTeamGkSignNeeded = Math.min(firstOpenSlots, Math.max(0, AI_MIN_FIRST_TEAM_GK - firstGk));
  const rawFirstTeamNeeded =
    firstCount < minFirstTeamSize
      ? targetFirstTeamSize - firstCount
      : 0;
  const firstTeamSignNeeded = Math.min(
    firstOpenSlots,
    Math.max(rawFirstTeamNeeded, firstTeamGkSignNeeded),
  );

  // 4. Youth squad auto-regen replenishment
  const youthOpenSlots = Math.max(0, youthLimit - youthCount);
  const youthTarget = Math.min(youthLimit, AI_TARGET_YOUTH_SIZE);
  const youthRegenGkNeeded = Math.min(youthOpenSlots, Math.max(0, AI_MIN_YOUTH_GK - youthGk));
  const needsYouthReplenishment = youthCount < AI_MIN_YOUTH_SIZE || youthRegenGkNeeded > 0;
  const youthRegenNeeded = needsYouthReplenishment
    ? Math.min(youthOpenSlots, Math.max(Math.max(0, youthTarget - youthCount), youthRegenGkNeeded))
    : 0;

  const youthCategoryCounts: Record<'DEF' | 'MID' | 'ATT', number> = { DEF: 0, MID: 0, ATT: 0 };
  for (const y of remainingYouth) {
    if (y.positionCategory !== 'GK') {
      youthCategoryCounts[y.positionCategory]++;
    }
  }

  return {
    promoteToFirstTeamIds,
    releaseOverflowYouthIds,
    firstTeamSignNeeded,
    firstTeamGkSignNeeded,
    youthRegenNeeded,
    youthRegenGkNeeded,
    youthCategoryCounts,
  };
}

export function classifyPositionCategory(code?: string | null): 'GK' | 'DEF' | 'MID' | 'ATT' {
  const upper = String(code || '').trim().toUpperCase();
  if (upper === 'GK') return 'GK';
  if (['CB', 'LB', 'RB', 'LWB', 'RWB', 'SW', 'DEF'].includes(upper)) return 'DEF';
  if (['ST', 'CF', 'LW', 'RW', 'SS', 'ATT', 'FWD'].includes(upper)) return 'ATT';
  return 'MID';
}

export interface PositionLookup {
  id: bigint;
  code: string;
}

export function pickBalancedPosition(
  positions: PositionLookup[],
  needGk: boolean,
  categoryCounts: Record<'DEF' | 'MID' | 'ATT', number>,
  random: () => number = Math.random,
): PositionLookup {
  const gkList = positions.filter((p) => classifyPositionCategory(p.code) === 'GK');
  if (needGk && gkList.length > 0) return gkList[0];

  const outfield = positions.filter((p) => classifyPositionCategory(p.code) !== 'GK');
  const poolSource = outfield.length > 0 ? outfield : positions;
  if (poolSource.length === 0) {
    return { id: 1n, code: 'CM' };
  }

  // Desired outfield split: ~36% DEF, ~36% MID, ~28% ATT
  const totalOutfield = Math.max(1, categoryCounts.DEF + categoryCounts.MID + categoryCounts.ATT);
  const deficits: Array<{ cat: 'DEF' | 'MID' | 'ATT'; score: number }> = [
    { cat: 'DEF' as const, score: 0.36 - categoryCounts.DEF / totalOutfield },
    { cat: 'MID' as const, score: 0.36 - categoryCounts.MID / totalOutfield },
    { cat: 'ATT' as const, score: 0.28 - categoryCounts.ATT / totalOutfield },
  ].sort((a, b) => b.score - a.score);

  for (const { cat } of deficits) {
    const matching = poolSource.filter((p) => classifyPositionCategory(p.code) === cat);
    if (matching.length > 0) {
      return matching[randomInt(0, matching.length - 1, random)];
    }
  }
  return poolSource[randomInt(0, poolSource.length - 1, random)];
}

export interface GeneratedAiPlayerSpec {
  nationalityId: bigint;
  primaryPositionId: bigint;
  positionCode: string;
  firstName: string;
  lastName: string;
  age: number;
  ovr: number;
  potential: number;
  reputation: number;
  birthSeason: number;
  birthSeasonDay: number;
  preferredFoot: players_preferred_foot;
  height: number;
  weight: number;
  photoUrl: string;
  marketValue: number;
  weeklyWage: number;
  attributes: AcademyProfile['attributes'];
  mentality: AcademyProfile['mentality'];
  tactics: PlayerTacticsCreateData;
}

/**
 * Generates a fresh 14-16yo academy youth player for an unowned/AI club,
 * reusing academyRules & generateCandidate so profiles are 100% consistent with human academies.
 */
export function generateAiYouthPlayerData(
  clubTier: number | null | undefined,
  academyLevel: number | null | undefined,
  nationalityId: bigint,
  nextSeasonNumber: number,
  position: PositionLookup,
  playStyles: PlayStyle[],
  random: () => number = Math.random,
): GeneratedAiPlayerSpec {
  const tier = normalizeClubTier(clubTier);
  // Higher-tier AI clubs have slightly stronger baseline intake if their facility snapshot is low
  const effectiveLevel = Math.max(clampAcademyLevel(academyLevel), tier === 1 ? 4 : tier === 2 ? 3 : tier === 3 ? 2 : 1);
  const candidate = generateCandidate(effectiveLevel, nationalityId, nextSeasonNumber, position, playStyles, random);
  const profile = candidate.profile_data as unknown as AcademyProfile;
  const isGk = classifyPositionCategory(position.code) === 'GK';
  const wage = calculatePlayerWageValuation({
    ovr: candidate.ovr,
    potential: candidate.potential,
    age: candidate.age,
    reputation: 400 + tier * 50,
    isYouthSquad: true,
    isGoalkeeper: isGk,
    previousTier: tier,
    greed: profile.mentality.greed,
  });

  return {
    nationalityId,
    primaryPositionId: position.id,
    positionCode: position.code,
    firstName: candidate.first_name,
    lastName: candidate.last_name,
    age: candidate.age,
    ovr: candidate.ovr,
    potential: candidate.potential,
    reputation: Math.max(300, Math.round(candidate.ovr * 18)),
    birthSeason: profile.birth_season,
    birthSeasonDay: profile.birth_season_day,
    preferredFoot: profile.preferred_foot,
    height: profile.height,
    weight: profile.weight,
    photoUrl: profile.photo_url,
    marketValue: profile.market_value,
    weeklyWage: Math.max(profile.weekly_wage, wage.recommendedWage),
    attributes: profile.attributes,
    mentality: profile.mentality,
    tactics: profile.tactics,
  };
}

/**
 * Fallback senior player generator when an AI club's First Team is short and no suitable Free Agent exists.
 */
export function generateAiSeniorPlayerData(
  clubTier: number | null | undefined,
  nationalityId: bigint,
  nextSeasonNumber: number,
  position: PositionLookup,
  playStyles: PlayStyle[],
  random: () => number = Math.random,
): GeneratedAiPlayerSpec {
  const tierConfig = getAiTierConfig(clubTier);
  const age = randomInt(20, 27, random);
  const ovr = randomInt(tierConfig.targetOvrMin, tierConfig.targetOvrMax, random);
  const potential = clamp(ovr + randomInt(age <= 22 ? 3 : 0, age <= 22 ? 12 : 4, random), ovr, 92);
  const seed = randomInt(1, 0x7fffffff, random);
  const name = NameGenerator.generatePlayerName(Number(nationalityId), seed);
  const isGk = classifyPositionCategory(position.code) === 'GK';

  const attributes = {} as AcademyProfile['attributes'];
  for (let i = 0; i < PLAYER_ATTR_KEYS.length; i += 2) {
    const delta = randomInt(-8, 8, random);
    attributes[PLAYER_ATTR_KEYS[i]] = clamp(ovr + delta, 15, 95);
    attributes[PLAYER_ATTR_KEYS[i + 1]] = clamp(ovr - delta, 15, 95);
  }
  const mentality = Object.fromEntries(
    MENTALITY_KEYS.map((key) => [key, randomInt(25, 85, random)]),
  ) as AcademyProfile['mentality'];

  const style = defaultStyleForPosition(playStyles, position.code.toUpperCase());
  const tactics = {
    primary_style_id: style.id,
    secondary_style_id: null,
    ...Object.fromEntries(PLAYER_TACTIC_HABITS.map((key) => [key, random() < 0.15 ? 1 : 0])),
  } as PlayerTacticsCreateData;
  if (tactics.cuts_inside) tactics.hugs_touchline = 0;
  if (tactics.beats_offside) tactics.comes_deep = 0;

  const height = randomInt(isGk ? 180 : 168, isGk ? 196 : 190, random);
  const weight = Math.round((height - 100) * 0.85);
  const reputation = Math.round(700 + (5 - tierConfig.tier) * 450 + Math.max(0, ovr - 45) * 40);
  const wage = calculatePlayerWageValuation({
    ovr,
    potential,
    age,
    reputation,
    isYouthSquad: false,
    isGoalkeeper: isGk,
    previousTier: tierConfig.tier,
    greed: mentality.greed,
  });

  return {
    nationalityId,
    primaryPositionId: position.id,
    positionCode: position.code,
    firstName: name.firstName,
    lastName: name.lastName,
    age,
    ovr,
    potential,
    reputation,
    birthSeason: nextSeasonNumber - age,
    birthSeasonDay: randomInt(1, 36, random),
    preferredFoot: random() < 0.1 ? 'BOTH' : random() < 0.28 ? 'LEFT' : 'RIGHT',
    height,
    weight,
    photoUrl: AvatarGenerator.generatePlayerAvatar(Number(nationalityId), seed),
    marketValue: Math.round(ovr * ovr * 35),
    weeklyWage: wage.recommendedWage,
    attributes,
    mentality,
    tactics,
  };
}

export interface GeneratedAiStaffSpec {
  name: string;
  age: number;
  birthSeason: number;
  birthSeasonDay: number;
  nationalityId: bigint;
  staffType: staff_staff_type;
  reputation: number;
  ovr: number;
  potential: number;
  coachingLicense: staff_coaching_license;
  tacticalStyle: string;
  preferredFormationId: bigint | null;
  secondaryFormationId: bigint | null;
  photoUrl: string;
  weeklyWage: number;
  attributes: Record<typeof STAFF_ATTR_KEYS[number], number>;
}

/**
 * Generates a fresh replacement coach tailored to club tier and staff role.
 */
export function generateAiStaffData(
  clubTier: number | null | undefined,
  role: staff_contracts_role,
  nationalityId: bigint,
  nextSeasonNumber: number,
  formationIds: bigint[],
  random: () => number = Math.random,
): GeneratedAiStaffSpec {
  const tierConfig = getAiTierConfig(clubTier);
  const age = randomInt(35, 48, random);
  const ovr = randomInt(tierConfig.coachOvrMin, tierConfig.coachOvrMax, random);
  const potential = clamp(ovr + randomInt(3, 14, random), ovr, 95);
  const reputation = randomInt(tierConfig.coachReputationMin, tierConfig.coachReputationMax, random);
  const coachingLicense =
    tierConfig.coachLicenses[randomInt(0, tierConfig.coachLicenses.length - 1, random)];
  const tacticalStyle =
    AI_COACH_TACTICAL_STYLES[randomInt(0, AI_COACH_TACTICAL_STYLES.length - 1, random)];
  const seed = randomInt(1, 0x7fffffff, random);
  const name = NameGenerator.generateStaffName(Number(nationalityId), seed);
  const photoUrl = AvatarGenerator.generateStaffAvatar(Number(nationalityId), seed);

  const preferredFormationId =
    formationIds.length > 0 ? formationIds[randomInt(0, formationIds.length - 1, random)] : null;
  let secondaryFormationId: bigint | null = null;
  if (formationIds.length > 1) {
    const others = formationIds.filter((id) => id !== preferredFormationId);
    secondaryFormationId = others[randomInt(0, others.length - 1, random)] ?? null;
  }

  const attributes = {} as Record<typeof STAFF_ATTR_KEYS[number], number>;
  for (const key of STAFF_ATTR_KEYS) {
    attributes[key] = clamp(ovr + randomInt(-10, 8, random), 20, 95);
  }
  // Role-specific attribute specialization
  if (role === 'HEAD_COACH') {
    attributes.tactical = clamp(ovr + randomInt(4, 10, random), 30, 98);
    attributes.man_management = clamp(ovr + randomInt(2, 9, random), 30, 98);
    attributes.motivating = clamp(ovr + randomInt(2, 8, random), 30, 98);
  } else if (role === 'FITNESS_COACH') {
    attributes.fitness = clamp(ovr + randomInt(6, 12, random), 30, 98);
    attributes.sports_science = clamp(ovr + randomInt(4, 10, random), 30, 98);
    attributes.injury_prevent = clamp(ovr + randomInt(2, 8, random), 30, 98);
  } else if (role === 'HEAD_COACH_YOUTH' || role === 'ASSISTANT_COACH_YOUTH') {
    attributes.youth_dev = clamp(ovr + randomInt(6, 12, random), 30, 98);
    attributes.judge_potential = clamp(ovr + randomInt(4, 10, random), 30, 98);
    attributes.technical = clamp(ovr + randomInt(2, 8, random), 30, 98);
  } else if (role === 'ASSISTANT_COACH') {
    attributes.tactical = clamp(ovr + randomInt(2, 8, random), 30, 98);
    attributes.technical = clamp(ovr + randomInt(2, 8, random), 30, 98);
    attributes.discipline = clamp(ovr + randomInt(2, 8, random), 30, 98);
  } else if (role === 'GOALKEEPING_COACH') {
    attributes.gk_stopping = clamp(ovr + randomInt(6, 12, random), 30, 98);
    attributes.technical = clamp(ovr + randomInt(2, 8, random), 30, 98);
    attributes.discipline = clamp(ovr + randomInt(2, 6, random), 30, 98);
  } else if (role === 'PHYSIO') {
    attributes.physiotherapy = clamp(ovr + randomInt(6, 12, random), 30, 98);
    attributes.injury_prevent = clamp(ovr + randomInt(4, 10, random), 30, 98);
    attributes.rehabilitation = clamp(ovr + randomInt(4, 10, random), 30, 98);
    attributes.sports_science = clamp(ovr + randomInt(2, 8, random), 30, 98);
  } else if (role === 'SCOUT') {
    attributes.judge_ability = clamp(ovr + randomInt(6, 12, random), 30, 98);
    attributes.judge_potential = clamp(ovr + randomInt(6, 12, random), 30, 98);
    attributes.scout_network = clamp(ovr + randomInt(4, 10, random), 30, 98);
    attributes.tac_knowledge = clamp(ovr + randomInt(2, 8, random), 30, 98);
  }

  const staffType = staffTypeForRole(role);
  const wage = calculateStaffWageValuation({
    ovr,
    potential,
    age,
    reputation,
    staffType,
    roleOffered: role,
    coachingLicense,
    isFreeAgent: false,
    isRenewal: false,
    previousTier: tierConfig.tier,
  });

  return {
    name,
    age,
    birthSeason: nextSeasonNumber - age,
    birthSeasonDay: randomInt(1, 36, random),
    nationalityId,
    staffType,
    reputation,
    ovr,
    potential,
    coachingLicense,
    tacticalStyle,
    preferredFormationId,
    secondaryFormationId,
    photoUrl,
    weeklyWage: wage.recommendedWage,
    attributes,
  };
}

export function computeContractEndDate(
  startDate: Date,
  durationSeasons: number,
  seasonDays: number = 36,
): Date {
  const safeSeasons = Math.max(1, Math.trunc(durationSeasons));
  const safeDays = Math.max(1, Math.trunc(seasonDays || 36));
  const end = new Date(startDate.getTime());
  end.setUTCDate(end.getUTCDate() + safeSeasons * safeDays - 1);
  return end;
}

export function allocateNextSquadNumber(usedNumbers: Set<number>): number {
  for (let num = 1; num <= 99; num++) {
    if (!usedNumbers.has(num)) {
      usedNumbers.add(num);
      return num;
    }
  }
  const next = usedNumbers.size + 1;
  usedNumbers.add(next);
  return next;
}

// =========================================================================
// RETIRED PLAYER -> STAFF CAREER TRANSITION
// =========================================================================

export const PLAYER_TO_STAFF_MIN_APTITUDE = 52;

export interface RetiredPlayerForStaffInput {
  id: bigint;
  worldId: bigint;
  nationalityId: bigint;
  firstName: string;
  lastName: string;
  age: number;
  birthSeason: number;
  birthSeasonDay: number;
  ovr: number;
  reputation: number;
  photoUrl: string | null;
  positionCode: string | null;
  mentality?: {
    professionalism?: number | null;
    determination?: number | null;
    complacency?: number | null;
    leadership?: number | null;
    temperament?: number | null;
    pressure_handling?: number | null;
    ambition?: number | null;
    loyalty?: number | null;
    adaptability?: number | null;
    injury_proneness?: number | null;
  } | null;
  attributes?: Partial<Record<typeof PLAYER_ATTR_KEYS[number], number | null>> | null;
}

export interface ConvertedPlayerStaffSpec {
  playerId: bigint;
  worldId: bigint;
  name: string;
  age: number;
  birthSeason: number;
  birthSeasonDay: number;
  staffType: staff_staff_type;
  nationalityId: bigint;
  reputation: number;
  ovr: number;
  potential: number;
  coachingLicense: staff_coaching_license;
  tacticalStyle: string;
  preferredFormationId: bigint | null;
  secondaryFormationId: bigint | null;
  photoUrl: string | null;
  aptitudeScore: number;
  attributes: Record<typeof STAFF_ATTR_KEYS[number], number>;
}

const attrNum = (val: number | null | undefined, fallback = 50): number =>
  typeof val === 'number' && Number.isFinite(val) ? clamp(val, 1, 99) : fallback;

/**
 * Computes a retiring player's 0..100 Staff Aptitude Score from core mental/tactical
 * attributes (`dec`, `vis`, `pos`, `cmp`) and mentality traits (`leadership`,
 * `professionalism`, `determination`, `ambition`, `adaptability`).
 */
export function computePlayerStaffAptitudeScore(player: RetiredPlayerForStaffInput): number {
  const m = player.mentality ?? {};
  const a = player.attributes ?? {};
  const fallbackAttr = clamp(Number(player.ovr || 50), 25, 90);

  const leadership = attrNum(m.leadership, 50);
  const professionalism = attrNum(m.professionalism, 50);
  const determination = attrNum(m.determination, 50);
  const ambition = attrNum(m.ambition, 50);
  const adaptability = attrNum(m.adaptability, 50);
  const complacency = attrNum(m.complacency, 35);
  const temperament = attrNum(m.temperament, 50);

  const dec = attrNum(a.dec, fallbackAttr);
  const vis = attrNum(a.vis, fallbackAttr);
  const pos = attrNum(a.pos, fallbackAttr);
  const cmp = attrNum(a.cmp, fallbackAttr);

  let score =
    leadership * 0.22 +
    professionalism * 0.2 +
    determination * 0.15 +
    ambition * 0.08 +
    adaptability * 0.05 +
    dec * 0.12 +
    vis * 0.08 +
    pos * 0.06 +
    cmp * 0.04;

  if (complacency >= 75) score -= 8;
  if (temperament <= 25) score -= 5;

  return Math.round(clamp(score, 0, 100) * 10) / 10;
}

/**
 * Probability [0..0.75] that a retiring player transitions into a Staff career.
 * Driven primarily by Staff Aptitude Score (mentality + football IQ) plus career stature.
 */
export function playerToStaffConversionProbability(player: RetiredPlayerForStaffInput): number {
  const aptitude = computePlayerStaffAptitudeScore(player);
  if (aptitude < PLAYER_TO_STAFF_MIN_APTITUDE) return 0;

  let prob: number;
  if (aptitude < 62) prob = 0.08;
  else if (aptitude < 70) prob = 0.18;
  else if (aptitude < 78) prob = 0.32;
  else if (aptitude < 85) prob = 0.48;
  else prob = 0.65;

  const rep = Number(player.reputation ?? 1000);
  const ovr = Number(player.ovr ?? 50);
  if (rep >= 5000 || ovr >= 70) prob += 0.1;
  else if (rep >= 3000 || ovr >= 62) prob += 0.05;

  return clamp(prob, 0, 0.75);
}

/**
 * Selects the most natural staff career (`COACH`, `SCOUT`, `DIRECTOR`, `PHYSIO`)
 * from the retired player's attributes, mentality, position, and reputation.
 */
export function chooseStaffTypeForRetiredPlayer(
  player: RetiredPlayerForStaffInput,
  random: () => number = Math.random,
): staff_staff_type {
  const m = player.mentality ?? {};
  const a = player.attributes ?? {};
  const fallback = clamp(Number(player.ovr || 50), 25, 90);
  const posCat = classifyPositionCategory(player.positionCode);

  const leadership = attrNum(m.leadership, 50);
  const professionalism = attrNum(m.professionalism, 50);
  const determination = attrNum(m.determination, 50);
  const ambition = attrNum(m.ambition, 50);
  const adaptability = attrNum(m.adaptability, 50);
  const injuryProneness = attrNum(m.injury_proneness, 45);

  const dec = attrNum(a.dec, fallback);
  const vis = attrNum(a.vis, fallback);
  const pos = attrNum(a.pos, fallback);
  const cmp = attrNum(a.cmp, fallback);
  const otb = attrNum(a.otb, fallback);
  const sta = attrNum(a.sta, fallback);
  const wor = attrNum(a.wor, fallback);
  const tacticalIq = (dec + vis + pos) / 3;
  const repScaled = clamp((Number(player.reputation ?? 1000) / 10000) * 100, 0, 100);

  const jitter = () => (clamp(random(), 0, 0.9999999) - 0.5) * 6;

  const scores: Array<{ type: staff_staff_type; score: number }> = [
    {
      type: 'COACH',
      score:
        leadership * 0.28 +
        tacticalIq * 0.3 +
        professionalism * 0.22 +
        determination * 0.2 +
        (posCat === 'GK' ? 8 : 0) +
        4 +
        jitter(),
    },
    {
      type: 'SCOUT',
      score:
        vis * 0.34 +
        dec * 0.26 +
        adaptability * 0.24 +
        otb * 0.16 +
        (leadership < 60 ? 6 : 0) +
        jitter(),
    },
    {
      type: 'DIRECTOR',
      score:
        leadership * 0.34 +
        ambition * 0.24 +
        professionalism * 0.2 +
        cmp * 0.12 +
        repScaled * 0.1 +
        (Number(player.reputation ?? 1000) >= 4000 ? 6 : -6) +
        jitter(),
    },
    {
      type: 'PHYSIO',
      score:
        sta * 0.28 +
        wor * 0.24 +
        professionalism * 0.24 +
        injuryProneness * 0.24 -
        6 +
        (injuryProneness >= 70 ? 8 : 0) +
        jitter(),
    },
  ];

  scores.sort((x, y) => y.score - x.score);
  return scores[0].type;
}

/**
 * Builds a complete `staff` + `staff_attributes` profile for a retired player entering a Staff career.
 * Preserves their name, age, nationality, birthday, face photo, and `player_id` link.
 */
export function buildRetiredPlayerStaffData(
  player: RetiredPlayerForStaffInput,
  formationIds: bigint[],
  random: () => number = Math.random,
  forcedStaffType?: staff_staff_type,
): ConvertedPlayerStaffSpec {
  const aptitudeScore = computePlayerStaffAptitudeScore(player);
  const staffType = forcedStaffType ?? chooseStaffTypeForRetiredPlayer(player, random);
  const m = player.mentality ?? {};
  const a = player.attributes ?? {};
  const fallback = clamp(Number(player.ovr || 50), 25, 90);
  const posCat = classifyPositionCategory(player.positionCode);

  const leadership = attrNum(m.leadership, 50);
  const professionalism = attrNum(m.professionalism, 50);
  const determination = attrNum(m.determination, 50);
  const ambition = attrNum(m.ambition, 50);
  const loyalty = attrNum(m.loyalty, 50);
  const adaptability = attrNum(m.adaptability, 50);
  const temperament = attrNum(m.temperament, 50);
  const pressureHandling = attrNum(m.pressure_handling, 50);

  const fin = attrNum(a.fin, fallback);
  const otb = attrNum(a.otb, fallback);
  const dri = attrNum(a.dri, fallback);
  const vis = attrNum(a.vis, fallback);
  const tac = attrNum(a.tac, fallback);
  const mar = attrNum(a.mar, fallback);
  const pos = attrNum(a.pos, fallback);
  const hea = attrNum(a.hea, fallback);
  const dec = attrNum(a.dec, fallback);
  const pas = attrNum(a.pas, fallback);
  const tec = attrNum(a.tec, fallback);
  const fir = attrNum(a.fir, fallback);
  const cro = attrNum(a.cro, fallback);
  const cmp = attrNum(a.cmp, fallback);
  const sta = attrNum(a.sta, fallback);
  const str = attrNum(a.str, fallback);
  const wor = attrNum(a.wor, fallback);
  const pac = attrNum(a.pac, fallback);
  const gkAvg =
    (attrNum(a.gk_ref, 30) +
      attrNum(a.gk_han, 30) +
      attrNum(a.gk_aer, 30) +
      attrNum(a.gk_ooo, 30) +
      attrNum(a.gk_kic, 30)) /
    5;

  const rep = Number(player.reputation ?? 1000);
  const playerOvr = Number(player.ovr ?? 50);

  // Rookie ex-player staff start with a realistic license (D..A) and can upgrade to PRO via courses
  let coachingLicense: staff_coaching_license = 'D';
  if (rep >= 5500 || (playerOvr >= 72 && professionalism >= 75)) coachingLicense = 'A';
  else if (rep >= 3200 || playerOvr >= 62) coachingLicense = 'B';
  else if (rep >= 1600 || playerOvr >= 54) coachingLicense = 'C';

  const ovr = Math.round(
    clamp(aptitudeScore * 0.62 + playerOvr * 0.28 + randomInt(-4, 4, random), 38, 72),
  );
  const potential = Math.round(
    clamp(
      Math.max(ovr + 8, aptitudeScore * 0.85 + (rep / 10000) * 18 + randomInt(-3, 8, random)),
      ovr,
      95,
    ),
  );
  const reputation = Math.round(clamp(rep * 0.85, 800, 8500));

  const scale = (raw: number, roleBoost = 0) =>
    Math.round(clamp(raw * 0.65 + ovr * 0.35 + roleBoost + randomInt(-4, 4, random), 20, 95));

  const attributes: Record<typeof STAFF_ATTR_KEYS[number], number> = {
    attacking: scale((fin + otb + dri + vis) / 4, (posCat === 'ATT' ? 8 : 0) + (staffType === 'COACH' ? 3 : 0)),
    defending: scale((tac + mar + pos + hea) / 4, (posCat === 'DEF' ? 8 : 0) + (staffType === 'COACH' ? 3 : 0)),
    tactical: scale((dec + vis + pos + pas) / 4, staffType === 'COACH' ? 6 : 0),
    technical: scale((tec + fir + pas + dri + cro) / 5, staffType === 'COACH' ? 4 : 0),
    fitness: scale((sta + str + wor + pac) / 4, staffType === 'PHYSIO' ? 6 : 0),
    gk_stopping: posCat === 'GK'
      ? Math.round(clamp(gkAvg * 0.75 + ovr * 0.25 + 8, 40, 95))
      : scale(30 + ovr * 0.25, 0),
    youth_dev: scale((professionalism + loyalty + determination) / 3, staffType === 'DIRECTOR' ? 6 : 2),
    man_management: scale((leadership + temperament + pressureHandling) / 3, staffType === 'COACH' || staffType === 'DIRECTOR' ? 5 : 0),
    motivating: scale((leadership + determination + ambition) / 3, staffType === 'COACH' ? 5 : 0),
    discipline: scale((professionalism + temperament + determination) / 3, 2),
    determination: Math.round(clamp(determination * 0.8 + ovr * 0.2, 25, 96)),
    adaptability: Math.round(clamp(adaptability * 0.8 + ovr * 0.2, 25, 96)),
    judge_ability: scale((vis + dec + playerOvr) / 3, staffType === 'SCOUT' ? 10 : staffType === 'DIRECTOR' ? 6 : 0),
    judge_potential: scale((vis + dec + professionalism) / 3, staffType === 'SCOUT' ? 10 : staffType === 'DIRECTOR' ? 6 : 0),
    tac_knowledge: scale((dec + pos + vis + cmp) / 4, staffType === 'COACH' || staffType === 'SCOUT' ? 5 : 0),
    scout_network: scale((adaptability + vis + clamp(rep / 100, 20, 90)) / 3, staffType === 'SCOUT' ? 10 : 0),
    physiotherapy: scale((professionalism + wor + sta) / 3, staffType === 'PHYSIO' ? 12 : -8),
    sports_science: scale((sta + wor + dec) / 3, staffType === 'PHYSIO' ? 10 : -6),
    injury_prevent: scale((professionalism + sta + pos) / 3, staffType === 'PHYSIO' ? 12 : -6),
    rehabilitation: scale((determination + professionalism + sta) / 3, staffType === 'PHYSIO' ? 12 : -8),
  };

  // Pick tactical style aligned with former player's attacking/defensive DNA
  const attackBias = attributes.attacking - attributes.defending;
  const stylePool: readonly string[] =
    attackBias >= 8
      ? ['CONTROL_POSSESSION', 'TIKI_TAKA', 'GEGENPRESSING', 'DIRECT_ATTACK', 'VERTICAL_TIKI_TAKA']
      : attackBias <= -8
        ? ['PARK_THE_BUS', 'FLUID_COUNTER', 'BALANCED', 'DIRECT_ATTACK']
        : AI_COACH_TACTICAL_STYLES;
  const tacticalStyle = stylePool[randomInt(0, stylePool.length - 1, random)];

  const preferredFormationId =
    formationIds.length > 0 ? formationIds[randomInt(0, formationIds.length - 1, random)] : null;
  let secondaryFormationId: bigint | null = null;
  if (formationIds.length > 1) {
    const others = formationIds.filter((id) => id !== preferredFormationId);
    secondaryFormationId = others[randomInt(0, others.length - 1, random)] ?? null;
  }

  const fullName = `${player.firstName || ''} ${player.lastName || ''}`.trim() || `Coach #${player.id}`;
  return {
    playerId: player.id,
    worldId: player.worldId,
    name: fullName,
    age: player.age,
    birthSeason: player.birthSeason,
    birthSeasonDay: player.birthSeasonDay,
    staffType,
    nationalityId: player.nationalityId,
    reputation,
    ovr,
    potential,
    coachingLicense,
    tacticalStyle,
    preferredFormationId,
    secondaryFormationId,
    photoUrl: player.photoUrl,
    aptitudeScore,
    attributes,
  };
}

/**
 * Rolls whether a retiring player becomes a Staff member and builds their staff profile if selected.
 */
export function evaluateRetiredPlayerToStaff(
  player: RetiredPlayerForStaffInput,
  formationIds: bigint[],
  random: () => number = Math.random,
): ConvertedPlayerStaffSpec | null {
  const probability = playerToStaffConversionProbability(player);
  if (probability <= 0) return null;
  if (random() >= probability) return null;
  return buildRetiredPlayerStaffData(player, formationIds, random);
}

export function staffTypeLabelVi(staffType: staff_staff_type): string {
  switch (staffType) {
    case 'COACH':
      return 'Huấn luyện viên';
    case 'SCOUT':
      return 'Tuyển trạch viên';
    case 'PHYSIO':
      return 'Chuyên gia y tế';
    case 'DIRECTOR':
      return 'Giám đốc chuyên môn';
    default:
      return 'Nhân sự';
  }
}

export interface AiDistressPlayerCandidate {
  id: bigint;
  ovr: number;
  marketValue: number;
  squadType: string | null;
  isGoalkeeper: boolean;
  isTransferListed?: boolean;
}

export interface AiDistressListingDecision {
  playerId: bigint;
  askingPrice: number;
}

export interface AiFinancialDistressPlan {
  inDistress: boolean;
  minReserve: number;
  shortfall: number;
  projectedProceeds: number;
  toList: AiDistressListingDecision[];
  toDelistIds: bigint[];
}

export function estimateDistressReferenceValue(marketValue: number, ovr: number): number {
  const mv = Number(marketValue);
  if (Number.isFinite(mv) && mv > 0) return mv;
  const safeOvr = clamp(Number(ovr) || 50, 1, 100);
  return Math.max(250_000, Math.round(250_000 * Math.pow(safeOvr / 50, 4)));
}

export function computeDistressAskingPrice(
  marketValue: number,
  ovr: number,
  isNegativeCash: boolean,
): number {
  const ref = estimateDistressReferenceValue(marketValue, ovr);
  const multiplier = isNegativeCash ? 0.85 : 0.95;
  return Math.max(50_000, Math.round((ref * multiplier) / 10_000) * 10_000);
}

/**
 * Evaluates whether an unowned AI club is in financial distress (`projectedBalance < tierConfig.minCashReserve`).
 * - When in distress: lists the club's highest-value sellable players (`is_transfer_listed = true`,
 *   with a market-friendly `asking_price`) until cumulative expected proceeds cover the shortfall,
 *   while strictly respecting minimum playable squad & GK floors so every listed player is purchasable.
 * - When financially healthy: delists previously transfer-listed players.
 */
export function planAiFinancialDistressListings(
  clubTier: number | null | undefined,
  projectedBalance: number,
  players: AiDistressPlayerCandidate[],
): AiFinancialDistressPlan {
  const minReserve = getAiTierConfig(clubTier).minCashReserve;
  const safeBalance = Number.isFinite(projectedBalance) ? projectedBalance : 0;

  if (safeBalance >= minReserve) {
    return {
      inDistress: false,
      minReserve,
      shortfall: 0,
      projectedProceeds: 0,
      toList: [],
      toDelistIds: players.filter((p) => p.isTransferListed).map((p) => p.id),
    };
  }

  const shortfall = Math.max(0, Math.round(minReserve - safeBalance));
  const isNegativeCash = safeBalance < 0;

  let remainingFirst = 0;
  let remainingFirstGk = 0;
  let remainingYouth = 0;
  let remainingYouthGk = 0;

  for (const p of players) {
    if (isYouthSquadType(p.squadType)) {
      remainingYouth++;
      if (p.isGoalkeeper) remainingYouthGk++;
    } else if (p.squadType !== 'RESERVES') {
      remainingFirst++;
      if (p.isGoalkeeper) remainingFirstGk++;
    }
  }

  const ranked = players
    .filter((p) => p.squadType !== 'RESERVES')
    .map((p) => ({
      player: p,
      askingPrice: computeDistressAskingPrice(p.marketValue, p.ovr, isNegativeCash),
      refValue: estimateDistressReferenceValue(p.marketValue, p.ovr),
    }))
    .sort(
      (a, b) =>
        b.askingPrice - a.askingPrice ||
        b.refValue - a.refValue ||
        b.player.ovr - a.player.ovr ||
        (a.player.id < b.player.id ? -1 : a.player.id > b.player.id ? 1 : 0),
    );

  const toList: AiDistressListingDecision[] = [];
  const listedIds = new Set<bigint>();
  let projectedProceeds = 0;

  for (const entry of ranked) {
    if (projectedProceeds >= shortfall) break;
    const p = entry.player;
    const isYouth = isYouthSquadType(p.squadType);

    if (isYouth) {
      if (remainingYouth <= AI_MIN_YOUTH_SIZE) continue;
      if (p.isGoalkeeper && remainingYouthGk <= AI_MIN_YOUTH_GK) continue;
      remainingYouth--;
      if (p.isGoalkeeper) remainingYouthGk--;
    } else {
      if (remainingFirst <= AI_MIN_FIRST_TEAM_SIZE) continue;
      if (p.isGoalkeeper && remainingFirstGk <= AI_MIN_FIRST_TEAM_GK) continue;
      remainingFirst--;
      if (p.isGoalkeeper) remainingFirstGk--;
    }

    toList.push({ playerId: p.id, askingPrice: entry.askingPrice });
    listedIds.add(p.id);
    projectedProceeds += entry.askingPrice;
  }

  const toDelistIds = players
    .filter((p) => p.isTransferListed && !listedIds.has(p.id))
    .map((p) => p.id);

  return {
    inDistress: true,
    minReserve,
    shortfall,
    projectedProceeds,
    toList,
    toDelistIds,
  };
}

// =========================================================================
// END-OF-SEASON ATTRIBUTE DECLINE (AGING 30+ & POOR SEASON PERFORMANCE)
// =========================================================================

export const MIN_DECLINED_ATTRIBUTE_VALUE = 20;
export const POOR_SEASON_MIN_APPEARANCES = 8;
export const POOR_SEASON_RATING_THRESHOLD = 6.0;
export const VERY_POOR_SEASON_RATING_THRESHOLD = 5.5;

const AGING_PHYSICAL_ATTRS_OUTFIELD = ['pac', 'acc', 'sta', 'agi', 'jum', 'str'] as const;
const AGING_PHYSICAL_ATTRS_GK = ['agi', 'jum', 'gk_ref', 'sta'] as const;
const AGING_TECHNICAL_ATTRS_OUTFIELD = ['dri', 'tec', 'fin', 'pas', 'tac', 'mar'] as const;

const POOR_SEASON_DECLINE_POOLS: Readonly<Record<'GK' | 'DEF' | 'MID' | 'ATT', readonly string[]>> = {
  GK: ['gk_ref', 'gk_han', 'gk_aer', 'gk_ooo', 'cmp', 'pos', 'dec'],
  DEF: ['tac', 'mar', 'pos', 'hea', 'cmp', 'dec', 'wor'],
  MID: ['pas', 'vis', 'dec', 'tec', 'dri', 'cmp', 'wor'],
  ATT: ['fin', 'otb', 'dri', 'cmp', 'lsh', 'fir', 'dec'],
};

export interface SeasonalDeclineInput {
  age: number; // Post-aging age (after +1)
  ovr: number;
  positionCode: string | null | undefined;
  professionalism?: number | null;
  determination?: number | null;
  appearances: number;
  averageRating: number;
  attributes: Record<string, any> | null | undefined;
  positionWeights: Array<{
    attribute_id: bigint | number;
    multiplier?: any;
    is_key?: boolean;
    attributes?: { code: string };
  }>;
}

export interface SeasonalAttributeDrop {
  attribute: string;
  from: number;
  to: number;
  reason: 'AGING' | 'POOR_SEASON';
}

export interface SeasonalDeclinePlan {
  drops: SeasonalAttributeDrop[];
  updatedAttributes: Record<string, number>;
  ovrBefore: number;
  ovrAfter: number;
  hadAgingDecline: boolean;
  hadPoorSeasonDecline: boolean;
}

/**
 * Computes end-of-season attribute decline for one active player:
 * 1. Aging decline (`season-transition-system` spec):
 *    - Outfielders `age >= 30`, GKs `age >= 33`.
 *    - `DeclinePenalty = BaseDecline * (1.0 - (professionalism / 100) * 0.5)`.
 *    - Model professionals (`professionalism >= 90`) get extra grace until 34 (outfield) / 36 (GK).
 * 2. Poor season performance decline (any age):
 *    - Requires `appearances >= 8` and `averageRating < 6.0` (very poor `< 5.5`).
 *    - Drops 1–3 position-relevant attributes by 1–2 points (mitigated by high professionalism/determination).
 * All attributes are floored at `MIN_DECLINED_ATTRIBUTE_VALUE` (20) and `ovrAfter` is recalculated.
 */
export function planEndOfSeasonAttributeDecline(
  input: SeasonalDeclineInput,
  random: () => number = Math.random,
): SeasonalDeclinePlan {
  const ovrBefore = Number(input.ovr) || 0;
  if (!input.attributes) {
    return {
      drops: [],
      updatedAttributes: {},
      ovrBefore,
      ovrAfter: ovrBefore,
      hadAgingDecline: false,
      hadPoorSeasonDecline: false,
    };
  }

  const working: Record<string, any> = { ...input.attributes };
  const category = classifyPositionCategory(input.positionCode);
  const isGk = category === 'GK';
  const rawProf = input.professionalism != null ? Number(input.professionalism) : 50;
  const rawDet = input.determination != null ? Number(input.determination) : 50;
  const prof = clamp(Number.isFinite(rawProf) ? rawProf : 50, 1, 100);
  const det = clamp(Number.isFinite(rawDet) ? rawDet : 50, 1, 100);
  const profFactor = 1.0 - (prof / 100) * 0.5; // 0.50 at prof=100, 0.75 at prof=50, ~1.0 at prof=1

  const fisherYatesShuffle = <T>(items: readonly T[]): T[] => {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
      const roll = clamp(random(), 0, 0.9999999);
      const j = Math.floor(roll * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  };

  const drops: SeasonalAttributeDrop[] = [];
  const updatedAttributes: Record<string, number> = {};
  let hadAgingDecline = false;
  let hadPoorSeasonDecline = false;

  const applyDrop = (attr: string, amount: number, reason: 'AGING' | 'POOR_SEASON') => {
    if (amount <= 0) return;
    const current = Math.trunc(Number(working[attr]));
    if (!Number.isFinite(current) || current <= MIN_DECLINED_ATTRIBUTE_VALUE) return;
    const next = Math.max(MIN_DECLINED_ATTRIBUTE_VALUE, current - amount);
    if (next >= current) return;
    working[attr] = next;
    updatedAttributes[attr] = next;
    drops.push({ attribute: attr, from: current, to: next, reason });
  };

  // --- 1. AGING DECLINE ---
  const agingStartAge = isGk ? 33 : 30;
  const modelProGraceAge = isGk ? 36 : 34;
  if (input.age >= agingStartAge && !(prof >= 90 && input.age < modelProGraceAge)) {
    const yearsOver = input.age - agingStartAge;
    // BaseDecline scales with age past threshold: 1.5 -> 2.5 -> 3.5 -> 4.5 -> 5.5
    const baseDecline = 1.5 + Math.min(4, yearsOver) * 1.0;
    const effectivePenalty = baseDecline * profFactor;

    const physPool = isGk ? AGING_PHYSICAL_ATTRS_GK : AGING_PHYSICAL_ATTRS_OUTFIELD;
    const physAttrCount = Math.min(physPool.length, yearsOver >= 4 ? 4 : yearsOver >= 2 ? 3 : 2);
    const shuffledPhys = fisherYatesShuffle(physPool);

    for (let i = 0; i < physAttrCount; i++) {
      const attr = shuffledPhys[i];
      const dropAmt = Math.max(1, Math.round(effectivePenalty * (0.65 + random() * 0.45)));
      const beforeLen = drops.length;
      applyDrop(attr, dropAmt, 'AGING');
      if (drops.length > beforeLen) hadAgingDecline = true;
    }

    // Late-career (35+ outfield) mild technical decline
    if (!isGk && input.age >= 35) {
      const techCount = input.age >= 37 ? 2 : 1;
      const shuffledTech = fisherYatesShuffle(AGING_TECHNICAL_ATTRS_OUTFIELD);
      for (let i = 0; i < techCount; i++) {
        const dropAmt = Math.max(1, Math.round((1.5 + (input.age - 35) * 0.5) * profFactor));
        const beforeLen = drops.length;
        applyDrop(shuffledTech[i], dropAmt, 'AGING');
        if (drops.length > beforeLen) hadAgingDecline = true;
      }
    }
  }

  // --- 2. POOR SEASON PERFORMANCE DECLINE (ANY AGE) ---
  if (
    input.appearances >= POOR_SEASON_MIN_APPEARANCES &&
    Number.isFinite(input.averageRating) &&
    input.averageRating > 0 &&
    input.averageRating < POOR_SEASON_RATING_THRESHOLD
  ) {
    const isVeryPoor = input.averageRating < VERY_POOR_SEASON_RATING_THRESHOLD;
    const mentalResilience = (prof + det) / 2;
    let attrCount = isVeryPoor ? 3 : 2;
    if (mentalResilience >= 80) attrCount = Math.max(1, attrCount - 1);
    else if (mentalResilience <= 35 && isVeryPoor) attrCount = 4;

    const pool = fisherYatesShuffle(POOR_SEASON_DECLINE_POOLS[category]);
    const picked = pool.slice(0, Math.min(attrCount, pool.length));
    for (const attr of picked) {
      const dropAmt = isVeryPoor && mentalResilience < 70 && random() < 0.45 ? 2 : 1;
      const beforeLen = drops.length;
      applyDrop(attr, dropAmt, 'POOR_SEASON');
      if (drops.length > beforeLen) hadPoorSeasonDecline = true;
    }
  }

  if (drops.length === 0) {
    return {
      drops: [],
      updatedAttributes: {},
      ovrBefore,
      ovrAfter: ovrBefore,
      hadAgingDecline: false,
      hadPoorSeasonDecline: false,
    };
  }

  const ovrAfter =
    input.positionWeights.length > 0
      ? Math.min(ovrBefore, calculateDynamicOvr(working, input.positionWeights))
      : ovrBefore;

  return {
    drops,
    updatedAttributes,
    ovrBefore,
    ovrAfter,
    hadAgingDecline,
    hadPoorSeasonDecline,
  };
}

/**
 * Computes the seasonal budget grant for an ELITE AI club (+100M per season, capped at 500M total balance).
 */
export function computeEliteSeasonalBudgetGrant(currentBalanceCash: number): number {
  const safeBalance = Number.isFinite(Number(currentBalanceCash)) ? Number(currentBalanceCash) : 0;
  if (safeBalance >= ELITE_AI_CASH_CAP) return 0;
  return Math.max(0, Math.min(ELITE_AI_SEASONAL_BUDGET_GRANT, ELITE_AI_CASH_CAP - safeBalance));
}

export interface EliteSellOffCandidate {
  id: bigint;
  age: number;
  ovr: number;
  potential: number;
  marketValue: number;
  squadType: string | null;
  isGoalkeeper: boolean;
  isOnActiveLoan: boolean;
  isTransferListed: boolean;
  appearances: number;
  averageRating: number;
}

export interface EliteSellOffDecision {
  playerId: bigint;
  askingPrice: number;
  reason: 'LOW_RATING' | 'LOW_APPEARANCES';
}

/**
 * End-of-season sell-off planner for ELITE AI clubs.
 * Lists first-team players with poor average rating (< 6.30 across >= 5 apps) or low appearances (< 6 apps),
 * while strictly protecting:
 * - Players on active loan contracts (never listed)
 * - Minimum first-team squad retention floor (> 20 total and > 2 GK)
 */
export function planEliteEndOfSeasonSellOff(
  candidates: EliteSellOffCandidate[],
  options?: {
    minFirstTeamRetained?: number;
    minFirstTeamGkRetained?: number;
  },
): EliteSellOffDecision[] {
  const minRetained = options?.minFirstTeamRetained ?? AI_MIN_FIRST_TEAM_SIZE;
  const minGkRetained = options?.minFirstTeamGkRetained ?? AI_MIN_FIRST_TEAM_GK;

  const firstTeam = candidates.filter(
    (c) => !isYouthSquadType(c.squadType) && c.squadType !== 'RESERVES',
  );
  let remainingTotal = firstTeam.length;
  let remainingGk = firstTeam.filter((c) => c.isGoalkeeper).length;

  const eligible: Array<{ candidate: EliteSellOffCandidate; reason: 'LOW_RATING' | 'LOW_APPEARANCES'; priority: number }> = [];
  for (const c of firstTeam) {
    if (c.isOnActiveLoan) continue;
    const lowRating =
      c.appearances >= ELITE_AI_SELLOFF_MIN_APPEARANCES_FOR_RATING &&
      Number.isFinite(c.averageRating) &&
      c.averageRating > 0 &&
      c.averageRating < ELITE_AI_SELLOFF_RATING_THRESHOLD;
    const lowApps = c.appearances < ELITE_AI_SELLOFF_LOW_APPEARANCES_THRESHOLD;
    if (!lowRating && !lowApps) continue;

    const reason = lowRating ? 'LOW_RATING' : 'LOW_APPEARANCES';
    // Prioritize worst rating / fewest appearances / lowest OVR
    const priority = lowRating
      ? c.averageRating * 10 + c.ovr * 0.1
      : 50 + c.appearances * 5 + c.ovr * 0.1;
    eligible.push({ candidate: c, reason, priority });
  }

  eligible.sort((a, b) => a.priority - b.priority || a.candidate.ovr - b.candidate.ovr);

  const decisions: EliteSellOffDecision[] = [];
  for (const { candidate, reason } of eligible) {
    if (remainingTotal <= minRetained) break;
    if (candidate.isGoalkeeper && remainingGk <= minGkRetained) continue;

    const refValue = Math.max(50_000, estimateDistressReferenceValue(candidate.marketValue, candidate.ovr));
    const multiplier = reason === 'LOW_RATING' ? 0.9 : 0.95;
    const askingPrice = Math.max(50_000, Math.round((refValue * multiplier) / 1000) * 1000);

    decisions.push({
      playerId: candidate.id,
      askingPrice,
      reason,
    });
    remainingTotal--;
    if (candidate.isGoalkeeper) remainingGk--;
  }

  return decisions;
}

export interface SellingClubProfitCandidate {
  id: bigint;
  age: number;
  ovr: number;
  potential: number;
  marketValue: number;
  squadType: string | null;
  isGoalkeeper: boolean;
  isOnActiveLoan: boolean;
  isTransferListed: boolean;
}

export interface SellingClubProfitListingDecision {
  playerId: bigint;
  askingPrice: number;
  markupRatio: number;
}

/**
 * Proactive end-of-season profit-taking planner for SELLING_CLUB AI clubs.
 * Lists up to `maxListings` (default 3) peak-value First Team players (age 21–25, strong OVR,
 * not on active loan) at a 115%–130% profit margin above market value, while strictly keeping
 * the squad above playable retention floors (> 20 total and > 2 GK).
 */
export function planSellingClubProfitListings(
  candidates: SellingClubProfitCandidate[],
  clubTier?: number | null,
  options?: {
    maxListings?: number;
    minFirstTeamRetained?: number;
    minFirstTeamGkRetained?: number;
  },
): SellingClubProfitListingDecision[] {
  const maxListings = options?.maxListings ?? 3;
  const minRetained = options?.minFirstTeamRetained ?? AI_MIN_FIRST_TEAM_SIZE;
  const minGkRetained = options?.minFirstTeamGkRetained ?? AI_MIN_FIRST_TEAM_GK;
  const tierCfg = getAiTierConfig(clubTier);
  const minOvrForProfit = tierCfg.targetOvrMin + 4;

  const firstTeam = candidates.filter(
    (c) => !isYouthSquadType(c.squadType) && c.squadType !== 'RESERVES',
  );
  let remainingTotal = firstTeam.length;
  let remainingGk = firstTeam.filter((c) => c.isGoalkeeper).length;

  const eligible = firstTeam
    .filter((c) => !c.isOnActiveLoan && c.age >= 21 && c.age <= 25 && c.ovr >= minOvrForProfit)
    .sort((a, b) => b.marketValue - a.marketValue || b.ovr - a.ovr || a.age - b.age);

  const decisions: SellingClubProfitListingDecision[] = [];
  for (const candidate of eligible) {
    if (decisions.length >= maxListings) break;
    if (remainingTotal <= minRetained) break;
    if (candidate.isGoalkeeper && remainingGk <= minGkRetained) continue;

    const refValue = Math.max(250_000, estimateDistressReferenceValue(candidate.marketValue, candidate.ovr));
    // Younger / higher-upside peak assets command closer to 130%, older/closer-to-ceiling ~115%
    const upsideBonus = clamp(Math.max(0, candidate.potential - candidate.ovr) * 0.01, 0, 0.1);
    const ageBonus = candidate.age <= 23 ? 0.05 : 0;
    const markupRatio = Number(clamp(1.15 + upsideBonus + ageBonus, 1.15, 1.3).toFixed(2));
    const askingPrice = Math.max(250_000, Math.round((refValue * markupRatio) / 10_000) * 10_000);

    decisions.push({
      playerId: candidate.id,
      askingPrice,
      markupRatio,
    });
    remainingTotal--;
    if (candidate.isGoalkeeper) remainingGk--;
  }

  return decisions;
}
