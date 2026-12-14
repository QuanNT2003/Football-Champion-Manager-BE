import type { EnginePlayer } from './match-engine';
import type { MatchupEffects } from './tactical-matchups';
import { playerRole } from './tactic-normalizer';
import { positionAbilityAt, roleExecutionFactor } from './player-suitability';

export const MATCH_EXECUTION_MODEL = 'contextual_actions_v1' as const;
export type ActionRoute = 'CENTRE' | 'WIDE' | 'SPACE';
export type ShotZone = 'BOX' | 'EDGE' | 'DISTANCE';
const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, Number.isFinite(n) ? n : low));
const mental = (p: EnginePlayer, key: string) => clamp(p.mentality[key] ?? 50, 0, 100);
const attribute = (p: EnginePlayer, key: string) => clamp(p.attributes[key] ?? p.ovr, 0, 100);
const has = (p: EnginePlayer, code: string) => !!p.traits[code] || p.instructions.includes(code);

export function captainScore(p: EnginePlayer): number {
  return mental(p, 'leadership') * .45 + mental(p, 'determination') * .25 + mental(p, 'loyalty') * .20 + mental(p, 'pressure_handling') * .10;
}
/** Caller supplies only players still on the pitch, including any substitute just introduced. */
export function chooseCaptain(players: EnginePlayer[]): EnginePlayer | undefined {
  return [...players].sort((a, b) => captainScore(b) - captainScore(a) || a.id.localeCompare(b.id))[0];
}

/** A bounded execution advantage, not another player-selection weight or team/OVR bonus. */
export function speedAdvantage(attacking: number, defending: number, route: ActionRoute): number {
  const limit = route === 'SPACE' ? .14 : route === 'WIDE' ? .10 : .08;
  return clamp((attacking - defending) / 500, -limit, limit);
}
export function positionDepth(p: EnginePlayer): number {
  if (Number.isFinite(p.coordinates?.y)) return clamp(p.coordinates.y, 0, 100);
  return ['ST', 'SS', 'LW', 'RW', 'LAM', 'RAM'].includes(p.position) ? 82 : p.position === 'AM' ? 70
    : ['CB', 'SW', 'LB', 'RB', 'LWB', 'RWB'].includes(p.position) ? 30 : 55;
}
export function receptionWeight(p: EnginePlayer, route: ActionRoute): number {
  const depth = positionDepth(p), width = Math.abs((p.coordinates?.x ?? 50) - 50) / 50;
  return route === 'WIDE' ? .7 + width : route === 'SPACE' ? .5 + depth / 65 : 1.3 - width * .4;
}
export function dribbleProbability(p: EnginePlayer, retain: boolean): number {
  return clamp(.15 * playerRole(p).run + (has(p, 'cuts_inside') ? .04 : 0) - (retain ? .04 : 0), .04, .38);
}

/** Offside belongs to the intended receiver at delivery time, before a dribble or shot. */
export function offsideProbability(receiver: EnginePlayer, context: {
  route: ActionRoute; defensiveLine: number; offsideTrap: boolean; passerDepth: number;
}): number {
  const depth = positionDepth(receiver) + (context.route === 'SPACE' ? 12 : 0);
  if (depth < 66 || depth <= context.passerDepth + (context.route === 'SPACE' ? 0 : 8)) return 0;
  return clamp(.006 + clamp(context.defensiveLine, 0, 100) / 3000 + (context.route === 'SPACE' ? .012 : 0) +
    (context.offsideTrap ? .025 : 0) - (has(receiver, 'beats_offside') ? .012 : 0), .003, .10);
}

export interface ShotContext {
  route: ActionRoute; delivered: boolean; dribbled: boolean; setPiece: boolean;
  tempo: number; passingStyle: string; earlyCross?: boolean;
}
export function shotZone(p: EnginePlayer, route: ActionRoute): ShotZone {
  const depth = positionDepth(p) + (route === 'SPACE' ? 12 : 0);
  return depth >= 78 ? 'BOX' : depth >= 64 ? 'EDGE' : 'DISTANCE';
}
export function longShotProbability(p: EnginePlayer, zone: ShotZone): number {
  const base = zone === 'BOX' ? .025 : zone === 'EDGE' ? .16 : .45;
  return clamp(base + (has(p, 'shoots_distance') ? .18 : 0) + (has(p, 'SHOOT_ON_SIGHT') ? .18 : 0) +
    (attribute(p, 'lsh') - attribute(p, 'fin')) / 600 - (has(p, 'WORK_BALL_INTO_BOX') ? .12 : 0), .01, .80);
}
/** Traits bias a feasible action. They cannot turn a cross/near-goal reception into a mandatory long shot. */
export function chooseContextualShot(p: EnginePlayer, context: ShotContext, rng: () => number) {
  const zone = shotZone(p, context.route);
  const earlyCross = !!context.earlyCross;
  // Set pieces remain the existing coarse delivery model; a full restart engine is a later milestone.
  const header = !context.dribbled && (context.setPiece || context.delivered && (context.route === 'WIDE' || earlyCross)) &&
    rng() < (earlyCross ? .65 : .5);
  const long = !header && rng() < longShotProbability(p, zone);
  const quickDelivery = context.delivered && !context.dribbled && zone === 'BOX' &&
    (context.route === 'WIDE' || earlyCross || context.tempo >= 60 || ['DIRECT', 'LONG'].includes(context.passingStyle));
  const firstTime = !long && !header && quickDelivery && rng() < (has(p, 'first_time_shots') ? .45 : .12);
  const placed = !header && !long && !firstTime && zone !== 'DISTANCE' && has(p, 'places_shots');
  return { header, long, firstTime, placed, shotType: header ? 'HEADER' : long ? 'LONG_RANGE' : placed ? 'PLACED' : 'OPEN_PLAY' };
}

function assignmentScore(p: EnginePlayer, role: string, keys: string[]): number {
  const technical = keys.reduce((sum, key) => sum + attribute(p, key), 0) / keys.length;
  return technical * (.72 + positionAbilityAt(p, p.position) / 100 * .28) * roleExecutionFactor({ ...p, role }) *
    (.65 + clamp(p.status.fitness, 0, 100) / 100 * .35);
}
/** Reads the current roster/fitness, never future events or hidden opponent attributes. */
export function contextualPlayerAdjustment(players: EnginePlayer[], problem: MatchupEffects): { id: string; role: string; duty: string } | null {
  if (problem.pressure ? problem.pressure.total <= .25 : problem.total <= .025) return null;
  const ids = problem.mitigationIds;
  const best = (candidates: EnginePlayer[], role: string | null, keys: string[]) => [...candidates].sort((a, b) =>
    assignmentScore(b, role || b.role, keys) - assignmentScore(a, role || a.role, keys) || a.id.localeCompare(b.id))[0];
  if (ids.some(id => ['M02', 'M03', 'M06'].includes(id))) {
    const defender = best(players.filter(p => ['DM', 'LB', 'RB', 'LWB', 'RWB'].includes(p.position) && p.duty === 'ATTACK'),
      null, ['tac', 'mar', 'pos', 'wor']);
    if (defender) return { id: defender.id, role: defender.role, duty: 'DEFEND' };
  }
  if (ids.some(id => ['M01', 'M04'].includes(id))) {
    const keys = ['pas', 'vis', 'fir', 'dec', 'cmp'];
    const forward = best(players.filter(p => p.position === 'ST' && p.role !== 'FALSE_NINE'), 'FALSE_NINE', keys);
    // A formation response does not justify assigning a specialist job to an incapable player.
    if (forward && assignmentScore(forward, 'FALSE_NINE', keys) >= 45) return { id: forward.id, role: 'FALSE_NINE', duty: 'SUPPORT' };
  }
  if (ids.includes('M10')) {
    const outlet = best(players.filter(p => ['ST', 'SS', 'LW', 'RW'].includes(p.position) && p.duty === 'DEFEND'),
      null, ['fir', 'pas', 'otb', 'dec']);
    if (outlet) return { id: outlet.id, role: outlet.role, duty: 'SUPPORT' };
  }
  return null;
}
