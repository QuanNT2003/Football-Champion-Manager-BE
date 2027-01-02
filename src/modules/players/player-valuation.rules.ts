export type ValuationMode = 'PERIODIC' | 'SEASON_END' | 'EVENT';

export interface PlayerInjurySummary {
  severity: string;
  daysInjured: number;
}

export interface PlayerValuationInput {
  ovr: number;
  potential: number;
  age: number;
  primaryPosition?: string | null;
  currentMarketValue?: number | null;
  isFreeAgent: boolean;
  leagueTier?: number | null;
  countryRank?: number | null;
  continentalLevel?: 'C1' | 'C2' | 'C3' | null;
  form?: number | null;
  appearances?: number | null;
  goals?: number | null;
  assists?: number | null;
  cleanSheets?: number | null;
  motm?: number | null;
  averageRating?: number | null;
  awardsCount?: number | null;
  isCurrentlyInjured?: boolean;
  recentInjuries?: PlayerInjurySummary[];
}

export interface PlayerValuationBreakdown {
  baseOvrValue: number;
  ageFactor: number;
  positionFactor: number;
  potentialFactor: number;
  leagueFactor: number;
  formPerfFactor: number;
  injuryFactor: number;
  rawTargetValue: number;
  dampedValue: number;
  finalValue: number;
}

const OVR_ANCHORS: ReadonlyArray<[number, number]> = [
  [40, 80_000],
  [50, 250_000],
  [60, 900_000],
  [65, 1_800_000],
  [70, 3_500_000],
  [75, 7_500_000],
  [80, 18_000_000],
  [85, 42_000_000],
  [90, 85_000_000],
  [95, 140_000_000],
  [99, 195_000_000],
];

const MIN_MARKET_VALUE = 50_000;

const ATTACK_POSITIONS = new Set(['ST', 'CF', 'LW', 'RW', 'LF', 'RF', 'CAM', 'SS']);
const DEF_POSITIONS = new Set(['CB', 'LB', 'RB', 'LWB', 'RWB', 'SW']);

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function getBaseOvrValue(ovr: number): number {
  const safeOvr = clamp(Number(ovr) || 50, 40, 99);
  for (let i = 0; i < OVR_ANCHORS.length - 1; i++) {
    const [o1, v1] = OVR_ANCHORS[i];
    const [o2, v2] = OVR_ANCHORS[i + 1];
    if (safeOvr >= o1 && safeOvr <= o2) {
      const ratio = (safeOvr - o1) / (o2 - o1);
      return Math.round(v1 + ratio * (v2 - v1));
    }
  }
  return OVR_ANCHORS[OVR_ANCHORS.length - 1][1];
}

export function getAgeFactor(age: number): number {
  const a = clamp(Math.round(Number(age) || 22), 15, 45);
  if (a <= 18) return 0.9;
  if (a <= 21) return 1.02;
  if (a <= 26) return 1.1;
  if (a <= 28) return 1.0;
  if (a <= 30) return 0.85;
  if (a <= 32) return 0.65;
  if (a <= 34) return 0.45;
  return 0.28;
}

export function getPositionFactor(position?: string | null): number {
  const pos = String(position || '').trim().toUpperCase();
  if (pos === 'GK') return 0.85;
  if (ATTACK_POSITIONS.has(pos)) return 1.08;
  if (DEF_POSITIONS.has(pos)) return 0.94;
  return 1.0;
}

export function getPotentialFactor(ovr: number, potential: number, age: number): number {
  const a = Math.round(Number(age) || 22);
  if (a >= 26) return 1.0;
  const gap = Math.max(0, (Number(potential) || 0) - (Number(ovr) || 0));
  if (gap <= 0) return 1.0;
  if (a <= 20) return Number((1 + Math.min(0.85, gap * 0.045)).toFixed(4));
  if (a <= 22) return Number((1 + Math.min(0.55, gap * 0.032)).toFixed(4));
  return Number((1 + Math.min(0.25, gap * 0.015)).toFixed(4));
}

export function getCountryValuationScale(rank?: number | null): number {
  const r = Number(rank || 0);
  if (r >= 1 && r <= 4) return 1.25;
  if (r >= 5 && r <= 10) return 1.15;
  if (r >= 11 && r <= 18) return 1.05;
  if (r >= 19 && r <= 22) return 0.98;
  if (r > 22) return 0.9;
  return 1.0;
}

export function getLeagueFactor(input: {
  isFreeAgent: boolean;
  leagueTier?: number | null;
  countryRank?: number | null;
  continentalLevel?: 'C1' | 'C2' | 'C3' | null;
}): number {
  if (input.isFreeAgent) return 0.8;

  const tier = Number(input.leagueTier || 0);
  let tierMult = 0.68;
  if (tier === 1) tierMult = 1.0;
  else if (tier === 2) tierMult = 0.68;
  else if (tier === 3) tierMult = 0.46;
  else if (tier >= 4) tierMult = 0.32;

  const countryScale = getCountryValuationScale(input.countryRank);
  const contBonus =
    input.continentalLevel === 'C1'
      ? 0.15
      : input.continentalLevel === 'C2'
        ? 0.08
        : input.continentalLevel === 'C3'
          ? 0.04
          : 0;

  return Number(clamp(tierMult * countryScale + contBonus, 0.28, 1.45).toFixed(4));
}

export function getFormPerfFactor(input: {
  primaryPosition?: string | null;
  form?: number | null;
  appearances?: number | null;
  goals?: number | null;
  assists?: number | null;
  cleanSheets?: number | null;
  motm?: number | null;
  averageRating?: number | null;
  awardsCount?: number | null;
}): number {
  const form = clamp(input.form != null && input.form > 0 ? Number(input.form) : 50, 0, 100);
  const apps = Math.max(0, Number(input.appearances || 0));
  const goals = Math.max(0, Number(input.goals || 0));
  const assists = Math.max(0, Number(input.assists || 0));
  const cleanSheets = Math.max(0, Number(input.cleanSheets || 0));
  const motm = Math.max(0, Number(input.motm || 0));
  const avgRating = clamp(Number(input.averageRating || 0), 0, 10);
  const awardsCount = Math.max(0, Number(input.awardsCount || 0));
  const isGk = String(input.primaryPosition || '').toUpperCase() === 'GK';

  let delta = ((form - 50) / 50) * 0.08;

  if (apps >= 5) {
    if (avgRating > 0) {
      delta += clamp((avgRating - 6.7) * 0.12, -0.12, 0.16);
    }
    if (isGk) {
      delta += Math.min(0.1, (cleanSheets / apps) * 0.2);
    } else {
      delta += Math.min(0.1, ((goals + assists * 0.7) / apps) * 0.14);
    }
    delta += Math.min(0.05, motm * 0.01);
  }

  delta += Math.min(0.1, awardsCount * 0.03);
  return Number(clamp(1 + delta, 0.78, 1.32).toFixed(4));
}

export function getInjuryFactor(
  recentInjuries: PlayerInjurySummary[] = [],
  isCurrentlyInjured = false,
): number {
  let severityPenalty = 0;
  let totalDays = 0;

  for (const inj of recentInjuries) {
    const sev = String(inj.severity || '').toUpperCase();
    if (sev === 'CAREER_THREATENING') severityPenalty += 0.22;
    else if (sev === 'SEVERE') severityPenalty += 0.12;
    else if (sev === 'MODERATE') severityPenalty += 0.05;
    else severityPenalty += 0.02;

    totalDays += Math.max(0, Number(inj.daysInjured || 0));
  }

  const daysPenalty = Math.min(0.18, totalDays * 0.003);
  const activePenalty = isCurrentlyInjured ? 0.06 : 0;

  return Number(clamp(1.0 - severityPenalty - daysPenalty - activePenalty, 0.55, 1.0).toFixed(4));
}

export function roundMarketValue(value: number): number {
  const safe = Math.max(MIN_MARKET_VALUE, Number(value) || MIN_MARKET_VALUE);
  if (safe < 500_000) {
    return Math.max(MIN_MARKET_VALUE, Math.round(safe / 10_000) * 10_000);
  }
  if (safe <= 5_000_000) {
    return Math.round(safe / 50_000) * 50_000;
  }
  return Math.round(safe / 100_000) * 100_000;
}

export function applyValuationDamping(
  currentValue: number | null | undefined,
  rawTargetValue: number,
  mode: ValuationMode = 'PERIODIC',
): number {
  const current = Number(currentValue || 0);
  if (!Number.isFinite(current) || current <= 0) {
    return rawTargetValue;
  }
  if (mode === 'PERIODIC') {
    return clamp(rawTargetValue, current * 0.85, current * 1.15);
  }
  // SEASON_END or EVENT allows wider adjustment (up to ±45%)
  return clamp(rawTargetValue, current * 0.55, current * 1.45);
}

export function calculatePlayerMarketValue(
  input: PlayerValuationInput,
  mode: ValuationMode = 'PERIODIC',
): PlayerValuationBreakdown {
  const baseOvrValue = getBaseOvrValue(input.ovr);
  const ageFactor = getAgeFactor(input.age);
  const positionFactor = getPositionFactor(input.primaryPosition);
  const potentialFactor = getPotentialFactor(input.ovr, input.potential, input.age);
  const leagueFactor = getLeagueFactor({
    isFreeAgent: input.isFreeAgent,
    leagueTier: input.leagueTier,
    countryRank: input.countryRank,
    continentalLevel: input.continentalLevel,
  });
  const formPerfFactor = getFormPerfFactor({
    primaryPosition: input.primaryPosition,
    form: input.form,
    appearances: input.appearances,
    goals: input.goals,
    assists: input.assists,
    cleanSheets: input.cleanSheets,
    motm: input.motm,
    averageRating: input.averageRating,
    awardsCount: input.awardsCount,
  });
  const injuryFactor = getInjuryFactor(input.recentInjuries, Boolean(input.isCurrentlyInjured));

  const rawTargetValue = Math.max(
    MIN_MARKET_VALUE,
    baseOvrValue *
      ageFactor *
      positionFactor *
      potentialFactor *
      leagueFactor *
      formPerfFactor *
      injuryFactor,
  );

  const dampedValue = applyValuationDamping(input.currentMarketValue, rawTargetValue, mode);
  const finalValue = roundMarketValue(dampedValue);

  return {
    baseOvrValue,
    ageFactor,
    positionFactor,
    potentialFactor,
    leagueFactor,
    formPerfFactor,
    injuryFactor,
    rawTargetValue: Math.round(rawTargetValue),
    dampedValue: Math.round(dampedValue),
    finalValue,
  };
}
