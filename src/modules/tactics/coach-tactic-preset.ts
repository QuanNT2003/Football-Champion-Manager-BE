import { coachTacticDefaults } from '../matches/match-lineup.rules';

export interface CoachPresetSlot {
  id: string | number | bigint;
  slot_code?: string;
  positions?: { code: string };
  order_no?: number;
}
export interface CoachPositionPreset { formationPositionId: string; role: string; duty: 'ATTACK' | 'SUPPORT' | 'DEFEND' }

const aliases: Record<string, string> = { CATENACCIO: 'PARK_THE_BUS', DEFENSIVE: 'PARK_THE_BUS', ATTACKING: 'WING_PLAY', DIRECT: 'DIRECT_ATTACK' };
function position(slot: CoachPresetSlot) {
  const code = (slot.positions?.code || slot.slot_code || '').toUpperCase().replace(/[0-9_]/g, '');
  return ({ LCB: 'CB', RCB: 'CB', LCM: 'CM', RCM: 'CM', LDM: 'DM', RDM: 'DM', LST: 'ST', RST: 'ST', CF: 'ST' } as Record<string, string>)[code] || code;
}

/** Initial instructions for a formation, independent of player attributes and the match simulation. */
export function coachPositionPresets(slots: CoachPresetSlot[], style = 'BALANCED'): CoachPositionPreset[] {
  const requested = style.toUpperCase();
  const code = aliases[requested] || requested;
  const passing = ['CONTROL_POSSESSION', 'TIKI_TAKA', 'VERTICAL_TIKI_TAKA'].includes(code);
  const tiki = ['TIKI_TAKA', 'VERTICAL_TIKI_TAKA'].includes(code);
  const pressing = code === 'GEGENPRESSING';
  const defensive = code === 'PARK_THE_BUS';
  const counter = ['COUNTER_ATTACK', 'FLUID_COUNTER'].includes(code);
  const direct = code === 'DIRECT_ATTACK';
  const wide = code === 'WING_PLAY';
  const codes = slots.map(position);
  const hasDM = codes.includes('DM');
  const threeBack = codes.filter(p => ['CB', 'SW'].includes(p)).length >= 3;
  const forwards = codes.filter(p => p === 'ST').length;
  let centreIndex = 0, dmIndex = 0, forwardIndex = 0, fullbackIndex = 0;
  return slots.map(slot => {
    const p = position(slot);
    let role = 'STANDARD';
    let duty: CoachPositionPreset['duty'] = 'SUPPORT';
    if (p === 'GK') {
      role = passing || pressing ? 'SWEEPER_KEEPER' : defensive || counter ? 'SHOT_STOPPER' : 'COMMANDING_KEEPER'; duty = 'DEFEND';
    } else if (p === 'CB' || p === 'SW') {
      role = p === 'SW' ? 'SWEEPER_LIBERO' : passing || pressing ? 'BALL_PLAYING_DEFENDER' : 'NO_NONSENSE_CB'; duty = 'DEFEND';
    } else if (['LB', 'RB', 'LWB', 'RWB'].includes(p)) {
      const wingback = ['LWB', 'RWB'].includes(p);
      const index = fullbackIndex++;
      role = wingback ? 'COMPLETE_WINGBACK' : 'ATTACKING_FULLBACK';
      duty = defensive || counter && !wingback ? 'DEFEND' : counter ? 'SUPPORT'
        : wingback && (threeBack || wide || pressing) || !wingback && hasDM && index === 1 ? 'ATTACK' : 'SUPPORT';
    } else if (p === 'DM') {
      const index = dmIndex++;
      role = defensive ? 'ANCHOR_MAN' : pressing || counter ? 'BALL_WINNING_MIDFIELDER' : passing || direct ? 'DEEP_LYING_PLAYMAKER' : 'ANCHOR_MAN';
      duty = index === 0 || defensive ? 'DEFEND' : 'SUPPORT';
    } else if (p === 'CM') {
      const index = centreIndex++;
      if (!hasDM && index === 0) {
        role = defensive ? 'BALL_WINNING_MIDFIELDER' : 'DEEP_LYING_PLAYMAKER'; duty = 'DEFEND';
      } else if (defensive) {
        role = index === 0 ? 'BALL_WINNING_MIDFIELDER' : 'DEEP_LYING_PLAYMAKER'; duty = index === 0 ? 'DEFEND' : 'SUPPORT';
      } else if (hasDM && index === 0 && tiki) {
        role = 'MEZZALA'; duty = 'ATTACK';
      } else if (hasDM && index === 0 && (passing || pressing)) {
        role = 'ADVANCED_PLAYMAKER'; duty = pressing ? 'ATTACK' : 'SUPPORT';
      } else {
        role = 'BOX_TO_BOX';
      }
    } else if (p === 'AM' || p === 'SS') {
      role = p === 'SS' || pressing || counter || direct ? 'SHADOW_STRIKER' : 'ADVANCED_PLAYMAKER';
      duty = role === 'SHADOW_STRIKER' ? 'ATTACK' : 'SUPPORT';
    } else if (['LM', 'RM', 'LW', 'RW', 'LAM', 'RAM'].includes(p)) {
      const midfield = ['LM', 'RM'].includes(p);
      role = passing && midfield ? 'WIDE_PLAYMAKER' : passing || code === 'FLUID_COUNTER' ? 'INVERTED_WINGER' : 'TRADITIONAL_WINGER';
      duty = defensive ? midfield ? 'DEFEND' : 'SUPPORT' : role === 'WIDE_PLAYMAKER' ? 'SUPPORT' : 'ATTACK';
    } else if (p === 'ST') {
      const index = forwardIndex++;
      if (forwards > 1 && index === 0) {
        role = tiki ? 'FALSE_NINE' : pressing ? 'PRESSING_FORWARD' : 'TARGET_MAN'; duty = 'SUPPORT';
      } else {
        role = tiki && forwards === 1 ? 'FALSE_NINE' : pressing ? 'PRESSING_FORWARD' : direct && forwards === 1 ? 'TARGET_MAN' : forwards > 1 && !counter ? 'POACHER' : 'ADVANCED_FORWARD';
        duty = ['FALSE_NINE', 'TARGET_MAN'].includes(role) ? 'SUPPORT' : 'ATTACK';
      }
    }
    return { formationPositionId: String(slot.id), role, duty };
  });
}

/** Safe UI data: only editable settings and assigned role/duty codes. */
export function coachTacticPreset(formation: { id: string | number | bigint; formation_positions?: CoachPresetSlot[] }, style = 'BALANCED') {
  const defaults = coachTacticDefaults(style);
  return {
    formationId: String(formation.id), mentality: defaults.mentality, tempo: defaults.tempo,
    passingStyle: defaults.passing_style, pressingIntensity: defaults.pressing_intensity, defensiveLine: defaults.defensive_line,
    positions: coachPositionPresets(formation.formation_positions || [], style),
  };
}
