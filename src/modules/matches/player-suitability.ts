import type { EnginePlayer } from './match-engine';

/** Snapshot model identifier: never reinterpret snapshots which omit this field. */
export const PLAYER_FIT_MODEL = 'position_role_v1' as const;

export const POSITION_CATEGORIES: Readonly<Record<string, string>> = {
  GK: 'GK', CB: 'DEF', SW: 'DEF', LB: 'DEF', RB: 'DEF', LWB: 'DEF', RWB: 'DEF',
  DM: 'MID', CM: 'MID', LM: 'MID', RM: 'MID', AM: 'MID', LAM: 'MID', RAM: 'MID',
  LW: 'FWD', RW: 'FWD', SS: 'FWD', ST: 'FWD',
};
const bounded = (n: number) => Math.min(100, Math.max(0, Number.isFinite(n) ? n : 0));

/** Full positional repertoire is captured once, so substitutions never need a DB query. */
export function positionAbilityAt(player: Pick<EnginePlayer, 'position' | 'positionAbility' | 'positionAbilities'>, position: string): number {
  const abilities = player.positionAbilities;
  if (abilities && Object.prototype.hasOwnProperty.call(abilities, position)) return bounded(abilities[position]);
  if (!abilities && player.position === position) return bounded(player.positionAbility);
  const known = abilities ? Object.keys(abilities) : [player.position];
  const category = POSITION_CATEGORIES[position];
  return category && known.some(code => POSITION_CATEGORIES[code] === category) ? 65 : 35;
}

/** All 36 catalog styles, including those which cannot yet be assigned as an explicit role.
 * Families express transferable responsibilities, not an extra technical/OVR bonus.
 */
export const ROLE_FAMILIES: Readonly<Record<string, readonly string[]>> = {
  POACHER: ['FINISHER'], ADVANCED_FORWARD: ['FINISHER'], SHADOW_STRIKER: ['FINISHER'],
  TARGET_MAN: ['TARGET'], WIDE_TARGET_FORWARD: ['TARGET'],
  FALSE_NINE: ['CREATOR'], ADVANCED_PLAYMAKER: ['CREATOR'], WIDE_PLAYMAKER: ['CREATOR'],
  ENGANCHE: ['CREATOR'], TREQUARTISTA: ['CREATOR'],
  DEEP_LYING_PLAYMAKER: ['DEEP_CREATOR'], REGISTA: ['DEEP_CREATOR'], ROAMING_PLAYMAKER: ['DEEP_CREATOR', 'RUNNER'],
  BOX_TO_BOX: ['RUNNER'], MEZZALA: ['RUNNER'], SEGUNDO_VOLANTE: ['RUNNER'], CARRILERO: ['RUNNER'],
  ANCHOR_MAN: ['SHIELD'], HALF_BACK: ['SHIELD'], BALL_WINNING_MIDFIELDER: ['SHIELD', 'PRESSER'],
  PRESSING_FORWARD: ['PRESSER'], DEFENSIVE_WINGER: ['PRESSER', 'WINGER'],
  TRADITIONAL_WINGER: ['WINGER'], INVERTED_WINGER: ['WINGER', 'WIDE_FINISHER'],
  INSIDE_FORWARD: ['WIDE_FINISHER', 'FINISHER'], RAUMDEUTER: ['WIDE_FINISHER', 'FINISHER'],
  BALL_PLAYING_DEFENDER: ['CENTRE_BACK'], NO_NONSENSE_CB: ['CENTRE_BACK'],
  SWEEPER_LIBERO: ['CENTRE_BACK'], OVERLAPPING_CB: ['CENTRE_BACK'],
  ATTACKING_FULLBACK: ['FULLBACK'], COMPLETE_WINGBACK: ['FULLBACK'], INVERTED_FULLBACK: ['FULLBACK'],
  SWEEPER_KEEPER: ['KEEPER'], SHOT_STOPPER: ['KEEPER'], COMMANDING_KEEPER: ['KEEPER'],
};

/** Balance defaults: primary 100, secondary 90, related primary 75/secondary 65,
 * unrelated 40. STANDARD and unavailable/unknown scouting data remain neutral.
 */
export function roleFamiliarity(player: EnginePlayer): number {
  const assigned = ROLE_FAMILIES[player.role];
  if (!assigned) return 100;
  const affinity = (style: unknown, exact: number, related: number) => {
    const code = typeof style === 'string' ? style : '';
    const family = ROLE_FAMILIES[code];
    if (!family) return null;
    return code === player.role ? exact : family.some(group => assigned.includes(group)) ? related : 40;
  };
  const scores = [affinity(player.traits.primary_style, 100, 75), affinity(player.traits.secondary_style, 90, 65)]
    .filter((n): n is number => n !== null);
  return scores.length ? Math.max(...scores) : 100;
}

/** At most 12% execution loss; adaptability can soften that loss by up to 25%.
 * This is independent of technical attributes and positional familiarity.
 */
export function roleExecutionFactor(player: EnginePlayer): number {
  const adaptability = bounded(player.mentality.adaptability ?? 50);
  return 1 - (100 - roleFamiliarity(player)) / 100 * .20 * (1 - adaptability / 100 * .25);
}
