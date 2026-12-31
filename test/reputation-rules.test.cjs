const test = require('node:test');
const assert = require('node:assert/strict');
const {
  REPUTATION_MIN,
  REPUTATION_MAX,
  applyReputationDelta,
  getCompetitionReputationWeight,
  computePostMatchPlayerReputationDelta,
  computePostMatchHeadCoachReputationDelta,
  computeLeagueEndOfSeasonClubDelta,
  computeCupEndOfSeasonDelta,
  scalePlayerEndOfSeasonDelta,
  scaleStaffEndOfSeasonDelta,
  computeInactivePlayerSeasonDecay,
  computeStaffSackedReputationDelta,
  classifyKnockoutRoundStage,
  isYouthSquadType,
} = require('../dist/modules/competitions/reputation.rules');
const { ReputationService } = require('../dist/modules/competitions/reputation.service');

test('applyReputationDelta applies diminishing returns at high rep and clamps bounds', () => {
  assert.equal(applyReputationDelta(3000, 100), 3100);
  assert.equal(applyReputationDelta(7000, 100), 7075);
  assert.equal(applyReputationDelta(8000, 100), 8050);
  assert.equal(applyReputationDelta(9500, 100), 9515);
  assert.equal(applyReputationDelta(9995, 500), REPUTATION_MAX);

  // Decay near floor is softened and never drops below REPUTATION_MIN
  assert.equal(applyReputationDelta(1200, -100), 1150);
  assert.equal(applyReputationDelta(110, -500), REPUTATION_MIN);
});

test('post-match player reputation rewards >= 8.5 ratings & MOTM, penalizes poor/red card, ignores friendlies', () => {
  const c1Weight = getCompetitionReputationWeight({ competitionType: 'CONTINENTAL_CHAMPIONS_LEAGUE', tier: 1 });
  const friendlyWeight = getCompetitionReputationWeight({ competitionType: 'FRIENDLY', tier: 0 });
  assert.equal(c1Weight, 1.5);
  assert.equal(friendlyWeight, 0);

  // Friendly match gives 0 even with 9.8 rating
  assert.equal(
    computePostMatchPlayerReputationDelta({ rating: 9.8, isMotm: true, redCards: 0, minutes: 90, competitionWeight: friendlyWeight }),
    0,
  );

  // 8.5 rating in C1 => 15 * 1.5 = 23
  assert.equal(
    computePostMatchPlayerReputationDelta({ rating: 8.5, isMotm: false, redCards: 0, minutes: 90, competitionWeight: c1Weight }),
    23,
  );

  // 9.1 rating + MOTM in C1 => (30 + 10) * 1.5 = 60
  assert.equal(
    computePostMatchPlayerReputationDelta({ rating: 9.1, isMotm: true, redCards: 0, minutes: 90, competitionWeight: c1Weight }),
    60,
  );

  // 8.4 rating without MOTM => 0
  assert.equal(
    computePostMatchPlayerReputationDelta({ rating: 8.4, isMotm: false, redCards: 0, minutes: 90, competitionWeight: c1Weight }),
    0,
  );

  // Poor rating + red card => (-12 - 10) * 1.0 = -22
  assert.equal(
    computePostMatchPlayerReputationDelta({ rating: 4.8, isMotm: false, redCards: 1, minutes: 60, competitionWeight: 1.0 }),
    -22,
  );
});

test('post-match head coach reputation rewards knockout/final wins and upsets, penalizes heavy defeats', () => {
  const upsetFinal = computePostMatchHeadCoachReputationDelta({
    isWinner: true,
    isDraw: false,
    isKnockout: true,
    isFinal: true,
    ownClubReputation: 4000,
    opponentClubReputation: 6000,
    goalDiff: 1,
    competitionWeight: 1.5,
  });
  // (35 final + 25 major upset) * 1.5 = 90
  assert.equal(upsetFinal, 90);

  const heavyLoss = computePostMatchHeadCoachReputationDelta({
    isWinner: false,
    isDraw: false,
    isKnockout: false,
    isFinal: false,
    ownClubReputation: 5000,
    opponentClubReputation: 4500,
    goalDiff: -4,
    competitionWeight: 1.2,
  });
  assert.equal(heavyLoss, -18);
});

test('end-of-season league, cup, player appearance scaling, staff scaling, and decay rules', () => {
  // League
  assert.equal(computeLeagueEndOfSeasonClubDelta({ tier: 1, position: 1, totalTeams: 16 }), 300);
  assert.equal(computeLeagueEndOfSeasonClubDelta({ tier: 1, position: 4, totalTeams: 16 }), 100);
  assert.equal(computeLeagueEndOfSeasonClubDelta({ tier: 1, position: 15, totalTeams: 16 }), -140);
  assert.equal(computeLeagueEndOfSeasonClubDelta({ tier: 4, position: 16, totalTeams: 16 }), 0);

  // Cups (using actual DB enum values)
  assert.equal(computeCupEndOfSeasonDelta({ competitionType: 'CONTINENTAL_CLUB_C1', tier: 0, stage: 'CHAMPION' }), 500);
  assert.equal(computeCupEndOfSeasonDelta({ competitionType: 'CONTINENTAL_CLUB_C1', tier: 0, stage: 'SEMI_FINAL' }), 180);
  assert.equal(computeCupEndOfSeasonDelta({ competitionType: 'CONTINENTAL_CLUB_C2', tier: 0, stage: 'CHAMPION' }), 350);
  assert.equal(computeCupEndOfSeasonDelta({ competitionType: 'CONTINENTAL_CLUB_C3', tier: 0, stage: 'CHAMPION' }), 250);
  assert.equal(computeCupEndOfSeasonDelta({ competitionType: 'DOMESTIC_CUP', tier: 0, stage: 'SEMI_FINAL' }), 60);
  assert.equal(computeCupEndOfSeasonDelta({ competitionType: 'DOMESTIC_YOUTH_CUP', participantType: 'YOUTH_CLUB', stage: 'CHAMPION' }), 100);

  // Player scaling by appearances
  assert.equal(scalePlayerEndOfSeasonDelta(300, 10), 300);
  assert.equal(scalePlayerEndOfSeasonDelta(300, 2), 105);
  assert.equal(scalePlayerEndOfSeasonDelta(300, 0), 0);
  assert.equal(scalePlayerEndOfSeasonDelta(-140, 12), -84);

  // Staff scaling & sacking penalty (actual DB enums)
  assert.equal(scaleStaffEndOfSeasonDelta(300, 'HEAD_COACH'), 300);
  assert.equal(scaleStaffEndOfSeasonDelta(300, 'ASSISTANT_COACH'), 180);
  assert.equal(scaleStaffEndOfSeasonDelta(300, 'ASSISTANT_COACH_YOUTH'), 180);
  assert.equal(scaleStaffEndOfSeasonDelta(300, 'YOUTH_DIRECTOR'), 180);
  assert.equal(scaleStaffEndOfSeasonDelta(300, 'SCOUT_DIRECTOR'), 180);
  assert.equal(scaleStaffEndOfSeasonDelta(300, 'FITNESS_COACH'), 120);
  assert.equal(computeStaffSackedReputationDelta('HEAD_COACH'), -75);
  assert.equal(computeStaffSackedReputationDelta('ASSISTANT_COACH'), -25);

  // Youth squad type helper
  assert.equal(isYouthSquadType('YOUTH_U21'), true);
  assert.equal(isYouthSquadType('YOUTH_U19'), true);
  assert.equal(isYouthSquadType('FIRST_TEAM'), false);
  assert.equal(isYouthSquadType('RESERVES'), false);

  // Inactive senior decay
  assert.equal(computeInactivePlayerSeasonDecay({ appearances: 0, age: 24, isYouthSquad: false }), -35);
  assert.equal(computeInactivePlayerSeasonDecay({ appearances: 0, age: 18, isYouthSquad: true }), 0);

  // Knockout stage classifier
  assert.equal(classifyKnockoutRoundStage('Semi-Final Leg 1', 'Knockout Stage'), 'SEMI_FINAL');
  assert.equal(classifyKnockoutRoundStage('Tứ kết', ''), 'QUARTER_FINAL');
  assert.equal(classifyKnockoutRoundStage('Final', ''), null);
});

test('ReputationService skips FRIENDLY match_type in post-match and isolates Youth Cup 30% club bonus from senior squad', async () => {
  const executedSql = [];
  const mockPrisma = {
    matches: {
      findUnique: async () => ({
        id: 1n,
        status: 'FINISHED',
        match_type: 'FRIENDLY',
        competition_seasons: { competitions: { competition_type: 'DOMESTIC_LEAGUE', tier: 1, participant_type: 'CLUB' } },
        match_lineups: [],
      }),
      findMany: async () => [],
    },
    competition_seasons: { findMany: async () => [] },
    club_trophies: {
      findMany: async () => [
        {
          club_id: 10n,
          competition_id: 99n,
          competition_season_id: 990n,
          title_type: 'CHAMPION',
          competitions: { competition_type: 'DOMESTIC_YOUTH_CUP', tier: 0, participant_type: 'YOUTH_CLUB' },
        },
      ],
    },
    clubs: {
      findMany: async () => [{ id: 10n, reputation: 2000 }],
    },
    players: {
      findMany: async () => [
        // 21 after aging => seasonAge=20 => should NOT decay; senior player with 10 apps must NOT get youth cup 30% bonus
        { id: 101n, age: 21, reputation: 2000, squad_type: 'FIRST_TEAM' },
        // YOUTH_U21 age 22 with 0 apps => must NOT decay
        { id: 102n, age: 22, reputation: 1500, squad_type: 'YOUTH_U21' },
      ],
    },
    staff_contracts: {
      findMany: async () => [
        // Senior HEAD_COACH must NOT get youth cup 30% bonus
        { club_id: 10n, staff_id: 201n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', staff: { id: 201n, reputation: 2000, is_retired: false } },
        // Youth FITNESS_COACH (squad_type = YOUTH_U21, role doesn't contain YOUTH) MUST get youth cup bonus
        { club_id: 10n, staff_id: 202n, role: 'FITNESS_COACH', squad_type: 'YOUTH_U21', staff: { id: 202n, reputation: 2000, is_retired: false } },
      ],
    },
    $queryRaw: async () => [
      { player_id: 101n, club_id: 10n, is_youth_match: 0, apps: 10n },
    ],
    $executeRaw: async (sql) => {
      executedSql.push(sql);
      return 1;
    },
  };

  const svc = new ReputationService(mockPrisma);

  const friendlyRes = await svc.applyPostMatchReputation(1n, '101');
  assert.deepEqual(friendlyRes, { playersUpdated: 0, staffUpdated: 0 });

  const eosRes = await svc.applyEndOfSeasonReputation(1n, 5n, 1, { playersAlreadyAged: true });
  // Only club 10 (+30 from U21 cup) and youth staff 202 (+40 = 100 * 0.4) should update;
  // Senior player 101, YOUTH_U21 player 102, and senior HEAD_COACH 201 must NOT be touched.
  assert.equal(eosRes.clubsUpdated, 1);
  assert.equal(eosRes.playersUpdated, 0);
  assert.equal(eosRes.staffUpdated, 1);
  assert.equal(executedSql.length, 2);
});
