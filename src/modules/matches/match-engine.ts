import { simulateMatchEngine as simulatePreviousV25 } from './match-engine.v2-5';
import { effectiveTactic, normalizeInstructions, normalizeTeam } from './tactic-normalizer';
import { matchupEffects, structuralFactor, TacticalState, transitionSpace } from './tactical-matchups';
import { decidePossession, defensivePolicy, keeperPolicy } from './player-decision-policy';
import { TACTICAL_RULEBOOK } from './tactical-rulebook';
import { TACTICAL_RULEBOOK_V2 } from './tactical-rulebook-v2';
import { tacticalLeverage } from './tactical-dominance';
import { tacticalAdvice } from './coaching-adaptation';
import { PLAYER_FIT_MODEL, positionAbilityAt, roleExecutionFactor } from './player-suitability';
import {
  MATCH_EXECUTION_MODEL,
  chooseCaptain,
  chooseContextualShot,
  contextualPlayerAdjustment,
  offsideProbability,
  positionDepth,
  receptionWeight,
  speedAdvantage,
  ActionRoute,
} from './match-action-policy';
import {
  MATCH_EXECUTION_MODEL_V2,
  calculatePlayerRatingV2,
  captainRallyFactor,
  dribbleProbabilityV2,
  leadManagementProfile,
  playerRoleV2,
  preferredFootModifier,
  resolveCornerOutcome,
  resolveFreeKickPlan,
  roleFactorV2,
  scoreSubstitutionUrgency,
  tacticalSubDuty,
  teamFoulWeight,
  tickFoulProbability,
} from './match-engine-v2-6-policy';

/** Pure, seeded match simulation. Coefficients are game balance defaults, not real-world forecasts. */
export const MATCH_ENGINE_VERSION = '2.6.0';
export const MATCH_CARD_RATE = 2 / 3;
export const USER_CLUB_ATTRIBUTE_BONUS = 14;
export const ELITE_AI_CLUB_ATTRIBUTE_BONUS = 8;
// Strictly below 24 points, including extra time and integer persistence.
export const MAX_MATCH_FITNESS_LOSS = 23;
export const ATTRIBUTE_KEYS = [
  'pac', 'acc', 'sta', 'str', 'agi', 'bal', 'jum', 'fin', 'lsh', 'hea', 'dri', 'fir', 'pas', 'cro',
  'tec', 'tac', 'mar', 'vis', 'dec', 'cmp', 'pos', 'otb', 'wor', 'gk_ref', 'gk_han', 'gk_aer', 'gk_ooo', 'gk_kic',
] as const;
export type AttributeKey = typeof ATTRIBUTE_KEYS[number];
export interface EnginePlayer {
  id: string; name: string; position: string; formationPositionId: string | null;
  role: string; duty: string; started: boolean; shirtNumber: number | null;
  ovr: number; positionAbility: number; isCaptain: boolean;
  preferredFoot?: string | null;
  positionAbilities?: Record<string, number>;
  attributes: Partial<Record<AttributeKey, number>>;
  mentality: Record<string, number>;
  traits: Record<string, number | string | null>;
  status: { condition: number; fitness: number; fatigue: number; morale: number; form: number; sharpness: number };
  instructions: string[];
  coordinates?: { x: number; y: number };
}
export interface EngineCoach {
  id: string; name: string; role: string; squadType: string; attributes: Record<string, number>;
}
export interface EngineTactic {
  mentality: string; tempo: number; passingStyle: string; pressing: number; defensiveLine: number;
}
export interface EngineTeam {
  id: string; name: string; hasUser: boolean; isEliteAi?: boolean; squadType: string;
  tactic: EngineTactic; players: EnginePlayer[]; coaches: EngineCoach[];
  formationCode?: string; tacticalStyle?: string; instructions?: string[];
}
export interface EngineRules {
  knockout: boolean; decidingLeg: boolean; extraTime: boolean; penalties: boolean;
  aggregateHome: number; aggregateAway: number;
  awayGoals?: boolean; priorHomeAwayGoals?: number; priorAwayAwayGoals?: number;
}
export interface EngineInput {
  seed: number; home: EngineTeam; away: EngineTeam; rules: EngineRules;
  config?: { userAttributeBonus?: number; eliteAiAttributeBonus?: number; injuryRate?: number; homeAdvantage?: number;
    cardRate?: number; // Omitted in old snapshots: preserve their original card probability.
    playerFitModel?: typeof PLAYER_FIT_MODEL;
    executionModel?: typeof MATCH_EXECUTION_MODEL | typeof MATCH_EXECUTION_MODEL_V2;
    tacticalModel?: 'legacy' | 'contextual_v1' | 'contextual_v2'; rulesetVersion?: string; rulesetHash?: string };
}
export type MatchPhase = 'FIRST_HALF' | 'SECOND_HALF' | 'EXTRA_FIRST' | 'EXTRA_SECOND' | 'SHOOTOUT';
export interface EngineEvent {
  sequence: number; minute: number; addedTime: number; elapsed: number; phase: MatchPhase;
  eventType: string; clubId: string | null; playerId: string | null; relatedPlayerId: string | null;
  data: Record<string, string | number | boolean | null>;
}
export interface TeamStatistics {
  possession: number; possessionActions: number; shots: number; shotsOnTarget: number; shotsBlocked: number;
  xG: number; passes: number; passesCompleted: number; passAccuracy: number; tackles: number;
  tacklesWon: number; fouls: number; corners: number; offsides: number; saves: number;
  yellowCards: number; redCards: number; substitutions: number; injuries: number;
}
export interface PlayerStatistics {
  minutes: number; goals: number; assists: number; shots: number; shotsOnTarget: number; xG: number;
  passes: number; passesCompleted: number; keyPasses: number; dribbles: number; dribblesWon: number;
  tackles: number; tacklesWon: number; interceptions: number; saves: number; goalsConceded: number;
  fouls: number; yellowCards: number; redCards: number; rating: number; cleanSheet: boolean;
  fitnessStart: number; fitnessEnd: number; fatigueEnd: number;
  enteredMinute: number | null; leftMinute: number | null; injured: boolean; injuryDays: number;
}
export interface EnginePlayerResult { player: EnginePlayer; stats: PlayerStatistics; finalPosition: string; formationPositionId: string | null; }
export interface CoachingEffects {
  attack: number; defense: number; control: number; goalkeeping: number; motivation: number;
  fitness: number; discipline: number; decisions: number; injuryPrevention: number;
  rehabilitation: number;
  headCoachId: string | null; assistantIds: string[];
}
export interface EngineTeamResult {
  id: string; statistics: TeamStatistics; players: EnginePlayerResult[]; coaching: CoachingEffects;
}
export interface EngineResult {
  version: string; seed: number; duration: number;
  homeScore: number; awayScore: number; homeRegularScore: number; awayRegularScore: number;
  homeExtraScore: number | null; awayExtraScore: number | null;
  homePenaltyScore: number | null; awayPenaltyScore: number | null;
  resultType: 'REGULAR' | 'EXTRA_TIME' | 'PENALTIES' | 'WALKOVER'; winnerClubId: string | null;
  aggregateHome: number; aggregateAway: number; motmPlayerId: string;
  events: EngineEvent[]; home: EngineTeamResult; away: EngineTeamResult;
}

export const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, Number.isFinite(n) ? n : low));
const value = (record: Record<string, unknown> | undefined, key: string, fallback = 50) => clamp(Number(record?.[key] ?? fallback), 0, 100);
const average = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0) / Math.max(1, numbers.length);
const round = (n: number) => Math.round(n * 100) / 100;
export function seededRandom(seed: number) {
  let state = seed >>> 0;
  return () => {
    state += 0x6D2B79F5;
    let n = Math.imul(state ^ state >>> 15, 1 | state);
    n ^= n + Math.imul(n ^ n >>> 7, 61 | n);
    return ((n ^ n >>> 14) >>> 0) / 4294967296;
  };
}

/** One head coach and at most two relevant assistants; hiring duplicates cannot stack bonuses. */
export function coachingEffects(team: EngineTeam): CoachingEffects {
  const youth = team.squadType.startsWith('YOUTH');
  const relevant = team.coaches.filter(c => {
    const youthRole = c.role.endsWith('_YOUTH');
    return youth ? c.squadType === team.squadType || (youthRole && c.squadType === 'FIRST_TEAM')
      : !youthRole && c.squadType === 'FIRST_TEAM';
  });
  if (youth && !relevant.some(c => ['HEAD_COACH_YOUTH', 'HEAD_COACH'].includes(c.role))) {
    const senior = team.coaches.find(c => c.role === 'HEAD_COACH' && c.squadType === 'FIRST_TEAM');
    if (senior) relevant.push(senior);
  }
  const ranked = (roles: string[]) => relevant.filter(c => roles.includes(c.role)).sort((a, b) =>
    value(b.attributes, 'tactical') + value(b.attributes, 'judge_ability') - value(a.attributes, 'tactical') - value(a.attributes, 'judge_ability') || a.id.localeCompare(b.id));
  const head = ranked(youth ? ['HEAD_COACH_YOUTH', 'HEAD_COACH'] : ['HEAD_COACH'])[0];
  const assistants = ranked(youth ? ['ASSISTANT_COACH_YOUTH', 'ASSISTANT_COACH'] : ['ASSISTANT_COACH']).slice(0, 2);
  const skill = (keys: string[], specialist?: string) => {
    const score = (coach: EngineCoach) => average(keys.map(k => value(coach?.attributes, k, 35)));
    const h = head ? score(head) : 35;
    const a = assistants.length ? average(assistants.map(score)) : 35;
    const specialists = relevant.filter(c => c.role === specialist);
    const s = specialists.length ? Math.max(...specialists.map(score)) : (h * .65 + a * .35);
    return h * .55 + a * .30 + s * .15;
  };
  const medicalSkill = (keys: string[]) => {
    const score = (coach: EngineCoach) => average(keys.map(k => value(coach?.attributes, k, 35)));
    const h = head ? score(head) : 35;
    const a = assistants.length ? average(assistants.map(score)) : 35;
    const directors = team.coaches.filter(c => c.role === 'PHYSIO_DIRECTOR');
    const physios = relevant.filter(c => c.role === 'PHYSIO');
    const fallbackPhysios = physios.length ? physios : team.coaches.filter(c => c.role === 'PHYSIO');
    const d = directors.length ? Math.max(...directors.map(score)) : null;
    const p = fallbackPhysios.length ? Math.max(...fallbackPhysios.map(score)) : null;
    if (d !== null && p !== null) return d * .45 + p * .40 + h * .15;
    if (d !== null) return d * .65 + h * .25 + a * .10;
    if (p !== null) return p * .65 + h * .25 + a * .10;
    return h * .55 + a * .30 + 35 * .15;
  };
  return {
    attack: skill(['attacking', 'technical']), defense: skill(['defending', 'tactical']),
    control: skill(['tactical', 'tac_knowledge', 'technical']), goalkeeping: skill(['gk_stopping', 'technical'], 'GOALKEEPING_COACH'),
    motivation: skill(['motivating', 'man_management', 'determination']),
    fitness: skill(['fitness', 'sports_science'], 'FITNESS_COACH'), discipline: skill(['discipline', 'man_management']),
    decisions: skill(['judge_ability', 'tac_knowledge', 'adaptability']),
    injuryPrevention: medicalSkill(['injury_prevent', 'physiotherapy', 'sports_science']),
    rehabilitation: medicalSkill(['rehabilitation', 'physiotherapy']),
    headCoachId: head?.id || null, assistantIds: assistants.map(c => c.id),
  };
}

interface RuntimePlayer extends EnginePlayerResult { active: boolean; enteredElapsed: number | null; used: boolean; }
interface RuntimeTeam {
  input: EngineTeam; tactic: EngineTactic; players: RuntimePlayer[]; coaching: CoachingEffects;
  statistics: TeamStatistics; score: number; subWindows: number; lastSubMinute: number; changes: number;
}
function initialStatistics(): TeamStatistics {
  return { possession: 0, possessionActions: 0, shots: 0, shotsOnTarget: 0, shotsBlocked: 0, xG: 0,
    passes: 0, passesCompleted: 0, passAccuracy: 0, tackles: 0, tacklesWon: 0, fouls: 0,
    corners: 0, offsides: 0, saves: 0, yellowCards: 0, redCards: 0, substitutions: 0, injuries: 0 };
}
function runtimeTeam(input: EngineTeam): RuntimeTeam {
  if (input.players.filter(p => p.started).length !== 11 || input.players.filter(p => p.started && p.position === 'GK').length !== 1 ||
      new Set(input.players.map(p => p.id)).size !== input.players.length) throw new Error('Invalid match XI');
  const starters = input.players.filter(p => p.started), marked = starters.filter(p => p.isCaptain);
  const captain = chooseCaptain(marked.length ? marked : starters);
  return {
    input, tactic: effectiveTactic({ ...input.tactic, tempo: clamp(input.tactic.tempo, 0, 100), pressing: clamp(input.tactic.pressing, 0, 100), defensiveLine: clamp(input.tactic.defensiveLine, 0, 100) }, input.instructions || []), coaching: coachingEffects(input), statistics: initialStatistics(), score: 0,
    subWindows: 0, lastSubMinute: -1, changes: 0,
    players: input.players.map(p => ({
      player: { ...p, isCaptain: p.started && p.id === captain.id },
      finalPosition: p.position, formationPositionId: p.formationPositionId, active: p.started, used: p.started, enteredElapsed: p.started ? 0 : null,
      stats: {
        minutes: 0, goals: 0, assists: 0, shots: 0, shotsOnTarget: 0, xG: 0, passes: 0, passesCompleted: 0, keyPasses: 0,
        dribbles: 0, dribblesWon: 0, tackles: 0, tacklesWon: 0, interceptions: 0, saves: 0, goalsConceded: 0,
        fouls: 0, yellowCards: 0, redCards: 0, rating: 0, cleanSheet: false,
        fitnessStart: clamp(p.status.fitness, 0, 100), fitnessEnd: clamp(p.status.fitness, 0, 100),
        fatigueEnd: clamp(p.status.fatigue, 0, 100), enteredMinute: p.started ? 0 : null,
        leftMinute: null, injured: false, injuryDays: 0,
      },
    })),
  };
}
const active = (t: RuntimeTeam) => t.players.filter(p => p.active);
const outfield = (t: RuntimeTeam) => active(t).filter(p => p.finalPosition !== 'GK');
const has = (p: RuntimePlayer, flag: string) => !!p.player.traits[flag] || p.player.instructions.includes(flag);
const isDefender = (p: RuntimePlayer) => ['CB', 'SW', 'LB', 'RB', 'LWB', 'RWB'].includes(p.finalPosition);
const isForward = (p: RuntimePlayer) => ['ST', 'SS', 'LW', 'RW', 'LAM', 'RAM', 'AM'].includes(p.finalPosition);

export function simulateMatchEngine(input: EngineInput): EngineResult {
  if (input.config?.executionModel === undefined || input.config.executionModel === MATCH_EXECUTION_MODEL) {
    return simulatePreviousV25(input as Parameters<typeof simulatePreviousV25>[0]);
  }
  if (input.config.executionModel !== MATCH_EXECUTION_MODEL_V2 || input.config.playerFitModel !== PLAYER_FIT_MODEL || input.config.tacticalModel !== 'contextual_v2') {
    throw new Error('Unsupported execution model; replay requires the recorded model');
  }
  const dominance = input.config.tacticalModel === 'contextual_v2';
  const playerFit = input.config.playerFitModel === PLAYER_FIT_MODEL;
  const rulebook = dominance ? TACTICAL_RULEBOOK_V2 : TACTICAL_RULEBOOK;
  if (input.config.rulesetHash && input.config.rulesetHash !== rulebook.hash ||
      input.config.rulesetVersion && input.config.rulesetVersion !== rulebook.version) {
    throw new Error('Unsupported tactical ruleset; replay requires the recorded ruleset');
  }
  input = { ...input, home: normalizeTeam(input.home), away: normalizeTeam(input.away) };
  if (playerFit) for (const team of [input.home, input.away]) {
    team.players = team.players.map(p => ({ ...p, positionAbility: positionAbilityAt(p, p.position) }));
  }
  if (input.home.id === input.away.id || input.home.players.some(p => input.away.players.some(a => a.id === p.id))) throw new Error('A player or club cannot play both sides');
  const rng = seededRandom(input.seed);
  const home = runtimeTeam(input.home), away = runtimeTeam(input.away);
  const teams = [home, away];
  const opponentOf = (team: RuntimeTeam) => team === home ? away : home;
  const leadProfile = (team: RuntimeTeam) => leadManagementProfile(team.score - opponentOf(team).score);
  const events: EngineEvent[] = [];
  const bonus = clamp(input.config?.userAttributeBonus ?? USER_CLUB_ATTRIBUTE_BONUS, 0, 30);
  const eliteBonus = clamp(input.config?.eliteAiAttributeBonus ?? ELITE_AI_CLUB_ATTRIBUTE_BONUS, 0, 30);
  let minute = 0, addedTime = 0, elapsed = 0;
  let phase: MatchPhase = 'FIRST_HALF';
  let abandoned = false;
  const emit = (eventType: string, team?: RuntimeTeam, player?: RuntimePlayer, related?: RuntimePlayer, data: EngineEvent['data'] = {}) => {
    events.push({ sequence: events.length + 1, minute, addedTime, elapsed, phase, eventType,
      clubId: team?.input.id || null, playerId: player?.player.id || null, relatedPlayerId: related?.player.id || null, data });
  };
  const executionFits = new WeakMap<EnginePlayer, number>();
  const roleExecution = (p: EnginePlayer) => {
    if (!executionFits.has(p)) executionFits.set(p, roleExecutionFactor(p));
    return executionFits.get(p);
  };
  const attr = (p: RuntimePlayer, key: AttributeKey, team: RuntimeTeam) => {
    const raw = value(p.player.attributes, key, p.player.ovr);
    const physical = .65 + p.stats.fitnessEnd / 100 * .22 + value(p.player.status, 'condition') / 100 * .08 + (100 - p.stats.fatigueEnd) / 100 * .05;
    const mentality = (.92 + (value(p.player.status, 'morale') + value(p.player.status, 'form') + value(p.player.status, 'sharpness')) / 300 * .12) *
      (1 + (value(p.player.mentality, 'professionalism') - 50) / 4000);
    const fit = .72 + clamp(p.player.positionAbility, 0, 100) / 100 * .28;
    const teamBonus = team.input.hasUser ? bonus : team.input.isEliteAi ? eliteBonus : 0;
    return (raw + teamBonus) * physical * mentality * fit * roleExecution(p.player);
  };
  const skill = (p: RuntimePlayer, keys: AttributeKey[], team: RuntimeTeam) => average(keys.map(k => attr(p, k, team)));
  // A tick's three possessions share a shape. Rebuild after adaptation/substitution/red cards on the next tick.
  const stateCache = new Map<RuntimeTeam, { elapsed: number; state: TacticalState }>();
  const tacticalState = (team: RuntimeTeam): TacticalState => {
    const cached = stateCache.get(team);
    if (cached?.elapsed === elapsed) return cached.state;
    const state = { ...team.input, tactic: team.tactic, players: active(team).map(p => ({ ...p.player, position: p.finalPosition,
      status: { ...p.player.status, fitness: p.stats.fitnessEnd } })) };
    stateCache.set(team, { elapsed, state }); return state;
  };
  const directives = (team: RuntimeTeam, p?: RuntimePlayer) => normalizeInstructions([...(team.input.instructions || []), ...(p?.player.instructions || [])]);
  const matchupCache = new WeakMap<TacticalState, { opponent: TacticalState; effects: ReturnType<typeof matchupEffects> }>();
  const currentMatchup = (team: RuntimeTeam, opponent: RuntimeTeam) => {
    const state = tacticalState(team), opposing = tacticalState(opponent), cached = matchupCache.get(state);
    if (cached?.opponent === opposing) return cached.effects;
    const effects = matchupEffects(state, opposing, rulebook); matchupCache.set(state, { opponent: opposing, effects }); return effects;
  };
  const coachFactor = (n: number) => .92 + n / 100 * .20;
  const roleFactor = (p: RuntimePlayer, mode: 'attack' | 'defense' | 'control') =>
    roleFactorV2(p.player, mode, has(p, 'tight_marking'));
  const power = (team: RuntimeTeam, mode: 'attack' | 'defense' | 'control') => {
    const players = outfield(team);
    const keys: AttributeKey[] = mode === 'attack' ? ['fin', 'otb', 'acc', 'tec', 'cmp']
      : mode === 'defense' ? ['tac', 'mar', 'pos', 'str', 'dec'] : ['pas', 'vis', 'fir', 'tec', 'wor', 'dec'];
    const weighted = players.map(p => {
      const weight = mode === 'attack' ? isForward(p) ? 1.6 : isDefender(p) ? .55 : 1
        : mode === 'defense' ? isDefender(p) ? 1.5 : isForward(p) ? .55 : 1 : isForward(p) || isDefender(p) ? .8 : 1.5;
      return [skill(p, keys, team) * roleFactor(p, mode), weight];
    });
    let result = weighted.reduce((n, [v, w]) => n + v * w, 0) / Math.max(1, weighted.reduce((n, [, w]) => n + w, 0));
    result *= structuralFactor(tacticalState(team), mode);
    const lead = leadProfile(team);
    const effectiveTempo = clamp(team.tactic.tempo - lead.tempoReduction, 15, 100);
    const effectivePressing = clamp(team.tactic.pressing - lead.pressingReduction, 15, 100);
    const mentality = team.tactic.mentality.toUpperCase();
    const aggression = ['VERY_ATTACKING', 'ALL_OUT_ATTACK'].includes(mentality) ? 1 : mentality === 'ATTACKING' ? .65
      : ['VERY_DEFENSIVE', 'DEFENSIVE'].includes(mentality) ? -.75 : mentality === 'CAUTIOUS' ? -.4 : 0;
    if (mode === 'attack') result *= (1 + aggression * .16 + (effectiveTempo - 50) / 500) * lead.attackScale;
    if (mode === 'defense') result *= 1 - aggression * .10 + (effectivePressing - 50) / 600;
    if (mode === 'control') result *= (1 + (team.tactic.passingStyle === 'SHORT' ? .10 : ['DIRECT', 'LONG'].includes(team.tactic.passingStyle) ? -.06 : 0)) * lead.controlScale;
    result *= coachFactor(team.coaching[mode === 'attack' ? 'attack' : mode === 'defense' ? 'defense' : 'control']);
    result *= Math.pow(players.length / 10, .8);
    if (team === home) result *= input.config?.homeAdvantage ?? 1.05;
    const behind = team.score < opponentOf(team).score;
    if (behind) {
      const determination = average(players.map(p => value(p.player.mentality, 'determination') * .8 + value(p.player.mentality, 'ambition') * .2));
      result *= 1 + (determination + team.coaching.motivation - 100) / 1400;
    } else if (team.score > opponentOf(team).score) {
      result *= 1 - average(players.map(p => value(p.player.mentality, 'complacency'))) / 2500;
    }
    const leader = active(team).find(p => p.player.isCaptain);
    result *= captainRallyFactor(leader ? value(leader.player.mentality, 'leadership') : null, behind);
    return Math.max(1, result);
  };
  const choose = (players: RuntimePlayer[], weight: (p: RuntimePlayer) => number) => {
    if (!players.length) throw new Error('No eligible player for match action');
    const weights = players.map(p => Math.max(.01, weight(p)));
    let roll = rng() * weights.reduce((a, b) => a + b, 0);
    return players.find((p, i) => (roll -= weights[i]) < 0) || players[players.length - 1];
  };
  const ensureCaptain = (team: RuntimeTeam) => {
    const players = active(team), marked = players.filter(p => p.player.isCaptain);
    const captain = chooseCaptain((marked.length ? marked : players).map(p => p.player));
    for (const p of team.players) p.player.isCaptain = p.active && p.player.id === captain?.id;
  };
  const remove = (team: RuntimeTeam, p: RuntimePlayer, reassign = true) => {
    p.active = false; p.stats.leftMinute = minute; p.player.isCaptain = false;
    if (reassign) ensureCaptain(team);
  };
  const substitute = (team: RuntimeTeam, outgoing: RuntimePlayer, forced = false) => {
    const extra = phase.startsWith('EXTRA');
    if (team.statistics.substitutions >= (extra ? 6 : 5) ||
        team.subWindows >= (extra ? 4 : 3) && team.lastSubMinute !== minute && minute !== 45) return false;
    const bench = team.players.filter(p => !p.used && !p.stats.injured &&
      (outgoing.finalPosition === 'GK' ? p.player.position === 'GK' : p.player.position !== 'GK'));
    if (!bench.length) return false;
    const adaptedDuty = forced
      ? outgoing.player.duty
      : tacticalSubDuty(outgoing.player.duty, outgoing.finalPosition, team.score - opponentOf(team).score, minute, team.coaching.decisions);
    const suitability = (p: RuntimePlayer) => {
      const assigned = { ...p.player, role: outgoing.player.role, duty: adaptedDuty };
      const fit = .72 + positionAbilityAt(p.player, outgoing.finalPosition) / 100 * .28;
      return p.player.ovr * fit * roleExecutionFactor(assigned) * (.65 + p.stats.fitnessEnd / 100 * .35);
    };
    bench.sort((a, b) => suitability(b) - suitability(a) || a.player.id.localeCompare(b.player.id));
    const incoming = bench[0];
    remove(team, outgoing, false);
    incoming.active = true; incoming.used = true; incoming.enteredElapsed = elapsed;
    incoming.stats.enteredMinute = minute;
    incoming.finalPosition = outgoing.finalPosition; incoming.formationPositionId = outgoing.formationPositionId;
    incoming.player = { ...incoming.player, role: outgoing.player.role, duty: adaptedDuty,
      coordinates: outgoing.player.coordinates, instructions: [...outgoing.player.instructions],
      positionAbility: positionAbilityAt(incoming.player, outgoing.finalPosition),
      position: outgoing.finalPosition };
    ensureCaptain(team);
    team.statistics.substitutions++;
    if (team.lastSubMinute !== minute && minute !== 45) team.subWindows++;
    team.lastSubMinute = minute;
    stateCache.delete(team);
    emit('SUBSTITUTION', team, incoming, outgoing, { forced, decisionSkill: round(team.coaching.decisions) });
    return true;
  };
  const adapt = (team: RuntimeTeam, opponent: RuntimeTeam) => {
    if (![45, 60, 75, 105].includes(minute) || addedTime || team.changes >= 3) return;
    const lead = leadProfile(team);
    if (team.coaching.decisions < 45 && !lead.shouldEaseMentality) return;
    const previous = JSON.stringify(team.tactic);
    let adjusted: RuntimePlayer | undefined;
    let instructionChanged = false;
    if (lead.shouldEaseMentality) {
      // Leading by 3+ goals: dial down attacking frenzy and tempo to see the match out realistically.
      if (!['CAUTIOUS', 'DEFENSIVE', 'VERY_DEFENSIVE'].includes(team.tactic.mentality.toUpperCase())) {
        team.tactic.mentality = 'CAUTIOUS';
      }
      team.tactic.tempo = clamp(team.tactic.tempo - 10, 20, 90);
      team.tactic.pressing = clamp(team.tactic.pressing - 10, 20, 90);
    } else if (team.score < opponent.score && minute >= 60) {
      team.tactic.mentality = 'ATTACKING'; team.tactic.tempo = clamp(team.tactic.tempo + 8, 20, 90);
    } else if (team.score > opponent.score && minute >= 75) {
      team.tactic.mentality = 'CAUTIOUS'; team.tactic.pressing = clamp(team.tactic.pressing - 10, 20, 90);
    }
    if (team.coaching.decisions >= 45 && !lead.shouldEaseMentality) {
      // Assistants identify an existing structural problem; weaker staff react later and may miss it.
      const problem = currentMatchup(team, opponent);
      const readQuality = team.coaching.decisions / 100;
      if (minute >= (readQuality >= .75 ? 45 : 60) && (dominance ? problem.pressure.total > .25 : problem.total > .025) && rng() < readQuality) {
        Object.assign(team.tactic, tacticalAdvice(team.tactic, problem,
          team.statistics.passesCompleted / Math.max(1, team.statistics.passes)));
        const adjustment = contextualPlayerAdjustment(tacticalState(team).players, problem);
        if (adjustment) {
          adjusted = active(team).find(p => p.player.id === adjustment.id);
          if (adjusted) adjusted.player = { ...adjusted.player, role: adjustment.role, duty: adjustment.duty };
        }
        if (problem.mitigationIds.includes('M07') && !team.input.instructions.includes('WING_PLAY') &&
            outfield(team).some(p => ['LW', 'RW', 'LM', 'RM', 'LWB', 'RWB'].includes(p.finalPosition))) {
          team.input.instructions = normalizeInstructions([...team.input.instructions, 'WING_PLAY']); instructionChanged = true;
        }
      }
    }
    if (previous !== JSON.stringify(team.tactic) || adjusted || instructionChanged) {
      team.changes++;
      stateCache.delete(team);
      emit('TACTICAL_CHANGE', team, adjusted, undefined, { mentality: team.tactic.mentality, tempo: team.tactic.tempo,
        pressing: team.tactic.pressing, passingStyle: team.tactic.passingStyle, defensiveLine: team.tactic.defensiveLine,
        ...(lead.shouldEaseMentality ? { reason: 'PROTECT_BIG_LEAD' } : {}),
        ...(adjusted ? { role: adjusted.player.role, duty: adjusted.player.duty } : {}),
        ...(instructionChanged ? { instruction: 'WING_PLAY' } : {}) });
    }
  };

  const executeCorner = (team: RuntimeTeam, opponent: RuntimeTeam) => {
    const attackers = outfield(team);
    if (attackers.length < 2) return;
    const taker = choose(attackers, p => skill(p, ['cro', 'tec', 'pas'], team) * (isDefender(p) ? .7 : 1.2));
    team.statistics.corners++;
    emit('CORNER', team, taker);
    const targets = attackers.filter(p => p !== taker);
    const target = choose(targets, p => skill(p, ['hea', 'jum', 'str', 'otb'], team) * playerRoleV2(p.player).aerial * (isDefender(p) || isForward(p) ? 1.4 : .8));
    const defender = choose(outfield(opponent), p => skill(p, ['hea', 'jum', 'pos', 'mar'], opponent) * (isDefender(p) ? 1.8 : .6));
    const keeper = active(opponent).find(p => p.finalPosition === 'GK');
    const takerCross = skill(taker, ['cro', 'tec', 'pas'], team) * preferredFootModifier(taker.player, { action: 'CROSS', route: 'WIDE' });
    const keeperAerial = keeper ? skill(keeper, ['gk_aer', 'gk_han', 'jum'], opponent) * coachFactor(opponent.coaching.goalkeeping) : 15;
    const resolution = resolveCornerOutcome(
      takerCross,
      skill(target, ['hea', 'jum', 'str'], team),
      skill(defender, ['hea', 'jum', 'mar', 'pos'], opponent),
      keeperAerial,
      rng,
    );
    if (resolution.keeperClaimed) {
      if (keeper) keeper.stats.interceptions++;
      return;
    }
    if (resolution.createsShot) {
      shot(team, opponent, taker, true, 'WIDE', target, false, true, 'HEADER');
    }
  };

  const shot = (
    team: RuntimeTeam,
    opponent: RuntimeTeam,
    passer?: RuntimePlayer,
    setPiece = false,
    route: ActionRoute = 'CENTRE',
    receiver?: RuntimePlayer,
    dribbled = false,
    fromSetPiece = false,
    forcedShotType?: 'HEADER' | 'FREE_KICK',
  ) => {
    const attackers = outfield(team);
    const shooter = receiver || choose(attackers, p => skill(p, ['fin', 'otb', 'acc'], team) * (isForward(p) ? 2.6 : isDefender(p) ? .3 : 1) *
      (has(p, 'cuts_inside') || has(p, 'SHOOT_ON_SIGHT') ? 1.25 : 1) * roleFactor(p, 'attack') * playerRoleV2(p.player).shoot *
      (route === 'WIDE' ? playerRoleV2(p.player).aerial : playerRoleV2(p.player).run));
    const keeper = active(opponent).find(p => p.finalPosition === 'GK');
    const defender = choose(outfield(opponent), p => skill(p, ['pos', 'mar', 'tac'], opponent) * (isDefender(p) ? 2 : .6));
    const plan = forcedShotType === 'FREE_KICK'
      ? { header: false, long: true, firstTime: false, placed: has(shooter, 'places_shots'), shotType: 'FREE_KICK' }
      : forcedShotType === 'HEADER'
        ? { header: true, long: false, firstTime: false, placed: false, shotType: 'HEADER' }
        : chooseContextualShot({ ...shooter.player, instructions: directives(team, shooter) }, {
            route, setPiece, dribbled, delivered: !!receiver && !!passer && passer !== shooter,
            tempo: team.tactic.tempo, passingStyle: team.tactic.passingStyle,
            earlyCross: !!passer && has(passer, 'HIT_EARLY_CROSSES') &&
              (route === 'WIDE' || Math.abs((passer.player.coordinates?.x ?? 50) - 50) >= 25),
          }, rng);
    const long = plan.long, cross = plan.header;
    const shootKeys: AttributeKey[] = forcedShotType === 'FREE_KICK'
      ? ['lsh', 'tec', 'fin', 'cmp']
      : cross
        ? ['hea', 'jum', 'str']
        : long
          ? ['lsh', 'tec', 'bal']
          : plan.firstTime
            ? ['fin', 'cmp', 'tec', 'fir']
            : ['fin', 'cmp', 'tec'];
    const footFactor = cross ? 1 : preferredFootModifier(shooter.player, { action: 'SHOOT', route });
    const finishing = skill(shooter, shootKeys, team) * roleFactor(shooter, 'attack') * footFactor;
    const keeperBehaviour = keeper ? keeperPolicy(keeper.player, cross, route).stopping : 1;
    const goalkeeping = keeper ? skill(keeper, cross ? ['gk_aer', 'gk_han', 'jum'] : ['gk_ref', 'gk_ooo', 'agi'], opponent) * coachFactor(opponent.coaching.goalkeeping) * keeperBehaviour : 12;
    const defense = skill(defender, ['mar', 'pos', 'str'], opponent);
    const openSpace = (opponent.tactic.defensiveLine - 50) / 1000;
    const patient = directives(team, passer).includes('WORK_BALL_INTO_BOX');
    const baseXg = forcedShotType === 'FREE_KICK'
      ? .075
      : fromSetPiece && cross
        ? .085
        : long
          ? .055
          : cross
            ? .105
            : .14;
    const xG = clamp(baseXg + (finishing - defense) / 650 + (fromSetPiece ? 0 : openSpace) +
      (plan.firstTime ? .01 : 0) + (patient && !fromSetPiece ? .012 : 0), .02, .48);
    shooter.stats.shots++; shooter.stats.xG += xG;
    team.statistics.shots++; team.statistics.xG += xG;
    if (passer && passer !== shooter) passer.stats.keyPasses++;
    const metadata = { xG: round(xG), shotType: plan.shotType, firstTime: plan.firstTime };
    if (rng() < clamp(.11 + (defense - finishing) / 700, .03, .25)) {
      team.statistics.shotsBlocked++; defender.stats.tackles++; defender.stats.tacklesWon++;
      opponent.statistics.tackles++; opponent.statistics.tacklesWon++;
      emit('SHOT_BLOCKED', team, shooter, defender, metadata);
      if (!fromSetPiece && rng() < .42) executeCorner(team, opponent);
      return;
    }
    const onTarget = clamp(.48 + (finishing - 50) / 300 + (plan.placed ? .05 : 0), .25, .78);
    if (rng() >= onTarget) { emit('SHOT_OFF_TARGET', team, shooter, undefined, metadata); return; }
    shooter.stats.shotsOnTarget++; team.statistics.shotsOnTarget++;
    const pressure = .90 + value(shooter.player.mentality, 'pressure_handling') / 500;
    const conversion = clamp(xG / onTarget * Math.pow(Math.max(8, finishing) / Math.max(8, goalkeeping), .65) * pressure, .025, .87);
    if (rng() < conversion) {
      team.score++; shooter.stats.goals++;
      if (passer && passer !== shooter) passer.stats.assists++;
      for (const player of active(opponent)) player.stats.goalsConceded++;
      emit('GOAL', team, shooter, passer !== shooter ? passer : undefined, { ...metadata, homeScore: home.score, awayScore: away.score });
    } else {
      if (keeper) keeper.stats.saves++;
      opponent.statistics.saves++;
      emit('SHOT_SAVED', team, shooter, keeper, metadata);
      if (!fromSetPiece && rng() < .24) executeCorner(team, opponent);
    }
  };
  const possession = () => {
    const homeMatchup = currentMatchup(home, away), awayMatchup = currentMatchup(away, home);
    const controlHome = power(home, 'control') * tacticalLeverage(homeMatchup, awayMatchup, rulebook).control;
    const controlAway = power(away, 'control') * tacticalLeverage(awayMatchup, homeMatchup, rulebook).control;
    const team = rng() < controlHome / (controlHome + controlAway) ? home : away;
    const opponent = opponentOf(team);
    team.statistics.possessionActions++;
    const passer = choose(outfield(team), p => skill(p, ['pas', 'vis'], team) * (has(p, 'dictates_tempo') || has(p, 'comes_deep') ? 1.6 : 1) * roleFactor(p, 'control') * playerRoleV2(p.player).pass);
    const defender = choose(outfield(opponent), p => skill(p, ['tac', 'wor', 'pos'], opponent) * (isDefender(p) ? 1.5 : 1) * playerRoleV2(p.player).press * playerRoleV2(p.player).shield);
    // Goalkeeper distribution contributes to building every possession.
    const keeper = active(team).find(p => p.finalPosition === 'GK');
    const keeperInstructions = directives(team, keeper);
    const distribution = keeper ? skill(keeper, ['gk_kic', 'pas', 'fir'], team) * keeperPolicy(keeper.player).distribution *
      (keeperInstructions.includes('SLOW_PACE_DOWN') ? 1.05 : keeperInstructions.includes('DISTRIBUTE_QUICKLY') ? .97 : 1) : 20;
    const passSkill = skill(passer, ['pas', 'vis', 'tec', 'dec', 'fir'], team) * .9 + distribution * .1;
    const defensiveInstructions = directives(opponent, defender);
    const marking = defensivePolicy(defensiveInstructions).marking;
    const oppLead = leadProfile(opponent);
    const oppPressing = clamp(opponent.tactic.pressing - oppLead.pressingReduction, 15, 100);
    const pressing = skill(defender, ['tac', 'wor', 'acc'], opponent) * (0.8 + oppPressing / 250) * marking;
    const direct = ['LONG', 'DIRECT'].includes(team.tactic.passingStyle);
    const ownLead = leadProfile(team);
    const effectiveTeamTactic = ownLead.tempoReduction > 0
      ? { ...team.tactic, tempo: clamp(team.tactic.tempo - ownLead.tempoReduction, 15, 100) }
      : team.tactic;
    const decision = decidePossession({ ...passer.player, instructions: directives(team, passer) }, outfield(team).map(p => p.player), effectiveTeamTactic,
      team.input.instructions || [], pressing, skill(passer, ['dec', 'vis', 'cmp'], team), rng);
    const risky = decision.risky;
    const ownMatchup = currentMatchup(team, opponent);
    const oppMatchup = currentMatchup(opponent, team);
    const leverage = tacticalLeverage(ownMatchup, oppMatchup, rulebook, decision.route);
    const receiver = choose(outfield(team).filter(p => p !== passer), p =>
      skill(p, ['fin', 'otb', 'acc'], team) * (isForward(p) ? 2.6 : isDefender(p) ? .3 : 1) *
      (has(p, 'cuts_inside') || has(p, 'SHOOT_ON_SIGHT') ? 1.25 : 1) * roleFactor(p, 'attack') * playerRoleV2(p.player).shoot *
      (decision.route === 'WIDE' ? playerRoleV2(p.player).aerial : playerRoleV2(p.player).run) * receptionWeight(p.player, decision.route));
    const completion = clamp(.83 + (passSkill - pressing) / 350 + (team.tactic.passingStyle === 'SHORT' ? .035 : direct ? -.06 : 0) -
      (risky ? .045 : 0) - (effectiveTeamTactic.tempo - 50) / 1400 + (value(passer.player.mentality, 'adaptability') - 50) / 4000 +
      decision.completion + (dominance ? leverage.completion : -ownMatchup.buildup * .3), .50, .97);
    const passes = 1 + Math.floor(rng() * (direct ? 2 : 4));
    passer.stats.passes += passes; team.statistics.passes += passes;
    const completed = rng() < completion;
    const offsideRate = offsideProbability(receiver.player, { route: decision.route, defensiveLine: opponent.tactic.defensiveLine,
      offsideTrap: defensiveInstructions.includes('OFFSIDE_TRAP'), passerDepth: positionDepth(passer.player) });
    const offside = completed && offsideRate > 0 && rng() < offsideRate;
    const accurate = completed && !offside ? passes : passes - 1;
    passer.stats.passesCompleted += accurate; team.statistics.passesCompleted += accurate;
    if (offside) {
      team.statistics.offsides++; emit('OFFSIDE', team, receiver, passer, { route: decision.route }); return;
    }
    if (!completed) {
      defender.stats.interceptions++;
      emit('INTERCEPTION', opponent, defender, passer, { passes: accurate });
      return;
    }
    emit('PASS_COMPLETED', team, passer, receiver, { passes, route: decision.route });
    let dribbled = false;
    const receiverDirectives = directives(team, receiver);
    const retainBall = receiverDirectives.includes('WORK_BALL_INTO_BOX') || receiverDirectives.includes('TIKI_TAKA_CONTROL');
    if (rng() < dribbleProbabilityV2(receiver.player, retainBall)) {
      const dribbler = receiver;
      dribbler.stats.dribbles++; defender.stats.tackles++; opponent.statistics.tackles++;
      if (rng() < clamp(.5 + (skill(dribbler, ['dri', 'agi', 'bal'], team) - skill(defender, ['tac', 'str', 'agi'], opponent)) / 160 +
          defensivePolicy(defensiveInstructions).duelAdjustment + speedAdvantage(skill(dribbler, ['pac', 'acc'], team),
            skill(defender, ['pac', 'acc'], opponent), decision.route), .18, .85)) {
        dribbled = true; dribbler.stats.dribblesWon++; emit('DRIBBLE', team, dribbler, defender);
      } else {
        defender.stats.tacklesWon++; opponent.statistics.tacklesWon++;
        emit('TACKLE', opponent, defender, dribbler); return;
      }
    }
    // Same-cause high-line vulnerability and matrix defense penalty share one capped budget.
    const defensiveExposure = Math.min(.15, Math.max(dominance ? 0 : oppMatchup.defense, transitionSpace(team.tactic, opponent.tactic, team.input.instructions || [])));
    const routePenalty = defensivePolicy(defensiveInstructions, decision.route).routePenalty;
    const progressionPenalty = ownMatchup.progression * (decision.route === 'CENTRE' ? 1 : .4);
    const creationPenalty = ownMatchup.byAxis.BOX + ownMatchup.byAxis.WIDE * (decision.route === 'WIDE' ? 1 : .4) +
      ownMatchup.byAxis.BETWEEN_LINES * (decision.route !== 'WIDE' ? 1 : .4);
    const chance = clamp(.102 * Math.pow(power(team, 'attack') / power(opponent, 'defense'), 1.25) *
      (dominance ? leverage.opportunity : 1 - progressionPenalty - creationPenalty) / (1 - defensiveExposure) * (risky ? 1.18 : 1) *
      decision.shootFactor * (1 - routePenalty) * ownLead.chanceScale * (decision.route === 'SPACE' && !dribbled ?
        1 + speedAdvantage(skill(receiver, ['pac', 'acc'], team), skill(defender, ['pac', 'acc'], opponent), 'SPACE') : 1), .02, .30);
    if (rng() < chance) {
      // Crossing quality changes the chance to create a shot for wide attacks.
      if (decision.route === 'WIDE' || has(passer, 'hugs_touchline') || has(passer, 'switches_play') || has(passer, 'OVERLAP_WINGS')) {
        const crossQuality = skill(passer, ['cro', 'tec'], team) * preferredFootModifier(passer.player, { action: 'CROSS', route: 'WIDE' });
        if (rng() > clamp(.65 + (crossQuality - power(opponent, 'defense')) / 200, .3, .9)) return;
      }
      shot(team, opponent, passer, false, decision.route, receiver, dribbled);
    }
  };
  const foul = () => {
    const totalPoss = home.statistics.possessionActions + away.statistics.possessionActions;
    const homePossShare = totalPoss > 0 ? home.statistics.possessionActions / totalPoss : 0.5;
    const homeLead = leadProfile(home), awayLead = leadProfile(away);
    const homeWeight = teamFoulWeight({
      possessionShare: homePossShare,
      pressing: clamp(home.tactic.pressing - homeLead.pressingReduction, 15, 100),
      instructions: home.input.instructions || [],
      coachDiscipline: home.coaching.discipline,
      averageFitness: average(active(home).map(p => p.stats.fitnessEnd)),
    });
    const awayWeight = teamFoulWeight({
      possessionShare: 1 - homePossShare,
      pressing: clamp(away.tactic.pressing - awayLead.pressingReduction, 15, 100),
      instructions: away.input.instructions || [],
      coachDiscipline: away.coaching.discipline,
      averageFitness: average(active(away).map(p => p.stats.fitnessEnd)),
    });
    if (rng() >= tickFoulProbability(homeWeight, awayWeight)) return;
    const team = rng() < homeWeight / (homeWeight + awayWeight) ? home : away;
    const opponent = opponentOf(team);
    const player = choose(outfield(team), p => 1 + (100 - value(p.player.mentality, 'temperament')) / 100 + (has(p, 'dives_into_tackles') ? .7 : 0));
    const victim = choose(outfield(opponent), p => isForward(p) ? 2 : 1);
    player.stats.fouls++; team.statistics.fouls++; emit('FOUL', team, player, victim);
    const defensiveInstructions = directives(team, player);
    const aggression = (has(player, 'dives_into_tackles') ? .08 : 0) + (has(player, 'tight_marking') ? .015 : 0) +
      defensivePolicy(defensiveInstructions).aggression;
    const cardChance = clamp(.24 + aggression + (50 - value(player.player.mentality, 'temperament')) / 500 - (team.coaching.discipline - 50) / 700, .08, .5);
    if (rng() < cardChance * clamp(input.config?.cardRate ?? 1, 0, 1)) {
      if (rng() < .035 + aggression / 5) {
        player.stats.redCards = 1; team.statistics.redCards++; remove(team, player); emit('RED_CARD', team, player);
      } else {
        player.stats.yellowCards++; team.statistics.yellowCards++; emit('YELLOW_CARD', team, player);
        if (player.stats.yellowCards === 2) { player.stats.redCards = 1; team.statistics.redCards++; remove(team, player); emit('SECOND_YELLOW_RED', team, player); }
      }
    }
    if (rng() < .015) {
      const shooter = choose(outfield(opponent), p => skill(p, ['fin', 'cmp'], opponent) + value(p.player.mentality, 'pressure_handling'));
      const keeper = active(team).find(p => p.finalPosition === 'GK');
      emit('PENALTY_AWARDED', opponent, shooter, player);
      shooter.stats.shots++; shooter.stats.xG += .76; opponent.statistics.shots++; opponent.statistics.xG += .76;
      if (rng() < .9) {
        shooter.stats.shotsOnTarget++; opponent.statistics.shotsOnTarget++;
        const keeperSkill = keeper ? skill(keeper, ['gk_ref', 'gk_ooo'], team) * coachFactor(team.coaching.goalkeeping) : 15;
        const success = rng() < clamp(.82 + (skill(shooter, ['fin', 'cmp'], opponent) - keeperSkill) / 350 +
          (value(shooter.player.mentality, 'pressure_handling') - 50) / 600, .45, .95);
        if (success) {
          opponent.score++; shooter.stats.goals++;
          for (const p of active(team)) p.stats.goalsConceded++;
          emit('GOAL', opponent, shooter, undefined, { shotType: 'PENALTY', xG: .76, homeScore: home.score, awayScore: away.score });
        } else {
          if (keeper) keeper.stats.saves++;
          team.statistics.saves++; emit('SHOT_SAVED', opponent, shooter, keeper, { shotType: 'PENALTY', xG: .76 });
        }
      } else emit('SHOT_OFF_TARGET', opponent, shooter, undefined, { shotType: 'PENALTY', xG: .76 });
    } else if (rng() < .13) {
      const oppOutfield = outfield(opponent);
      const taker = choose(oppOutfield, p => skill(p, ['lsh', 'tec', 'pas', 'cro'], opponent));
      emit('FREE_KICK', opponent, taker, victim);
      const fkPlan = resolveFreeKickPlan(
        skill(taker, ['lsh', 'tec', 'fin'], opponent),
        skill(taker, ['cro', 'pas', 'tec'], opponent),
        rng,
      );
      if (fkPlan.directShot || oppOutfield.length < 2) {
        shot(opponent, team, undefined, true, 'CENTRE', taker, false, true, 'FREE_KICK');
      } else {
        const targets = oppOutfield.filter(p => p !== taker);
        const target = choose(targets, p => skill(p, ['hea', 'jum', 'str', 'otb'], opponent) * playerRoleV2(p.player).aerial * (isDefender(p) || isForward(p) ? 1.4 : .8));
        shot(opponent, team, taker, true, 'WIDE', target, false, true, 'HEADER');
      }
    }
  };
  const fatigueAndInjuries = () => {
    for (const team of teams) {
      const lead = leadProfile(team);
      const effectiveTempo = clamp(team.tactic.tempo - lead.tempoReduction, 15, 100);
      const effectivePressing = clamp(team.tactic.pressing - lead.pressingReduction, 15, 100);
      for (const player of active(team)) {
        const sta = value(player.player.attributes, 'sta', player.player.ovr);
        const intensity = .75 + effectiveTempo / 200 + effectivePressing / 160 + (player.player.duty === 'ATTACK' ? .08 : 0);
        const loss = (player.finalPosition === 'GK' ? .05 : .16) * intensity * (1.35 - sta / 180) * (1.08 - team.coaching.fitness / 600);
        const minimumFitness = Math.max(0, player.stats.fitnessStart - MAX_MATCH_FITNESS_LOSS);
        const nextFitness = clamp(player.stats.fitnessEnd - loss, minimumFitness, 100);
        const appliedLoss = player.stats.fitnessEnd - nextFitness;
        player.stats.fitnessEnd = nextFitness;
        player.stats.fatigueEnd = clamp(player.stats.fatigueEnd + appliedLoss * .6, 0, 100);
      }
      const candidate = choose(active(team), p => 1 + value(p.player.mentality, 'injury_proneness') / 100);
      const susceptibility = 1 + (value(candidate.player.mentality, 'injury_proneness') - 50) / 50 * .6;
      const tackleRisk = has(candidate, 'dives_into_tackles') ? 1.3 : 1;
      const risk = (input.config?.injuryRate ?? .0014) * susceptibility * tackleRisk * (1 + (100 - candidate.stats.fitnessEnd) / 60) *
        (1.15 - team.coaching.injuryPrevention / 250) * (candidate.finalPosition === 'GK' ? .4 : 1);
      if (rng() < risk) {
        candidate.stats.injured = true;
        candidate.stats.injuryDays = Math.ceil((2 + rng() * 10) * (value(candidate.player.mentality, 'injury_proneness') >= 80 ? 1.25 : 1) *
          (1.15 - team.coaching.rehabilitation / 400));
        team.statistics.injuries++;
        emit('INJURY', team, candidate, undefined, { days: candidate.stats.injuryDays });
        if (!substitute(team, candidate, true)) {
          remove(team, candidate);
          if (candidate.finalPosition === 'GK' && active(team).length) {
            const emergency = [...active(team)].sort((a, b) => skill(b, ['gk_ref', 'gk_han'], team) - skill(a, ['gk_ref', 'gk_han'], team))[0];
            emergency.finalPosition = 'GK'; emergency.formationPositionId = candidate.formationPositionId;
            emergency.player = { ...emergency.player, positionAbility: 25, role: 'EMERGENCY_GOALKEEPER', duty: 'DEFEND' };
            emit('POSITION_CHANGE', team, emergency, undefined, { position: 'GK', emergency: true });
          }
        }
      }
      if ([55, 65, 75, 82, 105].includes(minute) && !addedTime) {
        const scoreDiff = team.score - opponentOf(team).score;
        const hasGetStuckIn = (team.input.instructions || []).includes('GET_STUCK_IN');
        const subContext = { minute, scoreDiff, coachDecisions: team.coaching.decisions, hasGetStuckIn };
        const scored = outfield(team)
          .map(p => ({
            player: p,
            urgency: scoreSubstitutionUrgency({
              id: p.player.id,
              position: p.finalPosition,
              fitnessEnd: p.stats.fitnessEnd,
              yellowCards: p.stats.yellowCards,
              temperament: value(p.player.mentality, 'temperament'),
              divesIntoTackles: has(p, 'dives_into_tackles'),
              minutes: p.stats.minutes,
              goals: p.stats.goals,
              assists: p.stats.assists,
              fouls: p.stats.fouls,
              passes: p.stats.passes,
              passesCompleted: p.stats.passesCompleted,
              dribbles: p.stats.dribbles,
              dribblesWon: p.stats.dribblesWon,
              tackles: p.stats.tackles,
              tacklesWon: p.stats.tacklesWon,
              shots: p.stats.shots,
            }, subContext),
          }))
          .filter(item => item.urgency > 0)
          .sort((a, b) => b.urgency - a.urgency || a.player.player.id.localeCompare(b.player.player.id));
        for (const item of scored.slice(0, minute === 75 ? 2 : 1)) substitute(team, item.player);
      }
    }
  };
  const tick = () => {
    elapsed++;
    if (teams.some((team) => active(team).length < 7)) {
      abandoned = true;
      return;
    }
    for (const team of teams) for (const player of active(team)) player.stats.minutes++;
    adapt(home, away); adapt(away, home);
    for (let i = 0; i < 3; i++) possession();
    foul(); fatigueAndInjuries();
    if (teams.some((team) => active(team).length < 7)) abandoned = true;
  };
  const half = (start: number, end: number, nextPhase: MatchPhase) => {
    phase = nextPhase; addedTime = 0; minute = start;
    emit(start === 1 ? 'KICK_OFF' : 'PERIOD_START');
    const startEvents = events.length;
    for (minute = start; minute <= end && !abandoned; minute++) { addedTime = 0; tick(); }
    if (abandoned) {
      emit('MATCH_ABANDONED');
      return;
    }
    const stoppages = events.slice(startEvents).filter(e => ['GOAL', 'SUBSTITUTION', 'INJURY', 'RED_CARD', 'SECOND_YELLOW_RED'].includes(e.eventType)).length;
    const extra = Math.min(nextPhase.startsWith('EXTRA') ? 2 : 6, 1 + Math.floor(stoppages / 2));
    minute = end;
    for (addedTime = 1; addedTime <= extra && !abandoned; addedTime++) tick();
    addedTime = extra;
    emit(abandoned ? 'MATCH_ABANDONED' : nextPhase === 'FIRST_HALF' ? 'HALF_TIME' : 'PERIOD_END');
  };
  const applyWalkoverScore = () => {
    const homeBelowMinimum = active(home).length < 7;
    const awayBelowMinimum = active(away).length < 7;
    const homeWins = homeBelowMinimum !== awayBelowMinimum
      ? awayBelowMinimum
      : active(home).length !== active(away).length
        ? active(home).length > active(away).length
        : home.score >= away.score;
    home.score = homeWins ? 3 : 0;
    away.score = homeWins ? 0 : 3;
  };
  half(1, 45, 'FIRST_HALF');
  // Half-time coaching talk changes match state only; fixed mentality traits are never rewritten.
  if (!abandoned) {
    for (const team of teams) {
      for (const player of active(team)) {
        player.player = { ...player.player, status: { ...player.player.status,
          morale: clamp(player.player.status.morale + (team.coaching.motivation - 35) / 7, 0, 100) } };
      }
      emit('TEAM_TALK', team, undefined, undefined, { coachId: team.coaching.headCoachId, assistantCount: team.coaching.assistantIds.length });
    }
    half(46, 90, 'SECOND_HALF');
  }
  if (abandoned) applyWalkoverScore();
  const regularHome = home.score, regularAway = away.score;
  const aggregate = () => [home.score + input.rules.aggregateHome, away.score + input.rules.aggregateAway];
  const tied = () => {
    const [h, a] = aggregate();
    if (h !== a) return false;
    if (input.rules.awayGoals) return (input.rules.priorHomeAwayGoals || 0) === (input.rules.priorAwayAwayGoals || 0) + away.score;
    return true;
  };
  let resultType: EngineResult['resultType'] = abandoned ? 'WALKOVER' : 'REGULAR';
  let extraHome: number | null = null, extraAway: number | null = null;
  let penaltyHome: number | null = null, penaltyAway: number | null = null;
  if (!abandoned && input.rules.knockout && input.rules.decidingLeg && tied()) {
    if (input.rules.extraTime) {
      half(91, 105, 'EXTRA_FIRST');
      if (!abandoned) half(106, 120, 'EXTRA_SECOND');
      if (abandoned) {
        applyWalkoverScore();
        resultType = 'WALKOVER';
      } else {
        extraHome = home.score - regularHome; extraAway = away.score - regularAway; resultType = 'EXTRA_TIME';
      }
    }
    if (!abandoned && tied()) {
      if (!input.rules.penalties) throw new Error('Knockout remains tied without an enabled tie-breaker');
      phase = 'SHOOTOUT'; minute = input.rules.extraTime ? 120 : 90; addedTime = 0;
      resultType = 'PENALTIES'; penaltyHome = 0; penaltyAway = 0;
      const count = Math.min(active(home).length, active(away).length);
      const shooters = teams.map(team => [...active(team)].sort((a, b) =>
        skill(b, ['fin', 'cmp', 'tec'], team) + value(b.player.mentality, 'pressure_handling') -
        skill(a, ['fin', 'cmp', 'tec'], team) - value(a.player.mentality, 'pressure_handling')).slice(0, count));
      let kicksHome = 0, kicksAway = 0;
      for (let pair = 0; pair < 55; pair++) {
        for (let side = 0; side < 2; side++) {
          const team = teams[side], opponent = teams[1 - side];
          const shooter = shooters[side][pair % count];
          const keeper = active(opponent).find(p => p.finalPosition === 'GK');
          const stopping = keeper ? skill(keeper, ['gk_ref', 'gk_ooo'], opponent) * coachFactor(opponent.coaching.goalkeeping) : 15;
          const success = rng() < clamp(.74 + (skill(shooter, ['fin', 'cmp', 'tec'], team) - stopping) / 350 +
            (value(shooter.player.mentality, 'pressure_handling') - 50) / 500, .40, .93);
          if (side === 0) { kicksHome++; if (success) penaltyHome++; }
          else { kicksAway++; if (success) penaltyAway++; }
          emit(success ? 'PENALTY_SCORED' : 'PENALTY_MISSED', team, shooter, keeper, { homePenaltyScore: penaltyHome, awayPenaltyScore: penaltyAway, kick: pair + 1 });
          if (pair < 5 && (penaltyHome > penaltyAway + Math.max(0, 5 - kicksAway) || penaltyAway > penaltyHome + Math.max(0, 5 - kicksHome))) break;
        }
        if (pair < 5 && (penaltyHome > penaltyAway + Math.max(0, 5 - kicksAway) || penaltyAway > penaltyHome + Math.max(0, 5 - kicksHome)) ||
            pair >= 4 && kicksHome === kicksAway && penaltyHome !== penaltyAway) break;
      }
      if (penaltyHome === penaltyAway) {
        const homeWins = rng() < 0.5;
        const shooter = shooters[homeWins ? 0 : 1][0] || active(teams[homeWins ? 0 : 1])[0];
        const keeper = active(teams[homeWins ? 1 : 0]).find(p => p.finalPosition === 'GK');
        if (homeWins) {
          kicksHome++;
          penaltyHome++;
        } else {
          kicksAway++;
          penaltyAway++;
        }
        emit('PENALTY_SCORED', teams[homeWins ? 0 : 1], shooter, keeper, {
          homePenaltyScore: penaltyHome,
          awayPenaltyScore: penaltyAway,
          kick: 56,
        });
      }
    }
  }
  const [aggregateHome, aggregateAway] = aggregate();
  let winnerClubId: string | null = null;
  if (!input.rules.knockout || input.rules.decidingLeg) {
    if (aggregateHome !== aggregateAway) winnerClubId = aggregateHome > aggregateAway ? home.input.id : away.input.id;
    else if (input.rules.awayGoals && !tied()) winnerClubId = (input.rules.priorHomeAwayGoals || 0) > (input.rules.priorAwayAwayGoals || 0) + away.score ? home.input.id : away.input.id;
    else if (penaltyHome !== null) winnerClubId = penaltyHome > penaltyAway ? home.input.id : away.input.id;
  }
  emit('FULL_TIME', undefined, undefined, undefined, { homeScore: home.score, awayScore: away.score, winnerClubId, resultType });
  const actions = home.statistics.possessionActions + away.statistics.possessionActions;
  const finish = (team: RuntimeTeam): EngineTeamResult => {
    team.statistics.possession = round(team.statistics.possessionActions / Math.max(1, actions) * 100);
    team.statistics.passAccuracy = round(team.statistics.passesCompleted / Math.max(1, team.statistics.passes) * 100);
    team.statistics.xG = round(team.statistics.xG);
    const opponent = opponentOf(team);
    return { id: team.input.id, statistics: team.statistics, coaching: team.coaching,
      players: team.players.map(p => {
        const s = p.stats;
        s.fitnessEnd = round(s.fitnessEnd); s.fatigueEnd = round(s.fatigueEnd); s.xG = round(s.xG);
        s.cleanSheet = s.minutes >= 60 && s.goalsConceded === 0;
        s.rating = calculatePlayerRatingV2(s, {
          isGoalkeeper: p.finalPosition === 'GK',
          isDefender: isDefender(p),
          teamWon: team.score > opponent.score,
        });
        return { player: p.player, stats: s, finalPosition: p.finalPosition, formationPositionId: p.formationPositionId };
      }) };
  };
  const homeResult = finish(home), awayResult = finish(away);
  // Correct rounding residual so displayed possession is exactly 100%.
  awayResult.statistics.possession = round(100 - homeResult.statistics.possession);
  const motm = [...homeResult.players, ...awayResult.players].filter(p => p.stats.minutes > 0).sort((a, b) => b.stats.rating - a.stats.rating || b.stats.goals - a.stats.goals || a.player.id.localeCompare(b.player.id))[0];
  return { version: MATCH_ENGINE_VERSION, seed: input.seed, duration: elapsed,
    homeScore: home.score, awayScore: away.score, homeRegularScore: regularHome, awayRegularScore: regularAway,
    homeExtraScore: extraHome, awayExtraScore: extraAway, homePenaltyScore: penaltyHome, awayPenaltyScore: penaltyAway,
    resultType, winnerClubId, aggregateHome, aggregateAway, motmPlayerId: motm.player.id,
    events, home: homeResult, away: awayResult };
}
