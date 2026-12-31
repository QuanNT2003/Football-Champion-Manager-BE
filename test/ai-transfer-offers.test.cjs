const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const {
  AI_TRANSFER_OFFERS_CRON,
  assessAiTransferOffer,
  calculateAiMentalityAdjustment,
  calculateAiPlayerImportance,
  checkAiSquadRetentionBlock,
} = require('../dist/modules/transfers/ai-transfer-offers.rules');
const { AiTransferOffersService } = require('../dist/modules/transfers/ai-transfer-offers.service');

test('AI_TRANSFER_OFFERS_CRON runs twice daily at 11:30 and 23:30 UTC', () => {
  assert.equal(AI_TRANSFER_OFFERS_CRON, '0 30 11,23 * * *');
});

test('calculateAiMentalityAdjustment reflects hidden attributes from player_mentality', () => {
  const neutral = calculateAiMentalityAdjustment({
    professionalism: 50,
    determination: 50,
    complacency: 30,
    leadership: 50,
    temperament: 50,
    pressureHandling: 50,
    greed: 50,
    ambition: 50,
    loyalty: 50,
    adaptability: 50,
    injuryProneness: 50,
  });
  assert.equal(neutral, 0);

  // Loyal model professional leader is much harder for another club to buy.
  const loyalLeader = calculateAiMentalityAdjustment({
    professionalism: 90,
    determination: 85,
    complacency: 20,
    leadership: 90,
    temperament: 80,
    pressureHandling: 85,
    greed: 25,
    ambition: 45,
    loyalty: 95,
    adaptability: 60,
    injuryProneness: 20,
  });
  assert.ok(loyalLeader > 0.15, `Expected positive adjustment > 0.15, got ${loyalLeader}`);

  // Injury-prone, hot-headed, complacent, ambitious mercenary is easier to buy.
  const redFlagMercenary = calculateAiMentalityAdjustment({
    professionalism: 35,
    determination: 40,
    complacency: 85,
    leadership: 30,
    temperament: 20,
    pressureHandling: 35,
    greed: 90,
    ambition: 90,
    loyalty: 15,
    adaptability: 70,
    injuryProneness: 90,
  });
  assert.ok(redFlagMercenary < -0.2, `Expected strong negative adjustment < -0.2, got ${redFlagMercenary}`);

  // Low adaptability raises threshold on a foreign move, not on a domestic move.
  const domesticLowAdapt = calculateAiMentalityAdjustment({ adaptability: 15 }, false);
  const foreignLowAdapt = calculateAiMentalityAdjustment({ adaptability: 15 }, true);
  assert.equal(domesticLowAdapt, 0);
  assert.ok(foreignLowAdapt > 0.04, `Expected foreign adaptability penalty > 0.04, got ${foreignLowAdapt}`);
});

test('checkAiSquadRetentionBlock protects minimum squad size and GK count', () => {
  assert.equal(
    checkAiSquadRetentionBlock('FIRST_TEAM', {
      firstTeamCount: 20,
      firstTeamGkCount: 3,
      youthCount: 20,
      youthGkCount: 2,
      isGoalkeeper: false,
    }),
    'SQUAD_MIN_SIZE',
  );

  assert.equal(
    checkAiSquadRetentionBlock('FIRST_TEAM', {
      firstTeamCount: 25,
      firstTeamGkCount: 2,
      youthCount: 20,
      youthGkCount: 2,
      isGoalkeeper: true,
    }),
    'SQUAD_MIN_GK',
  );

  assert.equal(
    checkAiSquadRetentionBlock('YOUTH_U21', {
      firstTeamCount: 25,
      firstTeamGkCount: 3,
      youthCount: 17,
      youthGkCount: 3,
      isGoalkeeper: false,
    }),
    'SQUAD_MIN_SIZE',
  );

  assert.equal(
    checkAiSquadRetentionBlock('YOUTH_U21', {
      firstTeamCount: 25,
      firstTeamGkCount: 3,
      youthCount: 20,
      youthGkCount: 2,
      isGoalkeeper: true,
    }),
    'SQUAD_MIN_GK',
  );

  assert.equal(
    checkAiSquadRetentionBlock('FIRST_TEAM', {
      firstTeamCount: 23,
      firstTeamGkCount: 3,
      youthCount: 20,
      youthGkCount: 2,
      isGoalkeeper: true,
    }),
    null,
  );
});

test('assessAiTransferOffer honours asking_price when transfer-listed unless squad floor blocks it', () => {
  const safeSquad = {
    firstTeamCount: 24,
    firstTeamGkCount: 3,
    youthCount: 20,
    youthGkCount: 3,
    isGoalkeeper: false,
  };

  const acceptedAtAsking = assessAiTransferOffer({
    offerAmount: 5_000_000,
    marketValue: 10_000_000,
    askingPrice: 5_000_000,
    isTransferListed: true,
    isLoan: false,
    age: 25,
    squadType: 'FIRST_TEAM',
    overall: 72,
    potential: 75,
    importance: 0.7,
    squadDepth: safeSquad,
  });
  assert.equal(acceptedAtAsking.accept, true);
  assert.equal(acceptedAtAsking.reason, 'OFFER_MEETS_ASKING_PRICE');
  assert.equal(acceptedAtAsking.minimumAmount, 5_000_000);

  const blockedBySquadMin = assessAiTransferOffer({
    offerAmount: 15_000_000,
    marketValue: 10_000_000,
    askingPrice: 5_000_000,
    isTransferListed: true,
    isLoan: false,
    age: 25,
    squadType: 'FIRST_TEAM',
    overall: 72,
    potential: 75,
    importance: 0.2,
    squadDepth: { ...safeSquad, firstTeamCount: 20 },
  });
  assert.equal(blockedBySquadMin.accept, false);
  assert.equal(blockedBySquadMin.reason, 'SQUAD_MIN_SIZE');
});

test('assessAiTransferOffer evaluates loan-listed players properly', () => {
  const safeSquad = {
    firstTeamCount: 24,
    firstTeamGkCount: 3,
    youthCount: 20,
    youthGkCount: 3,
    isGoalkeeper: false,
  };

  // Listed for loan & moderate importance -> accepted even if over 23.
  const listedLoan = assessAiTransferOffer({
    offerAmount: 0,
    marketValue: 4_000_000,
    isTransferListed: false,
    isLoanListed: true,
    isLoan: true,
    age: 26,
    squadType: 'FIRST_TEAM',
    overall: 70,
    potential: 72,
    importance: 0.45,
    squadDepth: safeSquad,
  });
  assert.equal(listedLoan.accept, true);
  assert.equal(listedLoan.reason, 'LOAN_LISTED_ACCEPTED');

  // Unlisted 26yo first-team player -> rejected.
  const unlistedLoan = assessAiTransferOffer({
    offerAmount: 0,
    marketValue: 4_000_000,
    isTransferListed: false,
    isLoanListed: false,
    isLoan: true,
    age: 26,
    squadType: 'FIRST_TEAM',
    overall: 70,
    potential: 72,
    importance: 0.2,
    squadDepth: safeSquad,
  });
  assert.equal(unlistedLoan.accept, false);
  assert.equal(unlistedLoan.reason, 'LOAN_PLAYER_TOO_IMPORTANT');
});

test('calculateAiPlayerImportance preserves starter valuation on Day 1 before matches are played', () => {
  const day1Starter = calculateAiPlayerImportance({
    isTacticalStarter: true,
    squadType: 'FIRST_TEAM',
    starts: 0,
    appearances: 0,
    averageRating: 0,
    seasonDay: 1,
  });
  const midSeasonBench = calculateAiPlayerImportance({
    isTacticalStarter: false,
    squadType: 'FIRST_TEAM',
    starts: 0,
    appearances: 0,
    averageRating: 0,
    seasonDay: 20,
  });
  assert.ok(day1Starter >= 0.79, `Expected Day 1 starter importance >= 0.79, got ${day1Starter}`);
  assert.equal(midSeasonBench, 0.1);
});

test('AiTransferOffersService skips paused worlds and decrements live squad depth across offers', async () => {
  let timelineWhere = null;
  const responses = [];

  const mockPrisma = {
    server_timeline: {
      findMany: async (args) => {
        timelineWhere = args.where;
        return [{ world_id: 1n, season_id: 10n, season_day: 2 }];
      },
    },
    seasons: {
      findMany: async () => [{ id: 10n }],
    },
    transfer_offers: {
      findMany: async () => [
        {
          id: 101n,
          player_id: 1001n,
          from_club_id: 50n,
          to_club_id: 60n,
          offer_amount: 8_000_000,
          is_loan: false,
          clubs_transfer_offers_from_club_idToclubs: { world_id: 1n, country_id: 1n },
          players: {
            id: 1001n,
            age: 24,
            squad_type: 'FIRST_TEAM',
            ovr: 65,
            potential: 70,
            market_value: 3_000_000,
            nationality_id: 1n,
            second_nationality_id: null,
            player_attributes: null,
            player_mentality: {
              professionalism: 50,
              determination: 50,
              complacency: 30,
              leadership: 50,
              temperament: 50,
              pressure_handling: 50,
              greed: 50,
              ambition: 50,
              loyalty: 50,
              adaptability: 50,
              injury_proneness: 50,
            },
            player_positions: [{ positions: { code: 'CM', position_attributes: [] } }],
            player_status: { is_transfer_listed: true, is_loan_listed: false, asking_price: 4_000_000 },
          },
        },
        {
          id: 102n,
          player_id: 1002n,
          from_club_id: 50n,
          to_club_id: 60n,
          offer_amount: 8_000_000,
          is_loan: false,
          clubs_transfer_offers_from_club_idToclubs: { world_id: 1n, country_id: 1n },
          players: {
            id: 1002n,
            age: 24,
            squad_type: 'FIRST_TEAM',
            ovr: 65,
            potential: 70,
            market_value: 3_000_000,
            nationality_id: 1n,
            second_nationality_id: null,
            player_attributes: null,
            player_mentality: null,
            player_positions: [{ positions: { code: 'CB', position_attributes: [] } }],
            player_status: { is_transfer_listed: true, is_loan_listed: false, asking_price: 4_000_000 },
          },
        },
      ],
    },
    player_statistics: { findMany: async () => [] },
    club_tactic_positions: { findMany: async () => [] },
    players: {
      // Club 60 starts with 21 first-team players (including 3 GKs):
      // Offer 101 can be accepted (drops to 20), Offer 102 must be rejected by SQUAD_MIN_SIZE!
      findMany: async () => Array.from({ length: 21 }, (_, idx) => ({
        id: BigInt(1000 + idx),
        current_club_id: 60n,
        squad_type: 'FIRST_TEAM',
        player_positions: [{ positions: { code: idx < 3 ? 'GK' : 'CM' } }],
      })),
    },
  };

  const mockTransfers = {
    respondOffer: async (offerId, clubId, decision) => {
      responses.push({ offerId, clubId, decision });
    },
  };

  const service = new AiTransferOffersService(mockPrisma, mockTransfers);
  await service.processPendingOffers();

  assert.deepEqual(timelineWhere, {
    is_transfer_window_open: true,
    is_paused: false,
  });
  assert.deepEqual(responses, [
    { offerId: 101n, clubId: 60n, decision: 'ACCEPTED' },
    { offerId: 102n, clubId: 60n, decision: 'REJECTED' },
  ]);
});
