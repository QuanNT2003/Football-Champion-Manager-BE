/** IDs belong to the database catalog; codes are used only to select engine behaviour. */
export interface PlayStyle {
  id: number;
  code: string;
  name: string;
  name_vi: string;
  position_codes: unknown;
}

export const PLAYER_TACTIC_HABITS = [
  'shoots_distance', 'places_shots', 'first_time_shots', 'killer_balls', 'dictates_tempo',
  'switches_play', 'cuts_inside', 'hugs_touchline', 'beats_offside', 'comes_deep',
  'dives_into_tackles', 'tight_marking',
] as const;

export type PlayerTacticsCreateData = {
  primary_style_id: number;
  secondary_style_id: number | null;
} & Record<typeof PLAYER_TACTIC_HABITS[number], number>;

export const DEFAULT_STYLE_BY_POSITION: Record<string, string> = {
  GK: 'SHOT_STOPPER', CB: 'BALL_PLAYING_DEFENDER', SW: 'SWEEPER_LIBERO',
  LB: 'ATTACKING_FULLBACK', RB: 'ATTACKING_FULLBACK', LWB: 'COMPLETE_WINGBACK', RWB: 'COMPLETE_WINGBACK',
  DM: 'ANCHOR_MAN', CM: 'BOX_TO_BOX', LM: 'TRADITIONAL_WINGER', RM: 'TRADITIONAL_WINGER',
  LAM: 'TRADITIONAL_WINGER', RAM: 'TRADITIONAL_WINGER', LW: 'TRADITIONAL_WINGER', RW: 'TRADITIONAL_WINGER',
  AM: 'ADVANCED_PLAYMAKER', SS: 'SHADOW_STRIKER', ST: 'POACHER',
};

export function styleFitsPosition(style: PlayStyle | null | undefined, position: string): boolean {
  return !!style && Array.isArray(style.position_codes) && style.position_codes.includes(position);
}

export function defaultStyleForPosition(catalog: PlayStyle[], position: string): PlayStyle {
  const style = catalog.find(row => row.code === DEFAULT_STYLE_BY_POSITION[position]);
  if (!styleFitsPosition(style, position)) throw new Error(`Missing play style catalog for position ${position}`);
  return style!;
}

/** Persist only catalog IDs and the twelve habit flags, never arbitrary profile JSON. */
export function playerTacticsForCreate(value: unknown, catalog: PlayStyle[], position: string): PlayerTacticsCreateData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Hồ sơ phong cách không hợp lệ');
  const data = value as Record<string, unknown>;
  if ('primary_style' in data || 'secondary_style' in data ||
      !Number.isInteger(data.primary_style_id) || Number(data.primary_style_id) <= 0 ||
      data.secondary_style_id !== null && (!Number.isInteger(data.secondary_style_id) || Number(data.secondary_style_id) <= 0)) {
    throw new Error('Phong cách cầu thủ phải dùng ID hợp lệ');
  }
  const primary = catalog.find(style => style.id === data.primary_style_id);
  const secondary = catalog.find(style => style.id === data.secondary_style_id);
  if (!styleFitsPosition(primary, position) || data.secondary_style_id !== null &&
      (!styleFitsPosition(secondary, position) || secondary.id === primary.id)) {
    throw new Error('Phong cách cầu thủ không phù hợp vị trí');
  }
  const habits = Object.fromEntries(PLAYER_TACTIC_HABITS.map(key => {
    if (data[key] !== 0 && data[key] !== 1) throw new Error(`Thói quen cầu thủ không hợp lệ: ${key}`);
    return [key, data[key]];
  }));
  return { primary_style_id: primary.id, secondary_style_id: secondary?.id ?? null, ...habits } as PlayerTacticsCreateData;
}

export function naturalPosition(rows: { position_id?: bigint; ability: number; is_preferred: boolean; positions: { code: string } }[]): string | undefined {
  return [...rows].sort((a, b) => Number(b.is_preferred) - Number(a.is_preferred) || b.ability - a.ability ||
    Number((a.position_id ?? 0n) - (b.position_id ?? 0n)))[0]?.positions.code;
}

export interface PlayerStyleRelations {
  primary_style_id: number;
  secondary_style_id: number | null;
  primary_play_style: PlayStyle;
  secondary_play_style: PlayStyle | null;
}

/** Invalid data must not turn a goalkeeper into an outfield player in a new snapshot. */
export function validPlayerStyles(tactics: PlayerStyleRelations | null | undefined, position: string): PlayStyle[] {
  if (!tactics) return [];
  const primary = tactics.primary_play_style;
  const secondary = tactics.secondary_play_style;
  return [primary, secondary].filter((style, i): style is PlayStyle =>
    !!style && style.id === (i === 0 ? tactics.primary_style_id : tactics.secondary_style_id) &&
    styleFitsPosition(style, position) && (i === 0 || style.id !== primary?.id));
}

/** Keep historical engine input/replay semantics while persistence and public APIs use IDs. */
export function engineTraits(tactics: PlayerStyleRelations & Record<string, unknown> | null | undefined, position: string): Record<string, number | string | null> {
  if (!tactics) return {};
  const styles = validPlayerStyles(tactics, position);
  const result = Object.fromEntries(Object.entries(tactics)
    .filter(([key, value]) => !['player_id', 'primary_play_style', 'secondary_play_style', 'primary_style_id', 'secondary_style_id'].includes(key) &&
      (typeof value === 'number' || typeof value === 'string' || value === null))) as Record<string, number | string | null>;
  result.primary_style = styles.find(style => style.id === tactics.primary_style_id)?.code ?? null;
  result.secondary_style = styles.find(style => style.id === tactics.secondary_style_id)?.code ?? null;
  return result;
}
