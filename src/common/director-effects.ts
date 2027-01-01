const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const toStat = (value: unknown, fallback = 50): number => {
  const n = Number(value ?? fallback);
  return Number.isFinite(n) ? clamp(n, 0, 100) : fallback;
};

export interface YouthDirectorAttributesLike {
  youth_dev?: number | null;
  judge_potential?: number | null;
}

export interface YouthDirectorEffects {
  active: boolean;
  score: number;
  /** Modest additive boost to elite candidate probability (max +0.05 = +5 percentage points). */
  eliteProbabilityBonus: number;
  /** Modest floor boost for standard candidate potential (max +3; hard cap remains 99). */
  minPotentialBonus: number;
  /** Modest boost to starting OVR ceiling (max +2; still capped by potential). */
  maxOvrBonus: number;
  /** Bonus percentage points for YOUTH squad training drill chance (max +6%). */
  youthTrainingChanceBonus: number;
}

export interface FinancialDirectorLike {
  ovr?: number | null;
  staff_attributes?: {
    man_management?: number | null;
    determination?: number | null;
    adaptability?: number | null;
  } | null;
}

export interface FinancialDirectorEffects {
  active: boolean;
  score: number;
  /** Additive boost to club sponsorship appeal (max +0.08). */
  sponsorshipAppealBonus: number;
  /** Multiplier applied to rolled sponsorship offer amounts (max 1.12x = +12%). */
  sponsorshipAmountMultiplier: number;
  /** Discount rate applied to facility & stadium maintenance costs (max 0.15 = -15%). */
  maintenanceDiscountRate: number;
}

export interface MedicalAttributesLike {
  physiotherapy?: number | null;
  injury_prevent?: number | null;
  rehabilitation?: number | null;
  sports_science?: number | null;
}

export interface MedicalDepartmentEffects {
  active: boolean;
  directorScore: number;
  physioScore: number;
  combinedScore: number;
  /** Extra daily condition recovery on top of base +10 (max +3). */
  extraConditionRecovery: number;
  /** Extra daily fitness recovery on top of base +5 (max +2). */
  extraFitnessRecovery: number;
  /** Daily probability of shaving 1 extra day off active injuries (max 0.15 = 15%). */
  extraInjuryHealChance: number;
}

export const YOUTH_DIRECTOR_MAX_ELITE_PROB_BONUS = 0.05;
export const YOUTH_DIRECTOR_MAX_MIN_POTENTIAL_BONUS = 3;
export const YOUTH_DIRECTOR_MAX_OVR_BONUS = 2;
export const YOUTH_DIRECTOR_MAX_TRAINING_BONUS = 6;

export const FINANCIAL_DIRECTOR_MAX_APPEAL_BONUS = 0.08;
export const FINANCIAL_DIRECTOR_MAX_SPONSOR_MULTIPLIER_BONUS = 0.12;
export const FINANCIAL_DIRECTOR_MAX_MAINTENANCE_DISCOUNT = 0.15;

export const MEDICAL_MAX_EXTRA_CONDITION = 3;
export const MEDICAL_MAX_EXTRA_FITNESS = 2;
export const MEDICAL_MAX_EXTRA_HEAL_CHANCE = 0.15;

export function computeYouthDirectorScore(attrs?: YouthDirectorAttributesLike | null): number {
  if (!attrs) return 0;
  const youthDev = toStat(attrs.youth_dev);
  const judgePot = toStat(attrs.judge_potential);
  return Math.round((youthDev * 0.65 + judgePot * 0.35) * 10) / 10;
}

export function computeYouthDirectorEffects(attrs?: YouthDirectorAttributesLike | null): YouthDirectorEffects {
  if (!attrs) {
    return {
      active: false,
      score: 0,
      eliteProbabilityBonus: 0,
      minPotentialBonus: 0,
      maxOvrBonus: 0,
      youthTrainingChanceBonus: 0,
    };
  }
  const score = computeYouthDirectorScore(attrs);
  const ratio = score / 100;
  return {
    active: true,
    score,
    eliteProbabilityBonus: Math.round(ratio * YOUTH_DIRECTOR_MAX_ELITE_PROB_BONUS * 10000) / 10000,
    minPotentialBonus: Math.round(ratio * YOUTH_DIRECTOR_MAX_MIN_POTENTIAL_BONUS),
    maxOvrBonus: Math.round(ratio * YOUTH_DIRECTOR_MAX_OVR_BONUS),
    youthTrainingChanceBonus: Math.round(ratio * YOUTH_DIRECTOR_MAX_TRAINING_BONUS * 10) / 10,
  };
}

export function computeFinancialDirectorScore(staff?: FinancialDirectorLike | null): number {
  if (!staff) return 0;
  const ovr = toStat(staff.ovr);
  const attrs = staff.staff_attributes;
  const manMgmt = toStat(attrs?.man_management);
  const det = toStat(attrs?.determination);
  const adapt = toStat(attrs?.adaptability);
  return Math.round((ovr * 0.4 + manMgmt * 0.3 + det * 0.2 + adapt * 0.1) * 10) / 10;
}

export function computeFinancialDirectorEffects(staff?: FinancialDirectorLike | null): FinancialDirectorEffects {
  if (!staff) {
    return {
      active: false,
      score: 0,
      sponsorshipAppealBonus: 0,
      sponsorshipAmountMultiplier: 1,
      maintenanceDiscountRate: 0,
    };
  }
  const score = computeFinancialDirectorScore(staff);
  const ratio = score / 100;
  return {
    active: true,
    score,
    sponsorshipAppealBonus: Math.round(ratio * FINANCIAL_DIRECTOR_MAX_APPEAL_BONUS * 10000) / 10000,
    sponsorshipAmountMultiplier: Math.round((1 + ratio * FINANCIAL_DIRECTOR_MAX_SPONSOR_MULTIPLIER_BONUS) * 10000) / 10000,
    maintenanceDiscountRate: Math.round(ratio * FINANCIAL_DIRECTOR_MAX_MAINTENANCE_DISCOUNT * 10000) / 10000,
  };
}

export function computeMedicalStaffScore(attrs?: MedicalAttributesLike | null): number {
  if (!attrs) return 0;
  const physio = toStat(attrs.physiotherapy);
  const prevent = toStat(attrs.injury_prevent);
  const rehab = toStat(attrs.rehabilitation);
  const science = toStat(attrs.sports_science);
  return Math.round((physio * 0.35 + prevent * 0.30 + rehab * 0.20 + science * 0.15) * 10) / 10;
}

export function computeMedicalDepartmentEffects(
  directorAttrs?: MedicalAttributesLike | null,
  physioAttrs?: MedicalAttributesLike | null,
): MedicalDepartmentEffects {
  const directorScore = computeMedicalStaffScore(directorAttrs);
  const physioScore = computeMedicalStaffScore(physioAttrs);
  if (directorScore === 0 && physioScore === 0) {
    return {
      active: false,
      directorScore: 0,
      physioScore: 0,
      combinedScore: 0,
      extraConditionRecovery: 0,
      extraFitnessRecovery: 0,
      extraInjuryHealChance: 0,
    };
  }

  let combinedScore = 0;
  if (directorScore > 0 && physioScore > 0) {
    combinedScore = directorScore * 0.55 + physioScore * 0.45;
  } else if (directorScore > 0) {
    combinedScore = directorScore * 0.75;
  } else {
    combinedScore = physioScore * 0.60;
  }
  combinedScore = Math.round(clamp(combinedScore, 0, 100) * 10) / 10;
  const ratio = combinedScore / 100;

  return {
    active: true,
    directorScore,
    physioScore,
    combinedScore,
    extraConditionRecovery: Math.round(ratio * MEDICAL_MAX_EXTRA_CONDITION),
    extraFitnessRecovery: Math.round(ratio * MEDICAL_MAX_EXTRA_FITNESS),
    extraInjuryHealChance: Math.round(ratio * MEDICAL_MAX_EXTRA_HEAL_CHANCE * 10000) / 10000,
  };
}
