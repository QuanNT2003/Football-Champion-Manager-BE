const { test } = require('node:test');
const assert = require('node:assert/strict');
const { IndividualAwardsService } = require('../dist/modules/awards/individual-awards.service');
const { buildCompetitionAwardKey } = require('../dist/modules/awards/awards-scoring.rules');

function createMockPrisma() {
  const state = {
    categories: [],
    awards: [],
    editions: [],
    playerAwards: [],
    nominees: [],
    seasons: [
      { id: 1n, world_id: 1n, season_number: 1, name: 'Season 1', status: 'COMPLETED', start_date: new Date('2026-01-01'), end_date: new Date('2026-02-05') },
      { id: 2n, world_id: 1n, season_number: 2, name: 'Season 2', status: 'ACTIVE', start_date: new Date('2026-02-06'), end_date: null },
    ],
    stats: [
      {
        player_id: 101n,
        season_id: 1n,
        club_id: 10n,
        competition_season_id: 500n,
        appearances: 28,
        goals: 26,
        assists: 8,
        clean_sheets: 0,
        motm: 9,
        average_rating: 8.1,
        players: {
          id: 101n,
          first_name: 'Nguyen',
          last_name: 'Quang Hai',
          photo_url: '/avatars/101.png',
          age: 20,
          potential: 90,
          player_positions: [{ is_preferred: true, positions: { code: 'ST' } }],
        },
        clubs: { id: 10n, name: 'Hanoi FC', logo_url: '/clubs/10.png' },
        competition_seasons: {
          id: 500n,
          name: 'Vietnam League 1',
          country_id: 1n,
          confederation_id: null,
          countries: { id: 1n, name: 'Vietnam' },
          confederations: null,
          competitions: { id: 1n, code: 'DOMESTIC_LEAGUE_T1', name: 'League 1', competition_type: 'DOMESTIC_LEAGUE', tier: 1, is_youth: false },
        },
      },
      {
        player_id: 102n,
        season_id: 1n,
        club_id: 11n,
        competition_season_id: 500n,
        appearances: 28,
        goals: 9,
        assists: 18,
        clean_sheets: 0,
        motm: 6,
        average_rating: 7.9,
        players: {
          id: 102n,
          first_name: 'Tran',
          last_name: 'Playmaker',
          photo_url: '/avatars/102.png',
          age: 25,
          potential: 84,
          player_positions: [{ is_preferred: true, positions: { code: 'CM' } }],
        },
        clubs: { id: 11n, name: 'Viettel FC', logo_url: '/clubs/11.png' },
        competition_seasons: {
          id: 500n,
          name: 'Vietnam League 1',
          country_id: 1n,
          confederation_id: null,
          countries: { id: 1n, name: 'Vietnam' },
          confederations: null,
          competitions: { id: 1n, code: 'DOMESTIC_LEAGUE_T1', name: 'League 1', competition_type: 'DOMESTIC_LEAGUE', tier: 1, is_youth: false },
        },
      },
      {
        player_id: 103n,
        season_id: 1n,
        club_id: 10n,
        competition_season_id: 500n,
        appearances: 28,
        goals: 0,
        assists: 0,
        clean_sheets: 17,
        motm: 4,
        average_rating: 7.5,
        players: {
          id: 103n,
          first_name: 'Dang',
          last_name: 'Van Lam',
          photo_url: '/avatars/103.png',
          age: 28,
          potential: 83,
          player_positions: [{ is_preferred: true, positions: { code: 'GK' } }],
        },
        clubs: { id: 10n, name: 'Hanoi FC', logo_url: '/clubs/10.png' },
        competition_seasons: {
          id: 500n,
          name: 'Vietnam League 1',
          country_id: 1n,
          confederation_id: null,
          countries: { id: 1n, name: 'Vietnam' },
          confederations: null,
          competitions: { id: 1n, code: 'DOMESTIC_LEAGUE_T1', name: 'League 1', competition_type: 'DOMESTIC_LEAGUE', tier: 1, is_youth: false },
        },
      },
    ],
  };

  let nextId = 1n;

  const prisma = {
    award_categories: {
      findUnique: async ({ where }) => state.categories.find((c) => c.code === where.code) || null,
      create: async ({ data }) => {
        const row = { id: nextId++, ...data };
        state.categories.push(row);
        return row;
      },
    },
    awards: {
      findUnique: async ({ where }) => state.awards.find((a) => a.code === where.code) || null,
      create: async ({ data }) => {
        const row = { id: nextId++, ...data };
        state.awards.push(row);
        return row;
      },
    },
    award_editions: {
      findFirst: async ({ where }) => {
        return (
          state.editions.find((e) => {
            if (where.award_id && e.award_id !== where.award_id) return false;
            if (where.season_id && e.season_id !== where.season_id) return false;
            if (where.country_id !== undefined && e.country_id !== where.country_id) return false;
            if (where.awards?.code) {
              const a = state.awards.find((x) => x.id === e.award_id);
              if (!a || a.code !== where.awards.code) return false;
            }
            return true;
          }) || null
        );
      },
      create: async ({ data }) => {
        const row = { id: nextId++, ...data };
        state.editions.push(row);
        return row;
      },
      findMany: async ({ where }) => {
        return state.editions
          .filter((e) => {
            const award = state.awards.find((a) => a.id === e.award_id);
            const season = state.seasons.find((s) => s.id === e.season_id);
            if (!award || !season) return false;
            if (where.seasons?.world_id && season.world_id !== where.seasons.world_id) return false;
            if (where.awards?.code?.in && !where.awards.code.in.includes(award.code)) return false;
            if (typeof where.awards?.code === 'string' && award.code !== where.awards.code) return false;
            if (where.season_id?.not && e.season_id === where.season_id.not) return false;
            return true;
          })
          .map((e) => {
            const award = state.awards.find((a) => a.id === e.award_id);
            const season = state.seasons.find((s) => s.id === e.season_id);
            const pas = state.playerAwards
              .filter((pa) => pa.award_edition_id === e.id)
              .sort((a, b) => a.rank - b.rank)
              .map((pa) => {
                const st = state.stats.find((s) => s.player_id === pa.player_id);
                return {
                  ...pa,
                  players: st ? st.players : { id: pa.player_id, first_name: 'P', last_name: `${pa.player_id}`, photo_url: null },
                  clubs: st ? st.clubs : null,
                };
              });
            return { ...e, awards: award, seasons: season, player_awards: pas };
          });
      },
    },
    player_awards: {
      createMany: async ({ data, skipDuplicates }) => {
        let count = 0;
        for (const row of data) {
          const dup = state.playerAwards.find(
            (x) => x.award_edition_id === row.award_edition_id && x.player_id === row.player_id,
          );
          if (dup && skipDuplicates) continue;
          state.playerAwards.push({ id: nextId++, ...row });
          count++;
        }
        return { count };
      },
    },
    award_nominees: {
      createMany: async ({ data, skipDuplicates }) => {
        let count = 0;
        for (const row of data) {
          const dup = state.nominees.find(
            (x) => x.award_edition_id === row.award_edition_id && x.player_id === row.player_id,
          );
          if (dup && skipDuplicates) continue;
          state.nominees.push({ id: nextId++, ...row });
          count++;
        }
        return { count };
      },
    },
    player_statistics: {
      findMany: async ({ where }) => state.stats.filter((s) => s.season_id === where.season_id),
    },
    country_rankings: {
      findMany: async () => [{ country_id: 1n, rank: 3 }],
    },
    club_trophies: {
      findMany: async () => [
        {
          club_id: 10n,
          competitions: { competition_type: 'DOMESTIC_LEAGUE', tier: 1, country_id: 1n },
          competition_seasons: { country_id: 1n },
        },
      ],
    },
    seasons: {
      findFirst: async ({ where }) => {
        if (where?.status) {
          return state.seasons.find((s) => s.world_id === where.world_id && s.status === where.status) || null;
        }
        return state.seasons[state.seasons.length - 1] || null;
      },
    },
    competition_seasons: {
      findFirst: async () => ({
        name: 'Vietnam League 1',
        competitions: { name: 'League 1', competition_type: 'DOMESTIC_LEAGUE', tier: 1 },
        countries: { name: 'Vietnam' },
        confederations: null,
      }),
    },
  };

  return { prisma, state };
}

test('processSeasonAwards is idempotent and writes Top 1 only for 3 competition awards', async () => {
  const { prisma, state } = createMockPrisma();
  const service = new IndividualAwardsService(prisma);

  const first = await service.processSeasonAwards(1n, state.seasons[0]);
  assert.equal(first.totalAwardsProcessed, 5);
  assert.equal(first.competitionAwardsProcessed, 3);
  const countAfterFirst = state.playerAwards.length;

  // Running twice produces zero duplicates
  await service.processSeasonAwards(1n, state.seasons[0]);
  assert.equal(state.playerAwards.length, countAfterFirst);

  // Verify competition awards only persisted rank = 1
  const gb = buildCompetitionAwardKey('Vietnam League 1', 'GOLDEN_BOOT');
  const gbAward = state.awards.find((a) => a.code === gb.code);
  assert.ok(gbAward);
  assert.equal(gbAward.name, 'Vietnam League 1 Golden Boot');
  const gbEdition = state.editions.find((e) => e.award_id === gbAward.id);
  const gbWinners = state.playerAwards.filter((pa) => pa.award_edition_id === gbEdition.id);
  assert.equal(gbWinners.length, 1);
  assert.equal(gbWinners[0].rank, 1);
  assert.equal(gbWinners[0].player_id, 101n);
});

test('getAwardOverview and getCompetitionAwardsHistory return structured Season x Top 1/2/3 and Top 1 tables', async () => {
  const { prisma, state } = createMockPrisma();
  const service = new IndividualAwardsService(prisma);
  await service.processSeasonAwards(1n, state.seasons[0]);

  // Query Ballon d'Or via legacy alias PLAYER_OF_THE_SEASON
  const overview = await service.getAwardOverview(1n, 'PLAYER_OF_THE_SEASON');
  assert.equal(overview.award.code, 'BALLON_DOR');
  assert.equal(overview.history.length, 1);
  assert.equal(overview.history[0].seasonNumber, 1);
  assert.equal(overview.history[0].top1.playerId, '101');
  assert.equal(overview.history[0].top1.photoUrl, '/avatars/101.png');

  // Query Competition Awards History (Top 1 across 3 columns)
  const compHistory = await service.getCompetitionAwardsHistory(1n, { competitionId: 1n, countryId: 1n });
  assert.equal(compHistory.competitionName, 'Vietnam League 1');
  assert.equal(compHistory.seasons.length, 1);
  assert.equal(compHistory.seasons[0].topScorer.playerId, '101');
  assert.equal(compHistory.seasons[0].topAssists.playerId, '102');
  assert.equal(compHistory.seasons[0].bestPlayer.playerId, '101');
});

test('resolveWorldId blocks cross-world IDOR for non-admin and allows override only for ADMIN', async () => {
  const { prisma } = createMockPrisma();
  prisma.clubs = {
    findFirst: async ({ where }) => (where.owner_user_id === 7n ? { world_id: 2n } : null),
  };
  prisma.game_worlds = { findFirst: async () => ({ id: 1n }) };

  const service = new IndividualAwardsService(prisma);
  const nonAdminWorld = await service.resolveWorldId({ id: '7', role: 'USER' }, 99n);
  assert.equal(nonAdminWorld, 2n);

  const adminWorld = await service.resolveWorldId({ id: '7', role: 'ADMIN' }, 99n);
  assert.equal(adminWorld, 99n);
});

test('playersAlreadyAged keeps age-21 Golden Boy eligible and replaceExisting avoids colliding ranks', async () => {
  const { prisma, state } = createMockPrisma();
  // Simulate post-aging age 22 (was 21 during the season)
  state.stats[0].players.age = 22;
  prisma.player_awards.deleteMany = async ({ where }) => {
    const ids = where.award_edition_id.in;
    state.playerAwards = state.playerAwards.filter((pa) => !ids.includes(pa.award_edition_id));
    return { count: 1 };
  };
  prisma.award_nominees.deleteMany = async ({ where }) => {
    const ids = where.award_edition_id.in;
    state.nominees = state.nominees.filter((n) => !ids.includes(n.award_edition_id));
    return { count: 1 };
  };

  const service = new IndividualAwardsService(prisma);
  const res = await service.processSeasonAwards(1n, state.seasons[0], {
    playersAlreadyAged: true,
    replaceExisting: true,
  });
  const gb = res.awardsGiven.find((a) => a.awardCode === 'GOLDEN_BOY');
  assert.ok(gb);
  assert.equal(gb.winner.playerId, '101');
});
