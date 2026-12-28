import type { EnginePlayer, PlayerStatistics } from './match-engine';
import { ROLE_BEHAVIOURS, RoleBehaviour } from './tactic-normalizer';
import { ActionRoute } from './match-action-policy';

export const MATCH_EXECUTION_MODEL_V2 = 'contextual_actions_v2' as const;

const clamp = (n: number, low: number, high: number) =>
  Math.min(high, Math.max(low, Number.isFinite(n) ? n : low));

const behaviour = (
  pass = 1,
  shoot = 1,
  wide = 1,
  run = 1,
  shield = 1,
  press = 1,
  aerial = 1,
  keeper = 1,
): RoleBehaviour => ({ pass, shoot, wide, run, shield, press, aerial, keeper });

/** Full 36-style catalogue coverage: extends the 23 v2.1–v2.5 roles with the 13 previously unmapped styles. */
export const ROLE_BEHAVIOURS_V2: Readonly<Record<string, RoleBehaviour>> = {
  ...ROLE_BEHAVIOURS,
  INSIDE_FORWARD: behaviour(0.95, 1.4, 0.85, 1.3, 0.9, 1.05, 0.95, 1),
  RAUMDEUTER: behaviour(0.9, 1.35, 0.95, 1.35, 0.85, 0.95, 1.05, 1),
  WIDE_TARGET_FORWARD: behaviour(1.05, 1.15, 1.25, 0.9, 0.95, 1.0, 1.4, 1),
  DEFENSIVE_WINGER: behaviour(1.05, 0.8, 1.3, 1.15, 1.25, 1.4, 1.0, 1),
  ENGANCHE: behaviour(1.5, 0.95, 0.9, 0.7, 0.8, 0.75, 0.9, 1),
  TREQUARTISTA: behaviour(1.35, 1.2, 1.0, 1.15, 0.75, 0.7, 0.9, 1),
  REGISTA: behaviour(1.55, 0.75, 1.05, 0.9, 1.1, 1.0, 0.95, 1),
  SEGUNDO_VOLANTE: behaviour(1.1, 1.15, 0.95, 1.3, 1.2, 1.25, 1.05, 1),
  CARRILERO: behaviour(1.15, 0.85, 1.2, 1.15, 1.25, 1.2, 1.0, 1),
  ROAMING_PLAYMAKER: behaviour(1.45, 0.95, 1.05, 1.25, 1.05, 1.15, 0.95, 1),
  HALF_BACK: behaviour(1.1, 0.55, 0.85, 0.75, 1.5, 1.1, 1.15, 1),
  INVERTED_FULLBACK: behaviour(1.2, 0.75, 0.9, 1.05, 1.25, 1.15, 1.0, 1),
  OVERLAPPING_CB: behaviour(1.15, 0.8, 1.2, 1.2, 1.1, 1.05, 1.15, 1),
};

const roleCacheV2 = new WeakMap<EnginePlayer, { signature: string; value: RoleBehaviour }>();

export function playerRoleV2(p: EnginePlayer): RoleBehaviour {
  const signature = `${p.role}:${p.traits.primary_style}:${p.traits.secondary_style}`;
  const previous = roleCacheV2.get(p);
  if (previous?.signature === signature) return previous.value;
  const primary =
    ROLE_BEHAVIOURS_V2[p.role] ||
    ROLE_BEHAVIOURS_V2[String(p.traits.primary_style)] ||
    behaviour();
  const secondary = ROLE_BEHAVIOURS_V2[String(p.traits.secondary_style)];
  const value = Object.fromEntries(
    Object.entries(primary).map(([key, n]) => [key, n * 0.8 + (secondary?.[key] ?? n) * 0.2]),
  ) as unknown as RoleBehaviour;
  roleCacheV2.set(p, { signature, value });
  return value;
}

const ATTACK_ROLES = new Set([
  'POACHER',
  'ADVANCED_FORWARD',
  'TARGET_MAN',
  'WIDE_TARGET_FORWARD',
  'INSIDE_FORWARD',
  'INVERTED_WINGER',
  'TRADITIONAL_WINGER',
  'SHADOW_STRIKER',
  'PRESSING_FORWARD',
  'RAUMDEUTER',
  'TREQUARTISTA',
  'ATTACKING_FULLBACK',
  'COMPLETE_WINGBACK',
  'OVERLAPPING_CB',
]);

const CONTROL_ROLES = new Set([
  'ADVANCED_PLAYMAKER',
  'DEEP_LYING_PLAYMAKER',
  'WIDE_PLAYMAKER',
  'ROAMING_PLAYMAKER',
  'REGISTA',
  'ENGANCHE',
  'TREQUARTISTA',
  'FALSE_NINE',
  'FALSE_9',
  'BOX_TO_BOX',
  'MEZZALA',
  'CARRILERO',
  'SEGUNDO_VOLANTE',
  'BALL_PLAYING_DEFENDER',
  'INVERTED_FULLBACK',
]);

const DEFENSE_ROLES = new Set([
  'ANCHOR_MAN',
  'HALF_BACK',
  'BALL_WINNING_MIDFIELDER',
  'DEFENSIVE_WINGER',
  'CARRILERO',
  'NO_NONSENSE_CB',
  'SWEEPER_LIBERO',
  'BALL_PLAYING_DEFENDER',
  'INVERTED_FULLBACK',
  'STOPPER',
  'COVER',
  'DEFENSIVE',
  'SWEEPER',
]);

/** Full-catalogue role bonus so none of the 36 play styles silently fall through. */
export function roleFactorV2(
  p: EnginePlayer,
  mode: 'attack' | 'defense' | 'control',
  hasTightMarking: boolean,
): number {
  const effectiveRole = (
    p.role === 'STANDARD' ? String(p.traits.primary_style || '') : p.role
  ).toUpperCase();
  const matches =
    (mode === 'attack' && ATTACK_ROLES.has(effectiveRole)) ||
    (mode === 'control' && CONTROL_ROLES.has(effectiveRole)) ||
    (mode === 'defense' && DEFENSE_ROLES.has(effectiveRole));

  return (
    1 +
    (matches ? 0.07 : 0) +
    (mode === 'defense' && hasTightMarking ? 0.04 : 0) +
    ((p.duty === 'ATTACK' && mode === 'attack') || (p.duty === 'DEFEND' && mode === 'defense')
      ? 0.05
      : 0)
  );
}

export interface LeadManagementProfile {
  /** Multiplier applied to attacking power when conserving energy with a big lead. */
  attackScale: number;
  /** Multiplier applied to chance creation urgency (stops relentless piling-on at 3-0+). */
  chanceScale: number;
  /** Slight control bonus from calm ball retention when seeing out a big lead. */
  controlScale: number;
  /** Reduction to effective tempo (lowers urgency and fitness burn). */
  tempoReduction: number;
  /** Reduction to effective pressing intensity. */
  pressingReduction: number;
  /** Whether the coach should actively dial down attacking mentality at the next check. */
  shouldEaseMentality: boolean;
}

/**
 * When a team leads by 3+ goals, real teams ease off reckless attacking, slow the tempo,
 * circulate possession calmly, and conserve energy — preventing unrealistic 8-0 / 10-0 blowouts
 * without distorting 1-goal or 2-goal tactical matches.
 */
export function leadManagementProfile(goalLead: number): LeadManagementProfile {
  if (goalLead < 3) {
    return {
      attackScale: 1,
      chanceScale: 1,
      controlScale: 1,
      tempoReduction: 0,
      pressingReduction: 0,
      shouldEaseMentality: false,
    };
  }
  if (goalLead === 3) {
    return {
      attackScale: 0.9,
      chanceScale: 0.78,
      controlScale: 1.04,
      tempoReduction: 12,
      pressingReduction: 10,
      shouldEaseMentality: true,
    };
  }
  if (goalLead === 4) {
    return {
      attackScale: 0.82,
      chanceScale: 0.62,
      controlScale: 1.07,
      tempoReduction: 20,
      pressingReduction: 16,
      shouldEaseMentality: true,
    };
  }
  return {
    attackScale: 0.75,
    chanceScale: 0.48,
    controlScale: 1.09,
    tempoReduction: 26,
    pressingReduction: 22,
    shouldEaseMentality: true,
  };
}

export interface TeamFoulWeightInput {
  /** Share of possession actions the team has had (0..1); defending more increases foul burden. */
  possessionShare: number;
  pressing: number;
  instructions: string[];
  coachDiscipline: number;
  averageFitness: number;
}

/** Contextual foul propensity weight replacing the blind 50/50 coin flip. */
export function teamFoulWeight(input: TeamFoulWeightInput): number {
  const defendingShare = clamp(1 - input.possessionShare, 0.22, 0.78);
  const pressingFactor = 0.72 + clamp(input.pressing, 0, 100) / 175;
  const has = (code: string) => input.instructions.includes(code);
  const instructionFactor =
    (has('GET_STUCK_IN') ? 1.28 : has('STAY_ON_FEET_DEF') ? 0.76 : 1) *
    (has('COUNTER_PRESS') ? 1.12 : has('REGROUP_DEFENCE') ? 0.92 : 1);
  const disciplineFactor = 1 + (50 - clamp(input.coachDiscipline, 0, 100)) / 320;
  const fatigueFactor = 1 + (100 - clamp(input.averageFitness, 0, 100)) / 420;
  return Math.max(
    0.15,
    defendingShare * pressingFactor * instructionFactor * disciplineFactor * fatigueFactor,
  );
}

/** Combined tick foul probability scaled smoothly by both sides' aggressiveness. */
export function tickFoulProbability(homeWeight: number, awayWeight: number): number {
  const avgWeight = (homeWeight + awayWeight) / 2;
  // Baseline ~0.50 defendingShare * ~1.0 pressing = 0.50 -> ~0.19 foul rate per tick.
  return clamp(0.19 * (avgWeight / 0.5), 0.13, 0.26);
}

/** Dribble probability consistent with both WORK_BALL_INTO_BOX and TIKI_TAKA_CONTROL. */
export function dribbleProbabilityV2(p: EnginePlayer, retain: boolean): number {
  const cutsInside = !!p.traits.cuts_inside || p.instructions.includes('cuts_inside');
  return clamp(0.15 * playerRoleV2(p).run + (cutsInside ? 0.04 : 0) - (retain ? 0.04 : 0), 0.04, 0.38);
}

/**
 * Preferred foot bonus/penalty for finishing and crossing based on pitch flank and style.
 * Neutral when preferredFoot is omitted (old snapshots / tests without foot data).
 */
export function preferredFootModifier(
  p: Pick<EnginePlayer, 'preferredFoot' | 'coordinates' | 'role' | 'traits' | 'instructions'>,
  context: { action: 'SHOOT' | 'CROSS'; route?: ActionRoute },
): number {
  const foot = p.preferredFoot?.toUpperCase();
  if (!foot) return 1;
  if (foot === 'BOTH') return 1.025;

  const x = Number.isFinite(p.coordinates?.x) ? clamp(p.coordinates.x, 0, 100) : 50;
  const onLeft = x < 40;
  const onRight = x > 60;
  const inverted =
    !!p.traits.cuts_inside ||
    ['INSIDE_FORWARD', 'INVERTED_WINGER'].includes(p.role) ||
    ['INSIDE_FORWARD', 'INVERTED_WINGER'].includes(String(p.traits.primary_style || ''));

  if (context.action === 'SHOOT') {
    // Inverted winger cutting inside onto strong foot gets a better shooting angle.
    if (inverted && ((onLeft && foot === 'RIGHT') || (onRight && foot === 'LEFT'))) {
      return 1.035;
    }
    if (onLeft && foot === 'RIGHT' && context.route === 'WIDE') return 0.985;
    if (onRight && foot === 'LEFT' && context.route === 'WIDE') return 0.985;
    return 1;
  }

  // Natural-footed wide player delivers stronger crosses from their flank.
  if ((onLeft && foot === 'LEFT') || (onRight && foot === 'RIGHT')) return 1.035;
  if ((onLeft && foot === 'RIGHT') || (onRight && foot === 'LEFT')) return 0.975;
  return 1;
}

/**
 * Captain rally factor when trailing: a strong leader (leadership >= 80) lifts the squad,
 * complementing the small baseline leadership effect.
 */
export function captainRallyFactor(captainLeadership: number | null, trailing: boolean): number {
  if (captainLeadership == null) return 1;
  const base = 1 + (clamp(captainLeadership, 0, 100) - 50) / 2000;
  if (!trailing || captainLeadership < 80) return base;
  // Leadership 80..100 adds +2.0%..+4.0% rallying boost while trailing.
  return base + 0.02 + ((clamp(captainLeadership, 80, 100) - 80) / 20) * 0.02;
}

export interface CornerResolution {
  createsShot: boolean;
  keeperClaimed: boolean;
}

/** Resolves whether a corner delivery beats the goalkeeper/markers to create a box header/shot. */
export function resolveCornerOutcome(
  takerCrossSkill: number,
  aerialAttackSkill: number,
  aerialDefenseSkill: number,
  keeperAerialSkill: number,
  rng: () => number,
): CornerResolution {
  const claimChance = clamp(0.28 + (keeperAerialSkill - takerCrossSkill) / 280, 0.14, 0.45);
  if (rng() < claimChance) {
    return { createsShot: false, keeperClaimed: true };
  }
  const shotChance = clamp(
    0.44 + (takerCrossSkill * 0.45 + aerialAttackSkill * 0.55 - aerialDefenseSkill) / 240,
    0.2,
    0.66,
  );
  return { createsShot: rng() < shotChance, keeperClaimed: false };
}

export interface FreeKickPlan {
  directShot: boolean;
}

/** Chooses between a direct free-kick shot on goal and an indirect delivery into the box. */
export function resolveFreeKickPlan(
  takerDirectSkill: number,
  takerCrossSkill: number,
  rng: () => number,
): FreeKickPlan {
  const directChance = clamp(0.4 + (takerDirectSkill - takerCrossSkill) / 220, 0.22, 0.6);
  return { directShot: rng() < directChance };
}

export interface SubstitutionCandidateView {
  id: string;
  position: string;
  fitnessEnd: number;
  yellowCards: number;
  temperament: number;
  divesIntoTackles: boolean;
  minutes: number;
  goals: number;
  assists: number;
  fouls: number;
  passes: number;
  passesCompleted: number;
  dribbles: number;
  dribblesWon: number;
  tackles: number;
  tacklesWon: number;
  shots: number;
}

export interface SmartSubstitutionContext {
  minute: number;
  scoreDiff: number; // ownScore - opponentScore
  coachDecisions: number;
  hasGetStuckIn: boolean;
}

/**
 * Scores active outfield players for substitution urgency combining:
 * 1. Fatigue (primary trigger)
 * 2. Second-yellow / dismissal risk (yellow card + hot-headed/aggressive)
 * 3. Tactical / underperformance need (trailing or protecting a big lead late)
 */
export function scoreSubstitutionUrgency(
  candidate: SubstitutionCandidateView,
  ctx: SmartSubstitutionContext,
): number {
  const fatigueThreshold = 76 + ctx.coachDecisions / 12;
  let urgency = 0;

  if (candidate.fitnessEnd < fatigueThreshold) {
    urgency += (fatigueThreshold - candidate.fitnessEnd) * 1.4;
  }

  // Smart coaches protect booked, aggressive/temperamental players from a second yellow.
  if (candidate.yellowCards === 1 && ctx.minute >= 55 && ctx.coachDecisions >= 45) {
    const hotHeaded = candidate.temperament < 50 ? (50 - candidate.temperament) * 0.45 : 0;
    const reckless = (candidate.divesIntoTackles ? 12 : 0) + (ctx.hasGetStuckIn ? 6 : 0);
    const foulRisk = Math.min(10, candidate.fouls * 3);
    const cardRisk = (hotHeaded + reckless + foulRisk) * (ctx.coachDecisions / 80);
    if (cardRisk >= 10) urgency += cardRisk;
  }

  // Late tactical / poor-performance adjustment when trailing or protecting a big lead.
  if (ctx.minute >= 65 && ctx.coachDecisions >= 50) {
    const passMissed = candidate.passes - candidate.passesCompleted;
    const poorForm =
      candidate.goals === 0 &&
      candidate.assists === 0 &&
      (passMissed >= 5 || (candidate.dribbles >= 3 && candidate.dribblesWon === 0));
    if (poorForm && ctx.scoreDiff <= 0) {
      urgency += 12;
    }
    // When trailing late, refresh forwards/attacking mids who haven't scored yet.
    const isAttacker = ['ST', 'SS', 'LW', 'RW', 'AM', 'LAM', 'RAM'].includes(candidate.position);
    if (ctx.scoreDiff < 0 && ctx.minute >= 70 && isAttacker && candidate.goals === 0 && candidate.fitnessEnd < 88) {
      urgency += 10;
    }
    // When protecting a 3+ goal lead late, rotate key tired legs earlier.
    if (ctx.scoreDiff >= 3 && ctx.minute >= 70 && candidate.fitnessEnd < 86) {
      urgency += 9;
    }
  }

  return urgency;
}

/** Suggests an adapted duty for a tactical substitute based on match state. */
export function tacticalSubDuty(
  outgoingDuty: string,
  position: string,
  scoreDiff: number,
  minute: number,
  coachDecisions: number,
): string {
  if (position === 'GK' || coachDecisions < 50 || minute < 65) return outgoingDuty;
  const isAttackerOrMid = !['CB', 'SW'].includes(position);
  if (scoreDiff < 0 && minute >= 70 && isAttackerOrMid) return 'ATTACK';
  if (scoreDiff >= 2 && minute >= 70 && ['DM', 'CM', 'LB', 'RB', 'LWB', 'RWB', 'CB', 'SW'].includes(position)) {
    return 'DEFEND';
  }
  return outgoingDuty;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Enhanced v2.6 player rating:
 * - Rewards `interceptions` so defenders & defensive midfielders aren't undervalued.
 * - Scales the team-win bonus by minutes played (full bonus at >= 30 mins) so late cameos stay realistic.
 */
export function calculatePlayerRatingV2(
  s: PlayerStatistics,
  context: { isGoalkeeper: boolean; isDefender: boolean; teamWon: boolean },
): number {
  if (!s.minutes) return 0;
  const winBonus = context.teamWon ? Math.min(1, s.minutes / 30) * 0.25 : 0;
  return round2(
    clamp(
      6 +
        s.goals * 0.85 +
        s.assists * 0.5 +
        s.keyPasses * 0.035 +
        s.tacklesWon * 0.08 +
        s.interceptions * 0.07 +
        s.saves * 0.12 +
        (s.passesCompleted - (s.passes - s.passesCompleted) * 2) * 0.006 +
        s.dribblesWon * 0.04 -
        s.yellowCards * 0.18 -
        s.redCards * 1.2 -
        (context.isGoalkeeper ? s.goalsConceded * 0.25 : s.goalsConceded * 0.08) +
        winBonus +
        (s.cleanSheet && (context.isGoalkeeper || context.isDefender) ? 0.3 : 0),
      1,
      10,
    ),
  );
}
