import { Prisma, players_preferred_foot } from '@prisma/client';
import { NameGenerator } from '../../common/utils/name-generator';
import { AvatarGenerator } from '../../common/utils/avatar-generator';
import { defaultStyleForPosition, PlayStyle, PLAYER_TACTIC_HABITS as habitKeys, PlayerTacticsCreateData } from '../../common/player-play-styles';
import { YouthDirectorEffects } from '../../common/director-effects';

/** All contracts use season_number in end_season_id so multi-world season PKs never shorten contracts. */
export function academyContractExpirationWhere(
  worldId: bigint, _completedSeasonId: bigint, completedSeasonNumber: number,
): Prisma.player_contractsWhereInput {
  return {
    is_loan_contract: false,
    status: 'ACTIVE',
    players: { world_id: worldId },
    end_season_id: { lte: BigInt(completedSeasonNumber) },
  };
}

export function academyRules(level: number, youthDirector?: YouthDirectorEffects | null) {
  const academyLevel = Math.max(1, Math.min(10, Math.trunc(level) || 1));
  const eliteBonus = youthDirector?.active ? youthDirector.eliteProbabilityBonus : 0;
  const maxOvrBonus = youthDirector?.active ? youthDirector.maxOvrBonus : 0;
  const minPotentialBonus = youthDirector?.active ? youthDirector.minPotentialBonus : 0;
  return {
    level: academyLevel,
    candidateCount: 5 + Math.floor(academyLevel / 2),
    eliteProbability: Math.min(0.4, academyLevel * 0.03 + eliteBonus),
    minOvr: 20 + academyLevel * 2,
    maxOvr: 34 + academyLevel * 2 + maxOvrBonus,
    minPotentialBonus,
  };
}

const attributeKeys = [
  'pac', 'acc', 'sta', 'str', 'agi', 'bal', 'jum', 'fin', 'lsh', 'hea',
  'dri', 'fir', 'pas', 'cro', 'tec', 'tac', 'mar', 'vis', 'dec', 'cmp',
  'pos', 'otb', 'wor', 'gk_ref', 'gk_han', 'gk_aer', 'gk_ooo', 'gk_kic',
] as const;
const mentalityKeys = [
  'professionalism', 'determination', 'complacency', 'leadership', 'temperament',
  'pressure_handling', 'greed', 'ambition', 'loyalty', 'adaptability', 'injury_proneness',
] as const;

export interface AcademyProfile {
  version: 2;
  birth_season: number;
  birth_season_day: number;
  preferred_foot: players_preferred_foot;
  height: number;
  weight: number;
  photo_url: string;
  market_value: number;
  weekly_wage: number;
  attributes: Record<typeof attributeKeys[number], number>;
  mentality: Record<typeof mentalityKeys[number], number>;
  tactics: PlayerTacticsCreateData;
}

export function generateCandidate(
  level: number,
  nationalityId: bigint,
  seasonNumber: number,
  position: { id: bigint; code: string },
  playStyles: PlayStyle[],
  random: () => number = Math.random,
  youthDirector?: YouthDirectorEffects | null,
) {
  const rules = academyRules(level, youthDirector);
  const integer = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
  const age = integer(14, 16);
  // Each candidate gets an independent roll; eliteProbability is a probability, not a quota per intake.
  const potential = random() < rules.eliteProbability
    ? integer(80, 99)
    : integer(Math.min(78, 45 + rules.level * 2 + rules.minPotentialBonus), 79);
  const ovr = Math.min(potential, integer(rules.minOvr, rules.maxOvr) + (age - 14) * 2);
  const seed = integer(1, 0x7fffffff);
  const name = NameGenerator.generatePlayerName(Number(nationalityId), seed);
  const attributes = {} as AcademyProfile['attributes'];
  // Balanced pairs keep the mean equal to the persisted OVR used by the squad API.
  for (let i = 0; i < attributeKeys.length; i += 2) {
    const delta = integer(-10, 10);
    attributes[attributeKeys[i]] = ovr + delta;
    attributes[attributeKeys[i + 1]] = ovr - delta;
  }
  const mentality = Object.fromEntries(mentalityKeys.map(key => [key, integer(15, 90)])) as AcademyProfile['mentality'];
  const code = position.code.toUpperCase();
  const style = defaultStyleForPosition(playStyles, code);
  const tactics = {
    primary_style_id: style.id,
    secondary_style_id: null,
    ...Object.fromEntries(habitKeys.map(key => [key, random() < 0.15 ? 1 : 0])),
  } as AcademyProfile['tactics'];
  // Avoid mutually exclusive movement habits.
  if (tactics.cuts_inside) tactics.hugs_touchline = 0;
  if (tactics.beats_offside) tactics.comes_deep = 0;
  const height = integer(code === 'GK' ? 175 : 160, code === 'GK' ? 193 : 187);
  const profile: AcademyProfile = {
    version: 2,
    birth_season: seasonNumber - age,
    birth_season_day: 1,
    preferred_foot: random() < 0.1 ? 'BOTH' : random() < 0.3 ? 'LEFT' : 'RIGHT',
    height,
    weight: Math.round((height - 100) * 0.82),
    photo_url: AvatarGenerator.generatePlayerAvatar(Number(nationalityId), seed),
    market_value: ovr * ovr * 20,
    weekly_wage: Math.max(100, ovr * 10),
    attributes,
    mentality,
    tactics,
  };
  return {
    nationality_id: nationalityId,
    primary_position_id: position.id,
    first_name: name.firstName,
    last_name: name.lastName,
    age, ovr, potential,
    profile_data: profile as unknown as Prisma.InputJsonObject,
  };
}
