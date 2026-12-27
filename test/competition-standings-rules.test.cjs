const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const {
  buildCompetitionHistorySummary,
  buildStandingsQualificationRules,
  selectDefaultRoundNo,
} = require('../dist/modules/competitions/competition-standings-rules');
const { CompetitionsService } = require('../dist/modules/competitions/competitions.service');

test('buildStandingsQualificationRules adapts Tier 1 continental slots strictly to country rank and confederation', () => {
  // UEFA Rank 2 (Top 1-4): 3 C1 (1-3), 2 C2 (4-5), 1 C3 (6), Relegation (15-16)
  const uefaTop = buildStandingsQualificationRules({
    competitionType: 'DOMESTIC_LEAGUE',
    formatType: 'LEAGUE',
    tier: 1,
    teamCount: 16,
    continentalSlots: { c1: 3, c2: 2, c3: 1, rank: 2, confedCode: 'UEFA' },
  });
  assert.deepEqual(
    uefaTop.map((r) => [r.actionType, r.minPosition, r.maxPosition]),
    [
      ['CHAMPION', 1, 1],
      ['QUALIFY_CONTINENTAL_C1', 1, 3],
      ['QUALIFY_CONTINENTAL_C2', 4, 5],
      ['QUALIFY_CONTINENTAL_C3', 6, 6],
      ['RELEGATION', 15, 16],
    ],
  );

  // UEFA Rank 20 (19-22): 0 C1, 1 C2 (1), 1 C3 (2), Relegation (15-16)
  const uefaMid = buildStandingsQualificationRules({
    competitionType: 'DOMESTIC_LEAGUE',
    formatType: 'LEAGUE',
    tier: 1,
    teamCount: 16,
    continentalSlots: { c1: 0, c2: 1, c3: 1, rank: 20, confedCode: 'UEFA' },
  });
  assert.deepEqual(
    uefaMid.map((r) => [r.actionType, r.minPosition, r.maxPosition]),
    [
      ['CHAMPION', 1, 1],
      ['QUALIFY_CONTINENTAL_C2', 1, 1],
      ['QUALIFY_CONTINENTAL_C3', 2, 2],
      ['RELEGATION', 15, 16],
    ],
  );

  // UEFA Rank 28 (23-32): 0 C1, 0 C2, 1 C3 (1), Relegation (15-16)
  const uefaLow = buildStandingsQualificationRules({
    competitionType: 'DOMESTIC_LEAGUE',
    formatType: 'LEAGUE',
    tier: 1,
    teamCount: 16,
    continentalSlots: { c1: 0, c2: 0, c3: 1, rank: 28, confedCode: 'UEFA' },
  });
  assert.deepEqual(
    uefaLow.map((r) => [r.actionType, r.minPosition, r.maxPosition]),
    [
      ['CHAMPION', 1, 1],
      ['QUALIFY_CONTINENTAL_C3', 1, 1],
      ['RELEGATION', 15, 16],
    ],
  );

  // AMERICAS Rank 3: 3 C1 (1-3), 2 C2 (4-5), 2 C3 (6-7), Relegation (15-16)
  const americasTop = buildStandingsQualificationRules({
    competitionType: 'DOMESTIC_LEAGUE',
    formatType: 'LEAGUE',
    tier: 1,
    teamCount: 16,
    continentalSlots: { c1: 3, c2: 2, c3: 2, rank: 3, confedCode: 'AMERICAS' },
  });
  assert.deepEqual(
    americasTop.map((r) => [r.actionType, r.minPosition, r.maxPosition]),
    [
      ['CHAMPION', 1, 1],
      ['QUALIFY_CONTINENTAL_C1', 1, 3],
      ['QUALIFY_CONTINENTAL_C2', 4, 5],
      ['QUALIFY_CONTINENTAL_C3', 6, 7],
      ['RELEGATION', 15, 16],
    ],
  );
});

test('buildStandingsQualificationRules generates Tier 2..4 promotion/relegation and Group Knockout zones', () => {
  const tier2 = buildStandingsQualificationRules({
    competitionType: 'DOMESTIC_LEAGUE',
    formatType: 'LEAGUE',
    tier: 2,
    teamCount: 16,
  });
  assert.deepEqual(
    tier2.map((r) => [r.actionType, r.minPosition, r.maxPosition, r.targetTier]),
    [
      ['PROMOTION', 1, 1, 1],
      ['RELEGATION', 15, 16, 3],
    ],
  );

  const tier4 = buildStandingsQualificationRules({
    competitionType: 'DOMESTIC_LEAGUE',
    formatType: 'LEAGUE',
    tier: 4,
    teamCount: 16,
  });
  assert.deepEqual(
    tier4.map((r) => [r.actionType, r.minPosition, r.maxPosition, r.targetTier]),
    [
      ['PROMOTION', 1, 1, 3],
      ['RELEGATION', 15, 16, 0],
    ],
  );

  const groupKo = buildStandingsQualificationRules({
    competitionType: 'CONTINENTAL_CLUB_C1',
    formatType: 'GROUP_KNOCKOUT',
    tier: 1,
    teamCount: 4,
  });
  assert.deepEqual(
    groupKo.map((r) => [r.actionType, r.minPosition, r.maxPosition]),
    [['QUALIFY_KNOCKOUT', 1, 2]],
  );
});

test('selectDefaultRoundNo picks exact current day first, then earliest unfinished round, then final round', () => {
  const rounds = [
    { roundNo: 1, seasonDay: 3, matchCount: 8, finishedCount: 8 },
    { roundNo: 2, seasonDay: 4, matchCount: 8, finishedCount: 4 },
    { roundNo: 3, seasonDay: 5, matchCount: 8, finishedCount: 0 },
  ];
  assert.equal(selectDefaultRoundNo(rounds, 4), 2);
  // Rest day (day 18) -> picks earliest unfinished round (round 2)
  assert.equal(selectDefaultRoundNo(rounds, 18), 2);
  // All finished -> picks last round
  const doneRounds = rounds.map((r) => ({ ...r, finishedCount: 8 }));
  assert.equal(selectDefaultRoundNo(doneRounds, 35), 3);
  assert.equal(selectDefaultRoundNo([], 1), null);
});

test('buildCompetitionHistorySummary sorts newest season first and tallies mostTitles correctly', () => {
  const { seasons, mostTitles } = buildCompetitionHistorySummary([
    {
      seasonId: '1',
      seasonNumber: 1,
      seasonName: 'Season 1',
      champion: { id: '10', name: 'Alpha FC', points: 72 },
      runnerUp: { id: '20', name: 'Beta FC', points: 68 },
    },
    {
      seasonId: '2',
      seasonNumber: 2,
      seasonName: 'Season 2',
      champion: { id: '20', name: 'Beta FC', points: 75 },
      runnerUp: { id: '10', name: 'Alpha FC', points: 70 },
    },
    {
      seasonId: '3',
      seasonNumber: 3,
      seasonName: 'Season 3',
      champion: { id: '10', name: 'Alpha FC', points: 78 },
      runnerUp: { id: '30', name: 'Gamma FC', points: 65 },
    },
  ]);

  assert.deepEqual(seasons.map((s) => s.seasonNumber), [3, 2, 1]);
  assert.equal(mostTitles.length, 2);
  assert.equal(mostTitles[0].club.id, '10');
  assert.equal(mostTitles[0].titles, 2);
  assert.equal(mostTitles[0].runnerUps, 1);
  assert.deepEqual(mostTitles[0].seasons, [3, 1]);
  assert.equal(mostTitles[1].club.id, '20');
  assert.equal(mostTitles[1].titles, 1);
  assert.equal(mostTitles[1].runnerUps, 1);
});

test('CompetitionsService.getCompetitionFixtures returns current round matches and supports explicit round selection', async () => {
  const mockMatches = [
    {
      id: 101n,
      round_id: 1n,
      season_day: 3,
      match_date: new Date('2026-12-29Z'),
      kickoff_time: new Date('1970-01-01T19:30:00Z'),
      status: 'FINISHED',
      group_id: null,
      home_score: 2,
      away_score: 1,
      home_penalty_score: null,
      away_penalty_score: null,
      result_type: 'REGULAR',
      stage_rounds: { id: 1n, round_no: 1, name: 'Round 1', round_season_day: 3 },
      competition_stages: { name: 'Regular Season', stage_type: 'LEAGUE', order_no: 1 },
      stage_groups: null,
      stadiums: { id: 1n, name: 'National Arena' },
      clubs_matches_home_club_idToclubs: { id: 10n, name: 'Home FC', short_name: 'HFC', logo_url: null },
      clubs_matches_away_club_idToclubs: { id: 20n, name: 'Away FC', short_name: 'AFC', logo_url: null },
    },
    {
      id: 102n,
      round_id: 2n,
      season_day: 4,
      match_date: new Date('2026-12-30Z'),
      kickoff_time: new Date('1970-01-01T20:00:00Z'),
      status: 'SCHEDULED',
      group_id: null,
      home_score: null,
      away_score: null,
      home_penalty_score: null,
      away_penalty_score: null,
      result_type: 'REGULAR',
      stage_rounds: { id: 2n, round_no: 2, name: 'Round 2', round_season_day: 4 },
      competition_stages: { name: 'Regular Season', stage_type: 'LEAGUE', order_no: 1 },
      stage_groups: null,
      stadiums: { id: 2n, name: 'City Park' },
      clubs_matches_home_club_idToclubs: { id: 20n, name: 'Away FC', short_name: 'AFC', logo_url: null },
      clubs_matches_away_club_idToclubs: { id: 10n, name: 'Home FC', short_name: 'HFC', logo_url: null },
    },
  ];

  const prisma = {
    competitions: { findUnique: async () => ({ id: 1n, scope: 'DOMESTIC', competition_type: 'DOMESTIC_LEAGUE', tier: 1 }) },
    competition_seasons: {
      findFirst: async () => ({
        id: 50n,
        season_id: 1n,
        seasons: { id: 1n, world_id: 1n, season_number: 1, name: 'Season 1' },
        competition_stages: [],
      }),
    },
    server_timeline: { findUnique: async () => ({ season_day: 4 }) },
    matches: {
      findMany: async ({ where }) => {
        if (where.round_id?.in) return mockMatches.filter((m) => where.round_id.in.includes(m.round_id));
        return mockMatches;
      },
    },
  };

  const service = new CompetitionsService(prisma, {}, {}, {});
  const defaultRes = await service.getCompetitionFixtures(1n, { countryId: '3' });
  assert.equal(defaultRes.currentRoundNo, 2);
  assert.equal(defaultRes.selectedRoundNo, 2);
  assert.equal(defaultRes.rounds.length, 2);
  assert.equal(defaultRes.matches.length, 1);
  assert.equal(defaultRes.matches[0].id, '102');

  const round1Res = await service.getCompetitionFixtures(1n, { countryId: '3', roundNo: 1 });
  assert.equal(round1Res.selectedRoundNo, 1);
  assert.equal(round1Res.matches.length, 1);
  assert.equal(round1Res.matches[0].homeScore, 2);
  assert.equal(round1Res.matches[0].awayScore, 1);
});

test('CompetitionsService.getCompetitionHistory combines club_trophies and completed competition_seasons', async () => {
  const prisma = {
    competitions: {
      findUnique: async () => ({ id: 1n, name: 'Tier 1 League', scope: 'DOMESTIC', competition_type: 'DOMESTIC_LEAGUE' }),
    },
    club_trophies: {
      findMany: async () => [
        {
          season_id: 2n,
          season_number: 2,
          title_type: 'CHAMPION',
          rank_position: 1,
          achieved_at: new Date('2027-03-01Z'),
          clubs: { id: 10n, name: 'Hanoi FC', short_name: 'HN', logo_url: null },
          seasons: { id: 2n, name: 'Season 2', season_number: 2 },
        },
        {
          season_id: 2n,
          season_number: 2,
          title_type: 'RUNNER_UP',
          rank_position: 2,
          achieved_at: new Date('2027-03-01Z'),
          clubs: { id: 20n, name: 'Saigon FC', short_name: 'SG', logo_url: null },
          seasons: { id: 2n, name: 'Season 2', season_number: 2 },
        },
      ],
    },
    competition_seasons: {
      findMany: async () => [
        {
          id: 100n,
          season_id: 1n,
          seasons: { id: 1n, name: 'Season 1', season_number: 1, end_date: new Date('2027-01-31Z') },
          competition_stages: [
            {
              stage_groups: [],
              stage_standings: [
                { points: 74, clubs: { id: 10n, name: 'Hanoi FC', short_name: 'HN', logo_url: null } },
                { points: 70, clubs: { id: 30n, name: 'Da Nang FC', short_name: 'DN', logo_url: null } },
                { points: 64, clubs: { id: 20n, name: 'Saigon FC', short_name: 'SG', logo_url: null } },
              ],
            },
          ],
        },
      ],
    },
  };

  const service = new CompetitionsService(prisma, {}, {}, {});
  const history = await service.getCompetitionHistory(1n, '50');
  assert.equal(history.seasons.length, 2);
  assert.equal(history.seasons[0].seasonNumber, 2);
  assert.equal(history.seasons[0].champion.name, 'Hanoi FC');
  assert.equal(history.seasons[1].seasonNumber, 1);
  assert.equal(history.seasons[1].champion.name, 'Hanoi FC');
  assert.equal(history.seasons[1].champion.points, 74);
  assert.equal(history.mostTitles.length, 1);
  assert.equal(history.mostTitles[0].titles, 2);
});
