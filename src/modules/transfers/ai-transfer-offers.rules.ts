import {
  AI_MIN_FIRST_TEAM_GK,
  AI_MIN_FIRST_TEAM_SIZE,
  AI_MIN_YOUTH_GK,
  AI_MIN_YOUTH_SIZE,
  getAiProfileConfig,
} from '../competitions/ai-club-maintenance.rules';
import { isYouthSquadType } from '../players/squad-limits';

/** Runs twice daily at 11:30 and 23:30 UTC (mid-day response + pre-midnight pass before 00:00 advanceDay closes transfer windows). */
export const AI_TRANSFER_OFFERS_CRON = '0 30 11,23 * * *';

export interface AiPlayerMentalityInput {
  professionalism?: number | null;
  determination?: number | null;
  complacency?: number | null;
  leadership?: number | null;
  temperament?: number | null;
  pressureHandling?: number | null;
  greed?: number | null;
  ambition?: number | null;
  loyalty?: number | null;
  adaptability?: number | null;
  injuryProneness?: number | null;
}

export interface AiSquadDepthInput {
  firstTeamCount: number;
  firstTeamGkCount: number;
  youthCount: number;
  youthGkCount: number;
  isGoalkeeper: boolean;
}

export interface AiTransferOfferAssessmentInput {
  offerAmount: number;
  marketValue: number;
  askingPrice?: number | null;
  isTransferListed: boolean;
  isLoanListed?: boolean;
  isLoan: boolean;
  age: number;
  squadType: string;
  overall: number;
  potential: number;
  importance: number;
  mentality?: AiPlayerMentalityInput | null;
  isForeignMove?: boolean;
  squadDepth?: AiSquadDepthInput | null;
  aiProfile?: string | null;
}

export type AiTransferOfferReason =
  | 'OFFER_MEETS_MINIMUM'
  | 'OFFER_MEETS_ASKING_PRICE'
  | 'SELLING_CLUB_PROFIT_TARGET'
  | 'OFFER_BELOW_MINIMUM'
  | 'LOAN_LISTED_ACCEPTED'
  | 'LOAN_FOR_DEVELOPMENT'
  | 'LOAN_PLAYER_TOO_IMPORTANT'
  | 'SQUAD_MIN_SIZE'
  | 'SQUAD_MIN_GK';

export interface AiTransferOfferAssessment {
  accept: boolean;
  reason: AiTransferOfferReason;
  referenceValue: number;
  minimumAmount: number;
  minimumRatio: number;
  mentalityAdjustment: number;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const normalizeMentalityStat = (value: number | null | undefined, fallback: number): number => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? clamp(num, 1, 100) : fallback;
};

/**
 * Evaluates the 11 hidden attributes from `player_mentality` to adjust the AI club's
 * minimum acceptable ratio (positive = harder to buy / higher price; negative = easier to buy / discount).
 */
export function calculateAiMentalityAdjustment(
  mentality?: AiPlayerMentalityInput | null,
  isForeignMove: boolean = false,
): number {
  if (!mentality) return 0;

  const professionalism = normalizeMentalityStat(mentality.professionalism, 50);
  const determination = normalizeMentalityStat(mentality.determination, 50);
  const complacency = normalizeMentalityStat(mentality.complacency, 30);
  const leadership = normalizeMentalityStat(mentality.leadership, 50);
  const temperament = normalizeMentalityStat(mentality.temperament, 50);
  const pressureHandling = normalizeMentalityStat(mentality.pressureHandling, 50);
  const greed = normalizeMentalityStat(mentality.greed, 50);
  const ambition = normalizeMentalityStat(mentality.ambition, 50);
  const loyalty = normalizeMentalityStat(mentality.loyalty, 50);
  const adaptability = normalizeMentalityStat(mentality.adaptability, 50);
  const injuryProneness = normalizeMentalityStat(mentality.injuryProneness, 50);

  // Loyalty raises retention threshold; ambition & greed make the player more open to leaving.
  const loyaltyEffect = ((loyalty - 50) / 50) * 0.10;
  const ambitionEffect = -((ambition - 50) / 50) * 0.07;
  const greedEffect = -((greed - 50) / 50) * 0.04;

  // Clubs strongly value leaders, model professionals, and resilient big-game players.
  const coreMentalAvg = (professionalism + determination + leadership + pressureHandling) / 4;
  const coreMentalEffect = ((coreMentalAvg - 50) / 50) * 0.10;

  // Red flags make the AI club more willing to sell at a discount.
  const injuryDiscount = injuryProneness > 60 ? ((injuryProneness - 60) / 40) * 0.12 : 0;
  const temperamentDiscount = temperament < 40 ? ((40 - temperament) / 40) * 0.07 : 0;
  const complacencyDiscount = complacency > 60 ? ((complacency - 60) / 40) * 0.07 : 0;

  // Players with low adaptability are reluctant to move to a foreign country.
  const adaptabilityPenalty = isForeignMove && adaptability < 40
    ? ((40 - adaptability) / 40) * 0.08
    : 0;

  return clamp(
    loyaltyEffect
      + ambitionEffect
      + greedEffect
      + coreMentalEffect
      - injuryDiscount
      - temperamentDiscount
      - complacencyDiscount
      + adaptabilityPenalty,
    -0.25,
    0.25,
  );
}

/**
 * Checks whether letting a player leave would drop the AI club below its minimum squad
 * or goalkeeper floor for that squad group.
 */
export function checkAiSquadRetentionBlock(
  squadType: string,
  squadDepth?: AiSquadDepthInput | null,
): 'SQUAD_MIN_SIZE' | 'SQUAD_MIN_GK' | null {
  if (!squadDepth) return null;

  if (isYouthSquadType(squadType)) {
    if (squadDepth.isGoalkeeper && squadDepth.youthGkCount <= AI_MIN_YOUTH_GK) {
      return 'SQUAD_MIN_GK';
    }
    if (squadDepth.youthCount <= AI_MIN_YOUTH_SIZE) {
      return 'SQUAD_MIN_SIZE';
    }
    return null;
  }

  if (squadDepth.isGoalkeeper && squadDepth.firstTeamGkCount <= AI_MIN_FIRST_TEAM_GK) {
    return 'SQUAD_MIN_GK';
  }
  if (squadDepth.firstTeamCount <= AI_MIN_FIRST_TEAM_SIZE) {
    return 'SQUAD_MIN_SIZE';
  }
  return null;
}

/**
 * AI clubs set a higher asking threshold for players they rely on or rate highly,
 * factoring in hidden mentality traits (`player_mentality`), squad depth floors,
 * explicit transfer/loan listings, and market valuation.
 */
export function assessAiTransferOffer(input: AiTransferOfferAssessmentInput): AiTransferOfferAssessment {
  const overall = clamp(Number(input.overall) || 0, 1, 100);
  const potential = clamp(Number(input.potential) || overall, overall, 100);
  const importance = clamp(Number(input.importance) || 0, 0, 1);
  const age = Math.max(0, Number(input.age) || 0);
  const mentalityAdjustment = calculateAiMentalityAdjustment(
    input.mentality,
    Boolean(input.isForeignMove),
  );

  // Never allow a transfer or loan to strip the AI club below its playable squad / GK floor.
  const retentionBlock = checkAiSquadRetentionBlock(input.squadType, input.squadDepth);
  if (retentionBlock) {
    return {
      accept: false,
      reason: retentionBlock,
      referenceValue: 0,
      minimumAmount: 0,
      minimumRatio: 0,
      mentalityAdjustment,
    };
  }

  if (input.isLoan) {
    if (input.isLoanListed && importance <= 0.65) {
      return {
        accept: true,
        reason: 'LOAN_LISTED_ACCEPTED',
        referenceValue: 0,
        minimumAmount: 0,
        minimumRatio: 0,
        mentalityAdjustment,
      };
    }

    const isDevelopmentLoan = age <= 23
      && importance <= 0.3
      && (input.squadType !== 'FIRST_TEAM' || overall <= 65);

    return {
      accept: isDevelopmentLoan,
      reason: isDevelopmentLoan ? 'LOAN_FOR_DEVELOPMENT' : 'LOAN_PLAYER_TOO_IMPORTANT',
      referenceValue: 0,
      minimumAmount: 0,
      minimumRatio: 0,
      mentalityAdjustment,
    };
  }

  const marketValue = Math.max(0, Number(input.marketValue) || 0);
  // Older or incomplete player records can have no market value. Estimate a modest
  // baseline from current ability so those offers can still be evaluated consistently.
  const referenceValue = marketValue > 0
    ? marketValue
    : Math.max(250_000, 250_000 * Math.pow(overall / 50, 4));

  const abilityPremium = clamp((overall - 65) * 0.012, -0.12, 0.3);
  const potentialPremium = age <= 23 ? clamp((potential - overall) * 0.008, 0, 0.16) : 0;
  const ageDiscount = clamp(Math.max(0, age - 29) * 0.035, 0, 0.21);
  const listingDiscount = input.isTransferListed ? 0.18 : 0;
  const minimumRatio = clamp(
    0.8
      + importance * 0.45
      + abilityPremium
      + potentialPremium
      + mentalityAdjustment
      - ageDiscount
      - listingDiscount,
    0.55,
    1.8,
  );

  const askingPrice = Math.max(0, Number(input.askingPrice) || 0);
  const offerAmount = Number(input.offerAmount) || 0;

  // If the AI club explicitly transfer-listed the player with an asking price, honour that price.
  if (input.isTransferListed && askingPrice > 0) {
    const accept = offerAmount >= askingPrice;
    return {
      accept,
      reason: accept ? 'OFFER_MEETS_ASKING_PRICE' : 'OFFER_BELOW_MINIMUM',
      referenceValue,
      minimumAmount: askingPrice,
      minimumRatio,
      mentalityAdjustment,
    };
  }

  // SELLING_CLUB profile: willing to sell even KEY_PLAYER starters when offer hits profit threshold (>= 115% market value)
  const profitRatio = getAiProfileConfig(input.aiProfile).sellingClubProfitAcceptRatio;
  if (profitRatio != null && profitRatio > 0) {
    const profitTarget = Math.round(referenceValue * profitRatio);
    if (offerAmount >= profitTarget) {
      return {
        accept: true,
        reason: 'SELLING_CLUB_PROFIT_TARGET',
        referenceValue,
        minimumAmount: profitTarget,
        minimumRatio: profitRatio,
        mentalityAdjustment,
      };
    }
  }

  const minimumAmount = Math.max(askingPrice, referenceValue * minimumRatio);
  const accept = offerAmount >= minimumAmount;

  return {
    accept,
    reason: accept ? 'OFFER_MEETS_MINIMUM' : 'OFFER_BELOW_MINIMUM',
    referenceValue,
    minimumAmount,
    minimumRatio,
    mentalityAdjustment,
  };
}

export interface AiPlayerImportanceInput {
  isTacticalStarter: boolean;
  squadType: string;
  starts: number;
  appearances: number;
  averageRating: number;
  seasonDay?: number;
}

/** Rates how costly it is for a club to lose this player, on a 0..1 scale. */
export function calculateAiPlayerImportance(input: AiPlayerImportanceInput): number {
  const starts = Math.max(0, Number(input.starts) || 0);
  const appearances = Math.max(0, Number(input.appearances) || 0);
  const averageRating = Math.max(0, Number(input.averageRating) || 0);
  const seasonDay = Math.max(1, Number(input.seasonDay) || 1);

  const matchContribution =
    Math.min(0.25, starts * 0.025)
    + Math.min(0.12, appearances * 0.008)
    + (averageRating >= 7.2 ? 0.05 : 0);

  // Early in the season (before matches have been played), tactical starters retain a baseline
  // match-importance floor so AI stars cannot be bought cheaply on Day 1.
  const earlySeasonStarterFloor = input.isTacticalStarter && appearances < 5 && seasonDay <= 10
    ? 0.25 * (1 - appearances / 5)
    : 0;

  return clamp(
    (input.isTacticalStarter ? 0.45 : 0)
      + (input.squadType === 'FIRST_TEAM' ? 0.1 : 0)
      + Math.max(matchContribution, earlySeasonStarterFloor),
    0,
    1,
  );
}
