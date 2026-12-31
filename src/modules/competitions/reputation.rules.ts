export const REPUTATION_MIN = 100;
export const REPUTATION_MAX = 10_000;

export const POST_MATCH_REP_HIGH_RATING_THRESHOLD = 8.5;
export const POST_MATCH_REP_MIN_MINUTES = 15;
export const END_OF_SEASON_FULL_CREDIT_APPEARANCES = 5;

export function clampReputation(value: number): number {
  if (!Number.isFinite(value)) return 1000;
  return Math.max(REPUTATION_MIN, Math.min(REPUTATION_MAX, Math.round(value)));
}

/**
 * Applies a raw reputation delta with diminishing returns at high reputation
 * and gentler decay near the floor so scores stay balanced over many seasons.
 */
export function applyReputationDelta(currentReputation: number, rawDelta: number): number {
  const current = clampReputation(currentReputation);
  if (!Number.isFinite(rawDelta) || rawDelta === 0) return current;

  let adjusted: number;
  if (rawDelta > 0) {
    let scale = 1.0;
    if (current >= 9300) scale = 0.15;
    else if (current >= 8500) scale = 0.30;
    else if (current >= 7500) scale = 0.50;
    else if (current >= 6000) scale = 0.75;
    adjusted = Math.max(1, Math.round(rawDelta * scale));
  } else {
    const scale = current < 1500 ? 0.5 : 1.0;
    adjusted = Math.min(-1, Math.round(rawDelta * scale));
  }

  return clampReputation(current + adjusted);
}

/**
 * Returns competition importance multiplier for post-match reputation changes.
 * Returns 0 for friendlies so friendly matches never farm reputation.
 */
export function getCompetitionReputationWeight(params: {
  competitionType?: string | null;
  tier?: number | null;
  participantType?: string | null;
}): number {
  const type = String(params.competitionType ?? '').toUpperCase();
  const participant = String(params.participantType ?? '').toUpperCase();
  const tier = Number(params.tier ?? 0);

  if (type === 'FRIENDLY' || type.includes('FRIENDLY')) return 0;
  if (participant === 'YOUTH_CLUB' || type.includes('YOUTH')) return 0.5;

  if (type.includes('CONTINENTAL')) {
    if (type === 'CONTINENTAL_CLUB_C1' || type.includes('CHAMPIONS') || tier === 1) return 1.5;
    if (type === 'CONTINENTAL_CLUB_C2' || type.includes('EUROPA') || tier === 2) return 1.3;
    return 1.15;
  }

  if (type === 'DOMESTIC_CUP' || type === 'DOMESTIC_SUPER_CUP') return 1.2;

  if (type === 'DOMESTIC_LEAGUE') {
    if (tier <= 1) return 1.2;
    if (tier === 2) return 1.0;
    if (tier === 3) return 0.85;
    return 0.7;
  }

  return 1.0;
}

export function computePostMatchPlayerReputationDelta(input: {
  rating: number;
  isMotm: boolean;
  redCards: number;
  minutes: number;
  competitionWeight: number;
}): number {
  if (input.competitionWeight <= 0 || input.minutes < POST_MATCH_REP_MIN_MINUTES) {
    return 0;
  }

  let base = 0;
  if (input.rating >= 9.5) {
    base += 50;
  } else if (input.rating >= 9.0) {
    base += 30;
  } else if (input.rating >= POST_MATCH_REP_HIGH_RATING_THRESHOLD) {
    base += 15;
  } else if (input.rating > 0 && input.rating <= 5.0) {
    base -= 12;
  } else if (input.rating > 5.0 && input.rating <= 5.5) {
    base -= 6;
  }

  if (input.isMotm && input.rating >= 8.0) {
    base += 10;
  }

  if (input.redCards > 0) {
    base -= 10;
  }

  if (base === 0) return 0;
  return Math.round(base * input.competitionWeight);
}

export function computePostMatchHeadCoachReputationDelta(input: {
  isWinner: boolean;
  isDraw: boolean;
  isKnockout: boolean;
  isFinal: boolean;
  ownClubReputation: number;
  opponentClubReputation: number;
  goalDiff: number;
  competitionWeight: number;
}): number {
  if (input.competitionWeight <= 0) return 0;

  let base = 0;
  const repGap = input.opponentClubReputation - input.ownClubReputation;

  if (input.isWinner) {
    if (input.isFinal) {
      base += 35;
    } else if (input.isKnockout) {
      base += 15;
    }

    if (repGap >= 1500) {
      base += 25;
    } else if (repGap >= 800) {
      base += 15;
    }
  } else if (!input.isDraw) {
    // Heavy defeat against a comparable or weaker opponent hurts manager standing
    if (input.goalDiff <= -4 && repGap <= 300) {
      base -= 15;
    } else if (input.goalDiff <= -3 && repGap <= -500) {
      base -= 10;
    }
  }

  if (base === 0) return 0;
  return Math.round(base * input.competitionWeight);
}

export function computeLeagueEndOfSeasonClubDelta(params: {
  tier: number;
  position: number;
  totalTeams: number;
}): number {
  const tier = Math.max(1, Math.min(4, Number(params.tier || 1)));
  const { position, totalTeams } = params;
  if (position <= 0 || totalTeams < 4) return 0;

  if (position === 1) {
    return tier === 1 ? 300 : tier === 2 ? 180 : tier === 3 ? 120 : 80;
  }
  if (position === 2) {
    return tier === 1 ? 150 : tier === 2 ? 90 : tier === 3 ? 60 : 40;
  }
  if (position <= 4) {
    return tier === 1 ? 100 : tier === 2 ? 50 : 25;
  }

  // Relegation zone (bottom 3 for >= 16 teams, bottom 2 for smaller groups) for Tiers 1-3
  const relegationSlots = totalTeams >= 16 ? 3 : 2;
  if (tier <= 3 && position > totalTeams - relegationSlots) {
    return tier === 1 ? -140 : tier === 2 ? -100 : -70;
  }

  return 0;
}

export type CupAchievementStage = 'CHAMPION' | 'RUNNER_UP' | 'SEMI_FINAL' | 'QUARTER_FINAL';

export function computeCupEndOfSeasonDelta(params: {
  competitionType?: string | null;
  tier?: number | null;
  participantType?: string | null;
  stage: CupAchievementStage;
}): number {
  const type = String(params.competitionType ?? '').toUpperCase();
  const participant = String(params.participantType ?? '').toUpperCase();
  const tier = Number(params.tier ?? 0);

  if (participant === 'YOUTH_CLUB' || type.includes('YOUTH')) {
    switch (params.stage) {
      case 'CHAMPION':
        return 100;
      case 'RUNNER_UP':
        return 50;
      case 'SEMI_FINAL':
        return 25;
      default:
        return 0;
    }
  }

  if (type === 'DOMESTIC_SUPER_CUP') {
    if (params.stage === 'CHAMPION') return 100;
    if (params.stage === 'RUNNER_UP') return 30;
    return 0;
  }

  if (type === 'DOMESTIC_CUP') {
    switch (params.stage) {
      case 'CHAMPION':
        return 200;
      case 'RUNNER_UP':
        return 100;
      case 'SEMI_FINAL':
        return 60;
      case 'QUARTER_FINAL':
        return 25;
    }
  }

  if (type.includes('CONTINENTAL')) {
    const isC1 = type === 'CONTINENTAL_CLUB_C1' || type.includes('CHAMPIONS') || tier === 1;
    const isC2 = type === 'CONTINENTAL_CLUB_C2' || type.includes('EUROPA') || tier === 2;
    if (isC1) {
      switch (params.stage) {
        case 'CHAMPION':
          return 500;
        case 'RUNNER_UP':
          return 300;
        case 'SEMI_FINAL':
          return 180;
        case 'QUARTER_FINAL':
          return 100;
      }
    }
    if (isC2) {
      switch (params.stage) {
        case 'CHAMPION':
          return 350;
        case 'RUNNER_UP':
          return 200;
        case 'SEMI_FINAL':
          return 120;
        case 'QUARTER_FINAL':
          return 60;
      }
    }
    // C3 / Conference
    switch (params.stage) {
      case 'CHAMPION':
        return 250;
      case 'RUNNER_UP':
        return 150;
      case 'SEMI_FINAL':
        return 80;
      case 'QUARTER_FINAL':
        return 40;
    }
  }

  return 0;
}

export function scalePlayerEndOfSeasonDelta(clubDelta: number, appearances: number): number {
  if (clubDelta === 0 || appearances <= 0) return 0;
  if (clubDelta > 0) {
    if (appearances >= END_OF_SEASON_FULL_CREDIT_APPEARANCES) return Math.round(clubDelta);
    return Math.round(clubDelta * 0.35);
  }
  // Negative club delta (e.g. relegation) impacts regular starters modestly
  if (appearances >= END_OF_SEASON_FULL_CREDIT_APPEARANCES) return Math.round(clubDelta * 0.6);
  return Math.round(clubDelta * 0.25);
}

export function isYouthSquadType(squadType?: string | null): boolean {
  const s = String(squadType || '').toUpperCase();
  return s.startsWith('YOUTH_') || s === 'YOUTH_TEAM';
}

export function scaleStaffEndOfSeasonDelta(clubDelta: number, role: string): number {
  if (clubDelta === 0) return 0;
  const r = String(role || '').toUpperCase();
  if (r === 'HEAD_COACH' || r === 'HEAD_COACH_YOUTH') {
    return Math.round(clubDelta);
  }
  if (r === 'ASSISTANT_COACH' || r === 'ASSISTANT_COACH_YOUTH' || r.endsWith('_DIRECTOR')) {
    return Math.round(clubDelta * 0.6);
  }
  return Math.round(clubDelta * 0.4);
}

export function computeInactivePlayerSeasonDecay(params: {
  appearances: number;
  age: number;
  isYouthSquad: boolean;
}): number {
  if (params.isYouthSquad) return 0;
  if (params.appearances === 0 && params.age >= 21) return -35;
  if (params.appearances <= 2 && params.age >= 23) return -15;
  return 0;
}

export function computeStaffSackedReputationDelta(role?: string | null): number {
  const r = String(role || '').toUpperCase();
  if (r === 'HEAD_COACH') return -75;
  if (r === 'HEAD_COACH_YOUTH') return -40;
  return -25;
}

export function classifyKnockoutRoundStage(
  roundName?: string | null,
  stageName?: string | null,
): CupAchievementStage | null {
  const combined = `${roundName ?? ''} ${stageName ?? ''}`.toLowerCase();
  if (/\bsemi[\s-]*final\b|bán kết|\bsf\b/.test(combined)) return 'SEMI_FINAL';
  if (/\bquarter[\s-]*final\b|tứ kết|\bqf\b/.test(combined)) return 'QUARTER_FINAL';
  return null;
}
