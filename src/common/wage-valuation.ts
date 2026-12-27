import { Prisma } from '@prisma/client';

export interface WageValuationBreakdown {
  baseAbilityWage: number;
  abilityFactor: number;
  reputationFactor: number;
  achievementFactor: number;
  tierFactor: number;
  roleFactor: number;
  contextFactor: number;
  previousTier: number | null;
  hasContinentalExperience: boolean;
}

export interface WageValuation {
  recommendedWage: number;
  minAcceptableWage: number;
  breakdown: WageValuationBreakdown;
}

export interface PlayerWageInput {
  ovr: number;
  potential?: number | null;
  age?: number | null;
  reputation?: number | null;
  isFreeAgent?: boolean;
  isRenewal?: boolean;
  isYouthSquad?: boolean;
  isGoalkeeper?: boolean;
  currentContractSalary?: number | null;
  previousTier?: number | null;
  continentalLevel?: 'NONE' | 'C1' | 'C2_C3';
  appearances?: number;
  goals?: number;
  assists?: number;
  cleanSheets?: number;
  averageRating?: number;
  motm?: number;
  awardsCount?: number;
  greed?: number | null;
}

export interface StaffWageInput {
  ovr: number;
  potential?: number | null;
  age?: number | null;
  reputation?: number | null;
  staffType?: string | null;
  roleOffered?: string | null;
  coachingLicense?: string | null;
  isFreeAgent?: boolean;
  isRenewal?: boolean;
  currentContractSalary?: number | null;
  previousTier?: number | null;
  seasonsWorked?: number;
  trophiesWon?: number;
  completedCourses?: number;
}

export const ALL_STAFF_ROLES = [
  'HEAD_COACH',
  'ASSISTANT_COACH',
  'HEAD_COACH_YOUTH',
  'ASSISTANT_COACH_YOUTH',
  'FITNESS_COACH',
  'GOALKEEPING_COACH',
  'SCOUT',
  'PHYSIO',
  'YOUTH_DIRECTOR',
  'SCOUT_DIRECTOR',
  'PHYSIO_DIRECTOR',
  'FINANCIAL_DIRECTOR',
] as const;

export const STAFF_ROLE_WAGE_MULTIPLIERS: Readonly<Record<string, number>> = {
  HEAD_COACH: 1.0,
  FINANCIAL_DIRECTOR: 0.8,
  YOUTH_DIRECTOR: 0.75,
  SCOUT_DIRECTOR: 0.75,
  PHYSIO_DIRECTOR: 0.75,
  DIRECTOR: 0.75,
  ASSISTANT_COACH: 0.62,
  HEAD_COACH_YOUTH: 0.55,
  SCOUT: 0.5,
  PHYSIO: 0.5,
  FITNESS_COACH: 0.48,
  GOALKEEPING_COACH: 0.48,
  ASSISTANT_COACH_YOUTH: 0.38,
  COACH: 0.75,
};

const STAFF_LICENSE_MULTIPLIERS: Readonly<Record<string, number>> = {
  E: 0.85,
  D: 0.92,
  C: 0.97,
  B: 1.0,
  A: 1.1,
  PRO: 1.22,
};

const MIN_PLAYER_WAGE = 200;
const MIN_STAFF_WAGE = 500;
const MIN_ACCEPTABLE_RATIO = 0.8;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function roundWage(value: number, minFloor = MIN_PLAYER_WAGE): number {
  const safe = Math.max(minFloor, Number.isFinite(value) ? value : minFloor);
  if (safe >= 25000) return Math.round(safe / 500) * 500;
  if (safe >= 5000) return Math.round(safe / 250) * 250;
  if (safe >= 1500) return Math.round(safe / 100) * 100;
  return Math.max(minFloor, Math.round(safe / 50) * 50);
}

function reputationMultiplier(reputation: number | null | undefined, maxBonus: number): number {
  const rep = clamp(Number(reputation ?? 1000), 0, 10000);
  if (rep < 1000) {
    return 0.9 + (rep / 1000) * 0.1;
  }
  return 1 + ((rep - 1000) / 9000) * maxBonus;
}

function competitionTierMultiplier(tier: number | null | undefined, unknownDefault: number): number {
  if (tier === 1) return 1.14;
  if (tier === 2) return 1.04;
  if (tier === 3) return 0.95;
  if (tier != null && tier >= 4) return 0.88;
  return unknownDefault;
}

function normalizeRoleForStaff(roleOffered?: string | null, staffType?: string | null): string {
  const role = String(roleOffered || '').trim().toUpperCase();
  if (role && role in STAFF_ROLE_WAGE_MULTIPLIERS) return role;
  const type = String(staffType || '').trim().toUpperCase();
  if (type === 'SCOUT') return 'SCOUT';
  if (type === 'PHYSIO') return 'PHYSIO';
  if (type === 'DIRECTOR') return 'YOUTH_DIRECTOR';
  return 'HEAD_COACH';
}

export function calculatePlayerWageValuation(input: PlayerWageInput): WageValuation {
  const ovr = clamp(Number(input.ovr ?? 50), 20, 99);
  const potential = clamp(Number(input.potential ?? ovr), ovr, 99);
  const age = clamp(Number(input.age ?? 24), 14, 45);

  // 1. Base ability curve calibrated to 4-tier game economy (OVR 45..67 => ~€2.4K..€18K, OVR 80 => ~€60K)
  let baseAbilityWage: number;
  if (ovr <= 40) {
    baseAbilityWage = 650 + Math.max(0, ovr - 30) * 85;
  } else if (ovr <= 65) {
    baseAbilityWage = 1500 * Math.pow(1.096, ovr - 40);
  } else {
    baseAbilityWage = 1500 * Math.pow(1.096, 25) * Math.pow(1.098, ovr - 65);
  }

  const potGap = Math.max(0, potential - ovr);
  const potentialBonus =
    age <= 23 ? Math.min(0.25, potGap * 0.014) :
    age <= 26 ? Math.min(0.1, potGap * 0.008) : 0;

  const ageFactor =
    age <= 17 ? 0.55 :
    age === 18 ? 0.68 :
    age <= 20 ? 0.82 :
    age <= 23 ? 0.95 :
    age <= 30 ? 1.05 :
    age <= 32 ? 0.96 :
    age <= 34 ? 0.86 : 0.75;

  const youthSquadDiscount = input.isYouthSquad && age <= 20 ? 0.85 : 1.0;
  const abilityFactor = (1 + potentialBonus) * ageFactor * youthSquadDiscount;

  // 2. Reputation factor (1000 baseline => 1.0x, scales up to 1.65x at 10000)
  const reputationFactor = reputationMultiplier(input.reputation, 0.65);

  // 3. Past performance & achievements factor
  const apps = Math.max(0, Number(input.appearances ?? 0));
  const goals = Math.max(0, Number(input.goals ?? 0));
  const assists = Math.max(0, Number(input.assists ?? 0));
  const cleanSheets = Math.max(0, Number(input.cleanSheets ?? 0));
  const avgRating = clamp(Number(input.averageRating ?? 0), 0, 10);
  const motm = Math.max(0, Number(input.motm ?? 0));
  const awardsCount = Math.max(0, Number(input.awardsCount ?? 0));

  let achievementDelta = Math.min(0.08, (apps / 150) * 0.08);
  if (apps >= 5 && avgRating > 0) {
    if (avgRating >= 6.5) {
      achievementDelta += Math.min(0.14, (avgRating - 6.5) * 0.09);
    } else if (apps >= 8 && avgRating < 6.0) {
      achievementDelta -= Math.min(0.05, (6.0 - avgRating) * 0.04);
    }
  }
  if (apps >= 5) {
    if (input.isGoalkeeper) {
      achievementDelta += Math.min(0.12, (cleanSheets / apps) * 0.25);
    } else {
      achievementDelta += Math.min(0.12, ((goals + assists * 0.7) / apps) * 0.18);
    }
  }
  achievementDelta += Math.min(0.06, motm * 0.01);
  achievementDelta += Math.min(0.15, awardsCount * 0.05);
  const achievementFactor = clamp(1 + achievementDelta, 0.95, 1.45);

  // 4. Previous / current competition tier + continental pedigree
  const previousTier = input.previousTier != null && input.previousTier > 0 ? Math.trunc(input.previousTier) : null;
  const continentalBonus =
    input.continentalLevel === 'C1' ? 0.08 :
    input.continentalLevel === 'C2_C3' ? 0.04 : 0;
  const tierFactor = clamp(competitionTierMultiplier(previousTier, 0.96) + continentalBonus, 0.85, 1.28);

  // 5. Context (mentality greed + free-agent willingness)
  const greed = clamp(Number(input.greed ?? 50), 1, 100);
  const greedFactor = 1 + ((greed - 50) / 50) * 0.08;
  const freeAgentFactor = input.isFreeAgent ? 0.92 : 1.0;
  const contextFactor = greedFactor * freeAgentFactor;

  const rawRecommended = baseAbilityWage * abilityFactor * reputationFactor * achievementFactor * tierFactor * contextFactor;
  const currentSalary = Math.max(0, Number(input.currentContractSalary ?? 0));

  let recommendedWage = roundWage(rawRecommended, MIN_PLAYER_WAGE);
  let minAcceptableWage = roundWage(recommendedWage * MIN_ACCEPTABLE_RATIO, MIN_PLAYER_WAGE);

  if (currentSalary > 0 && !input.isFreeAgent) {
    if (input.isRenewal) {
      // Keeping an already generous salary always succeeds on renewal, while aging players accept gentle reductions.
      if (currentSalary >= recommendedWage) {
        const floorForAging = age >= 32 ? Math.max(recommendedWage, currentSalary * 0.85) : currentSalary;
        recommendedWage = roundWage(floorForAging, MIN_PLAYER_WAGE);
        minAcceptableWage = Math.min(
          Math.round(currentSalary),
          roundWage(recommendedWage * MIN_ACCEPTABLE_RATIO, MIN_PLAYER_WAGE),
        );
      }
    } else {
      // Poaching an employed player generally requires matching at least a soft floor of their current deal.
      const transferAnchor = age >= 32 ? currentSalary * 0.85 : currentSalary * 0.95;
      if (transferAnchor > rawRecommended) {
        recommendedWage = roundWage(transferAnchor, MIN_PLAYER_WAGE);
        minAcceptableWage = roundWage(recommendedWage * MIN_ACCEPTABLE_RATIO, MIN_PLAYER_WAGE);
      }
    }
  }

  minAcceptableWage = Math.min(recommendedWage, Math.max(MIN_PLAYER_WAGE, minAcceptableWage));

  return {
    recommendedWage,
    minAcceptableWage,
    breakdown: {
      baseAbilityWage: Math.round(baseAbilityWage),
      abilityFactor: roundTo(abilityFactor),
      reputationFactor: roundTo(reputationFactor),
      achievementFactor: roundTo(achievementFactor),
      tierFactor: roundTo(tierFactor),
      roleFactor: 1,
      contextFactor: roundTo(contextFactor),
      previousTier,
      hasContinentalExperience: input.continentalLevel === 'C1' || input.continentalLevel === 'C2_C3',
    },
  };
}

export function calculateStaffWageValuation(input: StaffWageInput): WageValuation {
  const ovr = clamp(Number(input.ovr ?? 55), 25, 99);
  const potential = clamp(Number(input.potential ?? ovr), ovr, 99);
  const age = clamp(Number(input.age ?? 42), 25, 75);

  // 1. Base head-coach curve calibrated to DB (OVR 58..63 Tier 1-2 => ~€18K..€28K)
  const baseAbilityWage =
    ovr <= 45
      ? 4000 + Math.max(0, ovr - 35) * 350
      : 7500 * Math.pow(1.068, ovr - 45);

  const licenseKey = String(input.coachingLicense || 'B').trim().toUpperCase();
  const licenseFactor = STAFF_LICENSE_MULTIPLIERS[licenseKey] ?? 1.0;
  const potGap = Math.max(0, potential - ovr);
  const potentialBonus = age <= 48 ? Math.min(0.1, potGap * 0.008) : 0;
  const ageFactor = age >= 66 ? 0.92 : 1.0;
  const abilityFactor = licenseFactor * (1 + potentialBonus) * ageFactor;

  const roleKey = normalizeRoleForStaff(input.roleOffered, input.staffType);
  const roleFactor = STAFF_ROLE_WAGE_MULTIPLIERS[roleKey] ?? 0.6;

  // 2. Reputation factor (1000 baseline => 1.0x, scales up to 1.60x at 10000)
  const reputationFactor = reputationMultiplier(input.reputation, 0.6);

  // 3. Past achievements & experience (seasons worked, trophies won at managed clubs, license upgrades)
  const seasonsWorked = Math.max(0, Number(input.seasonsWorked ?? 0));
  const trophiesWon = Math.max(0, Number(input.trophiesWon ?? 0));
  const completedCourses = Math.max(0, Number(input.completedCourses ?? 0));
  const achievementFactor = clamp(
    1 + Math.min(0.12, seasonsWorked * 0.015) + Math.min(0.3, trophiesWon * 0.06) + Math.min(0.05, completedCourses * 0.025),
    1.0,
    1.45,
  );

  // 4. Previous / current competition tier
  const previousTier = input.previousTier != null && input.previousTier > 0 ? Math.trunc(input.previousTier) : null;
  const tierFactor = competitionTierMultiplier(previousTier, 0.95);

  // 5. Free-agent willingness
  const contextFactor = input.isFreeAgent ? 0.92 : 1.0;

  const rawRecommended = baseAbilityWage * abilityFactor * roleFactor * reputationFactor * achievementFactor * tierFactor * contextFactor;
  const currentSalary = Math.max(0, Number(input.currentContractSalary ?? 0));

  let recommendedWage = roundWage(rawRecommended, MIN_STAFF_WAGE);
  let minAcceptableWage = roundWage(recommendedWage * MIN_ACCEPTABLE_RATIO, MIN_STAFF_WAGE);

  if (currentSalary > 0 && !input.isFreeAgent) {
    if (input.isRenewal) {
      if (currentSalary >= recommendedWage) {
        recommendedWage = roundWage(currentSalary, MIN_STAFF_WAGE);
        minAcceptableWage = Math.min(
          Math.round(currentSalary),
          roundWage(recommendedWage * MIN_ACCEPTABLE_RATIO, MIN_STAFF_WAGE),
        );
      }
    } else if (currentSalary * 0.9 > rawRecommended) {
      recommendedWage = roundWage(currentSalary * 0.9, MIN_STAFF_WAGE);
      minAcceptableWage = roundWage(recommendedWage * MIN_ACCEPTABLE_RATIO, MIN_STAFF_WAGE);
    }
  }

  minAcceptableWage = Math.min(recommendedWage, Math.max(MIN_STAFF_WAGE, minAcceptableWage));

  return {
    recommendedWage,
    minAcceptableWage,
    breakdown: {
      baseAbilityWage: Math.round(baseAbilityWage),
      abilityFactor: roundTo(abilityFactor),
      reputationFactor: roundTo(reputationFactor),
      achievementFactor: roundTo(achievementFactor),
      tierFactor: roundTo(tierFactor),
      roleFactor: roundTo(roleFactor),
      contextFactor: roundTo(contextFactor),
      previousTier,
      hasContinentalExperience: false,
    },
  };
}

export function buildStaffRoleWages(
  baseInput: Omit<StaffWageInput, 'roleOffered'>,
): Record<string, { recommendedWage: number; minAcceptableWage: number }> {
  const result: Record<string, { recommendedWage: number; minAcceptableWage: number }> = {};
  for (const role of ALL_STAFF_ROLES) {
    const valuation = calculateStaffWageValuation({ ...baseInput, roleOffered: role });
    result[role] = {
      recommendedWage: valuation.recommendedWage,
      minAcceptableWage: valuation.minAcceptableWage,
    };
  }
  return result;
}

type DbLike = Prisma.TransactionClient | Record<string, any>;

export async function evaluatePlayerWageFromDb(
  db: DbLike,
  playerId: bigint,
  options: {
    isFreeAgent?: boolean;
    isRenewal?: boolean;
    currentContractSalary?: number | null;
  } = {},
): Promise<WageValuation | null> {
  if (typeof (db as any)?.players?.findUnique !== 'function') return null;

  const player = await (db as any).players.findUnique({
    where: { id: playerId },
    select: {
      id: true,
      ovr: true,
      potential: true,
      age: true,
      reputation: true,
      current_club_id: true,
      squad_type: true,
      player_mentality: { select: { greed: true } },
      player_positions: { select: { is_preferred: true, ability: true, positions: { select: { code: true } } } },
      clubs_players_current_club_idToclubs: {
        select: { competitions: { select: { tier: true } } },
      },
    },
  });

  if (!player || player.ovr == null) return null;

  const isFreeAgent = options.isFreeAgent ?? (player.current_club_id == null);
  const preferredPos = Array.isArray(player.player_positions)
    ? [...player.player_positions].sort((a, b) => Number(b.is_preferred) - Number(a.is_preferred) || (b.ability || 0) - (a.ability || 0))[0]
    : null;
  const isGoalkeeper = preferredPos?.positions?.code === 'GK';

  const [stats, awardsCount, recentContracts] = await Promise.all([
    typeof (db as any).player_statistics?.findMany === 'function'
      ? (db as any).player_statistics.findMany({
          where: { player_id: playerId },
          select: {
            appearances: true,
            goals: true,
            assists: true,
            clean_sheets: true,
            average_rating: true,
            motm: true,
            competition_seasons: {
              select: { competitions: { select: { tier: true, competition_type: true } } },
            },
          },
        })
      : Promise.resolve([]),
    typeof (db as any).player_awards?.count === 'function'
      ? (db as any).player_awards.count({ where: { player_id: playerId } })
      : Promise.resolve(0),
    typeof (db as any).player_contracts?.findMany === 'function'
      ? (db as any).player_contracts.findMany({
          where: { player_id: playerId },
          orderBy: [{ id: 'desc' }],
          take: 3,
          select: {
            status: true,
            salary: true,
            clubs_player_contracts_club_idToclubs: {
              select: { competitions: { select: { tier: true } } },
            },
          },
        })
      : Promise.resolve([]),
  ]);

  let appearances = 0;
  let goals = 0;
  let assists = 0;
  let cleanSheets = 0;
  let motm = 0;
  let weightedRatingSum = 0;
  let continentalLevel: 'NONE' | 'C1' | 'C2_C3' = 'NONE';
  let bestStatTier: number | null = null;

  for (const s of stats || []) {
    const apps = Number(s.appearances || 0);
    appearances += apps;
    goals += Number(s.goals || 0);
    assists += Number(s.assists || 0);
    cleanSheets += Number(s.clean_sheets || 0);
    motm += Number(s.motm || 0);
    weightedRatingSum += Number(s.average_rating || 0) * apps;
    const compType = s.competition_seasons?.competitions?.competition_type;
    if (compType === 'CONTINENTAL_CLUB_C1' && apps > 0) {
      continentalLevel = 'C1';
    } else if ((compType === 'CONTINENTAL_CLUB_C2' || compType === 'CONTINENTAL_CLUB_C3') && apps > 0 && continentalLevel === 'NONE') {
      continentalLevel = 'C2_C3';
    }
    const statTier = s.competition_seasons?.competitions?.tier;
    if (apps > 0 && typeof statTier === 'number' && statTier > 0) {
      bestStatTier = bestStatTier == null ? statTier : Math.min(bestStatTier, statTier);
    }
  }

  const averageRating = appearances > 0 ? weightedRatingSum / appearances : 0;
  const activeContract = (recentContracts || []).find((c: any) => c.status === 'ACTIVE');
  const latestContract = (recentContracts || [])[0];
  const currentClubTier = player.clubs_players_current_club_idToclubs?.competitions?.tier ?? null;
  const contractTier =
    activeContract?.clubs_player_contracts_club_idToclubs?.competitions?.tier ??
    latestContract?.clubs_player_contracts_club_idToclubs?.competitions?.tier ??
    null;
  const previousTier = currentClubTier ?? contractTier ?? bestStatTier ?? null;
  const currentContractSalary =
    options.currentContractSalary !== undefined
      ? options.currentContractSalary
      : (activeContract ? Number(activeContract.salary) : null);

  return calculatePlayerWageValuation({
    ovr: Number(player.ovr),
    potential: player.potential != null ? Number(player.potential) : null,
    age: player.age != null ? Number(player.age) : null,
    reputation: player.reputation != null ? Number(player.reputation) : null,
    isFreeAgent,
    isRenewal: options.isRenewal,
    isYouthSquad: player.squad_type === 'YOUTH_U19' || player.squad_type === 'YOUTH_U21',
    isGoalkeeper,
    currentContractSalary,
    previousTier,
    continentalLevel,
    appearances,
    goals,
    assists,
    cleanSheets,
    averageRating,
    motm,
    awardsCount: Number(awardsCount || 0),
    greed: player.player_mentality?.greed != null ? Number(player.player_mentality.greed) : null,
  });
}

export async function evaluateStaffWageFromDb(
  db: DbLike,
  staffId: bigint,
  options: {
    roleOffered?: string | null;
    isFreeAgent?: boolean;
    isRenewal?: boolean;
    currentContractSalary?: number | null;
  } = {},
): Promise<(WageValuation & { baseInput: Omit<StaffWageInput, 'roleOffered'> }) | null> {
  if (typeof (db as any)?.staff?.findUnique !== 'function') return null;

  const staff = await (db as any).staff.findUnique({
    where: { id: staffId },
    select: {
      id: true,
      ovr: true,
      potential: true,
      age: true,
      reputation: true,
      staff_type: true,
      coaching_license: true,
    },
  });

  if (!staff || staff.ovr == null) return null;

  const [contracts, completedCourses] = await Promise.all([
    typeof (db as any).staff_contracts?.findMany === 'function'
      ? (db as any).staff_contracts.findMany({
          where: { staff_id: staffId },
          orderBy: [{ start_date: 'desc' }, { id: 'desc' }],
          select: {
            club_id: true,
            role: true,
            status: true,
            salary: true,
            start_season_id: true,
            end_season_id: true,
            departure_season_number: true,
            clubs: { select: { competitions: { select: { tier: true } } } },
          },
        })
      : Promise.resolve([]),
    typeof (db as any).staff_license_courses?.count === 'function'
      ? (db as any).staff_license_courses.count({ where: { staff_id: staffId, status: 'COMPLETED' } })
      : Promise.resolve(0),
  ]);

  const activeContract = (contracts || []).find((c: any) => c.status === 'ACTIVE');
  const latestContract = (contracts || [])[0];
  const isFreeAgent = options.isFreeAgent ?? !activeContract;

  let seasonsWorked = 0;
  const clubIds = new Set<bigint>();
  for (const c of contracts || []) {
    if (c.club_id != null) clubIds.add(BigInt(c.club_id));
    const startS = Number(c.start_season_id || 1);
    const endS = Number(c.departure_season_number || c.end_season_id || startS);
    seasonsWorked += Math.max(1, endS - startS + 1);
  }

  let trophiesWon = 0;
  if (clubIds.size > 0 && typeof (db as any).club_trophies?.findMany === 'function') {
    const trophies = await (db as any).club_trophies.findMany({
      where: { club_id: { in: [...clubIds] } },
      select: { club_id: true, season_number: true },
    });
    for (const trophy of trophies || []) {
      const matched = (contracts || []).some((c: any) => {
        if (BigInt(c.club_id) !== BigInt(trophy.club_id)) return false;
        const startS = Number(c.start_season_id || 1);
        const endS = Number(c.departure_season_number || c.end_season_id || startS);
        return trophy.season_number >= startS && trophy.season_number <= endS;
      });
      if (matched) trophiesWon++;
    }
  }

  const previousTier =
    activeContract?.clubs?.competitions?.tier ??
    latestContract?.clubs?.competitions?.tier ??
    null;
  const currentContractSalary =
    options.currentContractSalary !== undefined
      ? options.currentContractSalary
      : (activeContract ? Number(activeContract.salary) : null);

  const baseInput: Omit<StaffWageInput, 'roleOffered'> = {
    ovr: Number(staff.ovr),
    potential: staff.potential != null ? Number(staff.potential) : null,
    age: staff.age != null ? Number(staff.age) : null,
    reputation: staff.reputation != null ? Number(staff.reputation) : null,
    staffType: staff.staff_type,
    coachingLicense: staff.coaching_license,
    isFreeAgent,
    isRenewal: options.isRenewal,
    currentContractSalary,
    previousTier,
    seasonsWorked,
    trophiesWon,
    completedCourses: Number(completedCourses || 0),
  };

  const roleOffered = options.roleOffered || activeContract?.role || staff.staff_type;
  const valuation = calculateStaffWageValuation({ ...baseInput, roleOffered });
  return { ...valuation, baseInput };
}
