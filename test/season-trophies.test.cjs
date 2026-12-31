const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const {
  isClubTrophyParticipant,
  isLeagueStandingsTrophyCompetition,
  isStrictFinalRoundOrStage,
  SeasonTrophiesService,
} = require('../dist/modules/competitions/season-trophies.service');

test('isClubTrophyParticipant allows CLUB and YOUTH_CLUB and excludes NATIONAL_TEAM', () => {
  assert.equal(isClubTrophyParticipant('CLUB'), true);
  assert.equal(isClubTrophyParticipant('YOUTH_CLUB'), true);
  assert.equal(isClubTrophyParticipant(null), true);
  assert.equal(isClubTrophyParticipant('NATIONAL_TEAM'), false);
});

test('isLeagueStandingsTrophyCompetition only matches real leagues, never tier=0 cups', () => {
  assert.equal(isLeagueStandingsTrophyCompetition({ competition_type: 'DOMESTIC_LEAGUE', format_type: 'LEAGUE', tier: 1 }), true);
  assert.equal(isLeagueStandingsTrophyCompetition({ competition_type: 'DOMESTIC_LEAGUE', format_type: 'LEAGUE', tier: 4 }), true);
  // Cups with tier=0 must NEVER be treated as league standings competitions
  assert.equal(isLeagueStandingsTrophyCompetition({ competition_type: 'DOMESTIC_CUP', format_type: 'CUP', tier: 0 }), false);
  assert.equal(isLeagueStandingsTrophyCompetition({ competition_type: 'DOMESTIC_SUPER_CUP', format_type: 'CUP', tier: 0 }), false);
  assert.equal(isLeagueStandingsTrophyCompetition({ competition_type: 'CONTINENTAL_CLUB_C1', format_type: 'HYBRID', tier: 0 }), false);
  assert.equal(isLeagueStandingsTrophyCompetition({ competition_type: 'DOMESTIC_YOUTH_CUP', format_type: 'HYBRID', tier: 0 }), false);
});

test('isStrictFinalRoundOrStage rejects Semi-Final, Quarter-Final, and Group Stage', () => {
  assert.equal(isStrictFinalRoundOrStage('Final', 'Knockout Stage'), true);
  assert.equal(isStrictFinalRoundOrStage('Chung Kết', 'Vòng Knockout'), true);
  assert.equal(isStrictFinalRoundOrStage('Semi-Final', 'Final Stage'), false);
  assert.equal(isStrictFinalRoundOrStage('Bán Kết - Lượt về', 'Vòng Knockout'), false);
  assert.equal(isStrictFinalRoundOrStage('Quarter-Final', 'Knockout'), false);
});

test('checkAndAwardCompletedCompetitions routes Continental C1 (tier=0) and Youth U21 Cup to Final match, NOT group standings', async () => {
  const createdTrophies = [];
  const markedAwardedIds = [];

  const mockPrisma = {
    competition_seasons: {
      findMany: async () => [
        {
          id: 101n,
          season_id: 1n,
          name: 'UEFA Champions League',
          is_trophies_awarded: false,
          competitions: {
            id: 8n,
            name: 'Champions League',
            competition_type: 'CONTINENTAL_CLUB_C1',
            format_type: 'HYBRID',
            participant_type: 'CLUB',
            tier: 0,
            trophy_url: null,
          },
          seasons: { id: 1n, season_number: 1 },
          competition_stages: [
            {
              name: 'Group Stage',
              stage_groups: [
                {
                  id: 1n,
                  name: 'Group A',
                  stage_standings: [{ club_id: 999n }, { club_id: 998n }, { club_id: 997n }],
                },
              ],
              stage_standings: [],
            },
          ],
        },
        {
          id: 102n,
          season_id: 1n,
          name: 'Vietnam U21 Youth Cup',
          is_trophies_awarded: false,
          competitions: {
            id: 13n,
            name: 'U21 Youth Cup',
            competition_type: 'DOMESTIC_YOUTH_CUP',
            format_type: 'HYBRID',
            participant_type: 'YOUTH_CLUB',
            tier: 0,
            trophy_url: null,
          },
          seasons: { id: 1n, season_number: 1 },
          competition_stages: [],
        },
      ],
    },
    matches: {
      findMany: async ({ where }) => {
        if (where.competition_season_id === 101n) {
          // C1 Final not played yet -> only Semi-Final finished
          return [
            {
              id: 500n,
              home_club_id: 10n,
              away_club_id: 20n,
              home_score: 2,
              away_score: 1,
              status: 'FINISHED',
              stage_rounds: { name: 'Semi-Final' },
              competition_stages: { name: 'Knockout' },
            },
          ];
        }
        if (where.competition_season_id === 102n) {
          // Youth Cup Final finished!
          return [
            {
              id: 600n,
              home_club_id: 30n,
              away_club_id: 40n,
              home_score: 3,
              away_score: 1,
              status: 'FINISHED',
              stage_rounds: { name: 'Chung Kết' },
              competition_stages: { name: 'Knockout' },
            },
          ];
        }
        return [];
      },
      findUnique: async ({ where }) => {
        if (where.id === 600n) {
          return {
            id: 600n,
            home_club_id: 30n,
            away_club_id: 40n,
            home_score: 3,
            away_score: 1,
            status: 'FINISHED',
            match_date: new Date('2026-12-31'),
            stage_rounds: { name: 'Chung Kết' },
            competition_stages: { name: 'Knockout' },
            clubs_matches_home_club_idToclubs: { name: 'Club 30' },
            clubs_matches_away_club_idToclubs: { name: 'Club 40' },
            competition_seasons: {
              id: 102n,
              name: 'Vietnam U21 Youth Cup',
              is_trophies_awarded: false,
              competitions: {
                id: 13n,
                name: 'U21 Youth Cup',
                competition_type: 'DOMESTIC_YOUTH_CUP',
                participant_type: 'YOUTH_CLUB',
                tier: 0,
                trophy_url: null,
              },
              seasons: { id: 1n, season_number: 1 },
            },
          };
        }
        return null;
      },
    },
    club_trophies: {
      findFirst: async () => null,
      create: async ({ data }) => {
        createdTrophies.push(data);
        return data;
      },
    },
    $executeRaw: async (_strings, csId) => {
      markedAwardedIds.push(csId);
      return 1;
    },
  };

  const service = new SeasonTrophiesService(mockPrisma);
  const res = await service.checkAndAwardCompletedCompetitions(1n);

  assert.equal(res.awardedCount, 1);
  // C1 group stage standings (club 999n) MUST NOT be awarded!
  assert.equal(createdTrophies.some((t) => t.club_id === 999n), false);
  // Youth U21 Cup Final winner (30n) and runner-up (40n) MUST be awarded!
  assert.equal(createdTrophies.length, 2);
  assert.equal(createdTrophies[0].club_id, 30n);
  assert.equal(createdTrophies[0].title_type, 'CHAMPION');
  assert.equal(createdTrophies[1].club_id, 40n);
  assert.equal(createdTrophies[1].title_type, 'RUNNER_UP');
  assert.deepEqual(markedAwardedIds, [102n]);
});
