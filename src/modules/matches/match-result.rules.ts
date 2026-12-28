import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { EngineRules } from './match-engine';
import { calculateDynamicOvr } from '../players/players.service';
import { classifyPositionCategory } from '../competitions/ai-club-maintenance.rules';

export interface MatchScore {
  status: string; home_club_id: bigint | null; away_club_id: bigint | null;
  home_score: number | null; away_score: number | null; home_penalty_score?: number | null; away_penalty_score?: number | null;
}
export const isFinishedMatch = (m: { status: string }) => ['FINISHED', 'COMPLETED'].includes(m.status);
export function singleMatchWinner(m: MatchScore): bigint | null {
  if (!isFinishedMatch(m) || m.home_score == null || m.away_score == null) return null;
  if (m.home_score !== m.away_score) return m.home_score > m.away_score ? m.home_club_id : m.away_club_id;
  if (m.home_penalty_score != null && m.away_penalty_score != null && m.home_penalty_score !== m.away_penalty_score) {
    return m.home_penalty_score > m.away_penalty_score ? m.home_club_id : m.away_club_id;
  }
  return null;
}
export function twoLegWinner(first: MatchScore, second: MatchScore, awayGoals = false): bigint | null {
  if (!isFinishedMatch(first) || !isFinishedMatch(second) || first.home_club_id !== second.away_club_id ||
      first.away_club_id !== second.home_club_id || [first.home_score, first.away_score, second.home_score, second.away_score].some(s => s == null)) return null;
  const a = first.home_score + second.away_score, b = first.away_score + second.home_score;
  if (a !== b) return a > b ? first.home_club_id : first.away_club_id;
  if (awayGoals && first.away_score !== second.away_score) return first.away_score > second.away_score ? first.away_club_id : first.home_club_id;
  if (second.home_penalty_score != null && second.away_penalty_score != null && second.home_penalty_score !== second.away_penalty_score) {
    return second.home_penalty_score > second.away_penalty_score ? second.home_club_id : second.away_club_id;
  }
  return null;
}

type RuleMatch = Prisma.matchesGetPayload<{
  include: {
    competition_seasons: { include: { competitions: true } };
    competition_stages: true;
    stage_rounds: { include: { knockout_round_rules: true } };
  };
}>;
/** Existing generators encode continental leg pairs as rounds 1/2, 3/4, 5/6 and final 7. */
export async function resolveEngineRules(tx: Prisma.TransactionClient, match: RuleMatch): Promise<EngineRules> {
  const comp = match.competition_seasons?.competitions;
  const knockout = match.competition_stages?.stage_type === 'KNOCKOUT' ||
    comp?.format_type === 'CUP' || comp?.competition_type === 'DOMESTIC_SUPER_CUP';
  const rules: EngineRules = { knockout, decidingLeg: knockout, extraTime: false, penalties: false, aggregateHome: 0, aggregateAway: 0 };
  if (!knockout || match.match_type === 'FRIENDLY') return { ...rules, knockout: false, decidingLeg: false };
  const configured = match.stage_rounds?.knockout_round_rules || [];
  if (configured.length > 1) throw new BadRequestException('Vòng đấu có nhiều cấu hình knockout mâu thuẫn');
  const config = configured[0];
  const continental = comp?.competition_type.startsWith('CONTINENTAL_CLUB');
  const round = match.stage_rounds?.round_no;
  const legs = config?.legs ?? (continental ? round >= 1 && round <= 6 ? 2 : round === 7 ? 1 : 0 : 1);
  if (![1, 2].includes(legs)) throw new BadRequestException('Chưa xác định được thể thức một/hai lượt của vòng đấu');
  rules.extraTime = config?.extra_time ?? true;
  rules.penalties = config?.penalties ?? true;
  rules.awayGoals = config?.away_goals_rule ?? false;
  if (legs === 1) return rules;

  let first: Prisma.matchesGetPayload<{}> | undefined;
  if (match.tie_id) {
    const tied = await tx.matches.findMany({ where: { tie_id: match.tie_id }, orderBy: [{ match_date: 'asc' }, { kickoff_time: 'asc' }] });
    if (tied.length !== 2 || tied[0].match_date.getTime() === tied[1].match_date.getTime() && tied[0].kickoff_time.getTime() === tied[1].kickoff_time.getTime()) {
      throw new BadRequestException('Cặp knockout phải có đúng hai lượt với thứ tự thời gian rõ ràng');
    }
    rules.decidingLeg = tied[1].id === match.id;
    first = tied[0];
  } else {
    if (!round || round < 1 || round > 6) throw new BadRequestException('Hai lượt chưa có định danh cặp/vòng hợp lệ');
    rules.decidingLeg = round % 2 === 0;
    if (rules.decidingLeg) {
      const previous = await tx.matches.findMany({ where: {
        competition_season_id: match.competition_season_id, stage_id: match.stage_id,
        stage_rounds: { round_no: round - 1 }, home_club_id: match.away_club_id, away_club_id: match.home_club_id,
      } });
      if (previous.length !== 1) throw new BadRequestException('Không tìm được duy nhất lượt đi đảo sân tương ứng');
      first = previous[0];
    }
  }
  if (!rules.decidingLeg) return rules;
  if (!first || !isFinishedMatch(first) || first.home_score == null || first.away_score == null ||
      first.home_club_id !== match.away_club_id || first.away_club_id !== match.home_club_id) {
    throw new BadRequestException('Lượt đi chưa hoàn tất hoặc không khớp cặp đấu');
  }
  rules.aggregateHome = first.away_score; rules.aggregateAway = first.home_score;
  rules.priorHomeAwayGoals = first.away_score; rules.priorAwayAwayGoals = 0;
  return rules;
}

export const POST_MATCH_GROWTH_MIN_MINUTES = 30;
export const POST_MATCH_GROWTH_MIN_RATING = 7.5;

const VETERAN_EXCLUDED_PHYSICAL_ATTRS = new Set(['pac', 'acc', 'sta', 'agi', 'str', 'jum']);

export const POST_MATCH_ATTRIBUTE_POOLS: Readonly<Record<'GK' | 'DEF' | 'MID' | 'ATT', readonly string[]>> = {
  GK: ['gk_ref', 'gk_han', 'gk_aer', 'gk_ooo', 'gk_kic', 'agi', 'pos', 'cmp', 'dec'],
  DEF: ['tac', 'mar', 'pos', 'hea', 'str', 'jum', 'dec', 'cmp', 'wor', 'pas', 'cro', 'pac', 'sta'],
  MID: ['pas', 'vis', 'dec', 'tec', 'dri', 'fir', 'cmp', 'wor', 'otb', 'sta', 'tac', 'lsh', 'cro'],
  ATT: ['fin', 'otb', 'dri', 'cmp', 'lsh', 'tec', 'fir', 'hea', 'pac', 'acc', 'agi', 'pas', 'cro'],
};

/**
 * Returns how many distinct attributes (+1 each) a player earns after a Good–Excellent match:
 * - rating < 7.5 -> 0
 * - 7.5..7.99 (Good) -> 2
 * - 8.0..8.49 (Very Good) -> 3
 * - 8.5..8.99 (Excellent) -> 4 (or 5 if MOTM)
 * - >= 9.0 (World Class) -> 5
 * Veterans (age > 30) are capped at 2 non-physical mental/technical gains.
 */
export function postMatchAttributeGainCount(
  rating: number,
  isMotm: boolean = false,
  age: number = 24,
): number {
  if (!Number.isFinite(rating) || rating < POST_MATCH_GROWTH_MIN_RATING) return 0;
  let count = 2;
  if (rating >= 9.0 || (rating >= 8.5 && isMotm)) count = 5;
  else if (rating >= 8.5) count = 4;
  else if (rating >= 8.0) count = 3;
  return age > 30 ? Math.min(count, 2) : count;
}

export interface PostMatchAttributeGain {
  attribute: string;
  from: number;
  to: number;
}

export interface PlanPostMatchGrowthInput {
  rating: number;
  minutes: number;
  isMotm: boolean;
  age: number;
  ovr: number;
  potential: number;
  positionCode: string | null | undefined;
  attributes: Record<string, any> | null | undefined;
  positionWeights: Array<{ attribute_id: bigint | number; multiplier?: any; is_key?: boolean; attributes?: { code: string } }>;
  seed: number;
}

export interface PostMatchGrowthPlan {
  gains: PostMatchAttributeGain[];
  ovrBefore: number;
  ovrAfter: number;
}

/**
 * Deterministically selects 2–5 position-appropriate attribute gains (+1 each, max 100)
 * for players who played >= 30 minutes and rated >= 7.5, strictly respecting `players.potential`.
 */
export function planPostMatchAttributeGains(
  input: PlanPostMatchGrowthInput,
): PostMatchGrowthPlan {
  const ovrBefore = Number(input.ovr) || 0;
  if (
    !input.attributes ||
    !Number.isFinite(input.minutes) ||
    input.minutes < POST_MATCH_GROWTH_MIN_MINUTES ||
    !Number.isFinite(input.rating) ||
    input.rating < POST_MATCH_GROWTH_MIN_RATING
  ) {
    return { gains: [], ovrBefore, ovrAfter: ovrBefore };
  }

  const targetCount = postMatchAttributeGainCount(input.rating, input.isMotm, input.age);
  if (targetCount <= 0) return { gains: [], ovrBefore, ovrAfter: ovrBefore };

  const potential = Math.max(0, Number(input.potential) || 0);
  const working: Record<string, any> = { ...input.attributes };
  let currentOvr = Math.max(
    ovrBefore,
    input.positionWeights.length > 0 ? calculateDynamicOvr(working, input.positionWeights) : ovrBefore,
  );
  if (currentOvr >= potential) {
    return { gains: [], ovrBefore, ovrAfter: ovrBefore };
  }

  const category = classifyPositionCategory(input.positionCode);
  const pool = POST_MATCH_ATTRIBUTE_POOLS[category].filter((attr) => {
    if (input.age > 30 && VETERAN_EXCLUDED_PHYSICAL_ATTRS.has(attr)) return false;
    const val = Number(working[attr]);
    return Number.isFinite(val) && val < 100;
  });
  if (pool.length === 0) {
    return { gains: [], ovrBefore, ovrAfter: ovrBefore };
  }

  // Deterministic Fisher-Yates shuffle seeded by match seed + player id
  let state = (Math.trunc(input.seed) >>> 0) || 1;
  const nextRand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const shuffled = [...pool];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const tmp = shuffled[i];
    shuffled[i] = shuffled[j];
    shuffled[j] = tmp;
  }

  const gains: PostMatchAttributeGain[] = [];
  for (const attr of shuffled) {
    if (gains.length >= targetCount || currentOvr >= potential) break;
    const from = Math.trunc(Number(working[attr]));
    if (!Number.isFinite(from) || from >= 100) continue;
    const to = from + 1;
    const candidateAttrs = { ...working, [attr]: to };
    const nextOvr =
      input.positionWeights.length > 0
        ? calculateDynamicOvr(candidateAttrs, input.positionWeights)
        : currentOvr;
    if (nextOvr > potential) continue;
    working[attr] = to;
    currentOvr = Math.max(currentOvr, nextOvr);
    gains.push({ attribute: attr, from, to });
  }

  return {
    gains,
    ovrBefore,
    ovrAfter: gains.length > 0 ? currentOvr : ovrBefore,
  };
}
