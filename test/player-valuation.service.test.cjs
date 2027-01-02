const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  PlayerValuationService,
  PLAYER_VALUATION_WEEKLY_CRON,
  PLAYER_VALUATION_TIME_ZONE,
} = require('../dist/modules/players/player-valuation.service');

function createMockPrisma() {
  const state = {
    players: [
      {
        id: 1n,
        world_id: 1n,
        ovr: 82,
        potential: 86,
        age: 23,
        market_value: 5_000_000,
        current_club_id: 10n,
        is_retired: false,
        player_status: { form: 80, is_injured: false },
        player_positions: [{ is_preferred: true, positions: { code: 'ST' } }],
        clubs_players_current_club_idToclubs: {
          id: 10n,
          country_id: 1n,
          competitions: { tier: 1, competition_type: 'DOMESTIC_LEAGUE' },
        },
      },
      {
        id: 2n,
        world_id: 1n,
        ovr: 85,
        potential: 85,
        age: 38,
        market_value: 1_000_000,
        current_club_id: 10n,
        is_retired: true,
        player_status: { form: 50, is_injured: false },
        player_positions: [{ is_preferred: true, positions: { code: 'CB' } }],
        clubs_players_current_club_idToclubs: {
          id: 10n,
          country_id: 1n,
          competitions: { tier: 1, competition_type: 'DOMESTIC_LEAGUE' },
        },
      },
    ],
    bulkUpdates: 0,
  };

  const prisma = {
    seasons: {
      findMany: async () => [{ id: 1n, status: 'ACTIVE' }],
    },
    country_rankings: {
      findMany: async () => [{ country_id: 1n, rank: 2 }],
    },
    clubs: {
      findMany: async () => [
        { id: 10n, country_id: 1n, competitions: { tier: 1, competition_type: 'DOMESTIC_LEAGUE' } },
      ],
    },
    players: {
      findUnique: async ({ where }) => state.players.find((p) => p.id === where.id) || null,
      findMany: async ({ where }) =>
        state.players.filter((p) => {
          if (where.world_id && p.world_id !== where.world_id) return false;
          if (where.is_retired !== undefined && p.is_retired !== where.is_retired) return false;
          if (where.id?.gt && p.id <= where.id.gt) return false;
          return true;
        }),
      update: async ({ where, data }) => {
        const p = state.players.find((x) => x.id === where.id);
        if (p) p.market_value = data.market_value;
        return p;
      },
    },
    player_statistics: {
      findMany: async () => [
        {
          player_id: 1n,
          appearances: 20,
          goals: 16,
          assists: 5,
          clean_sheets: 0,
          motm: 4,
          average_rating: 7.7,
          competition_seasons: { competitions: { competition_type: 'DOMESTIC_LEAGUE' } },
        },
      ],
    },
    injuries: {
      findMany: async () => [],
    },
    player_awards: {
      count: async () => 1,
      groupBy: async () => [{ player_id: 1n, _count: { id: 1 } }],
    },
    $executeRaw: async () => {
      state.bulkUpdates++;
      return 1;
    },
  };

  return { prisma, state };
}

test('Weekly cron is configured for Sunday 03:30 UTC', () => {
  assert.equal(PLAYER_VALUATION_WEEKLY_CRON, '0 30 3 * * 0');
  assert.equal(PLAYER_VALUATION_TIME_ZONE, 'UTC');
});

test('revalueWorldPlayers scans only non-retired players and respects dryRun', async () => {
  const { prisma, state } = createMockPrisma();
  const service = new PlayerValuationService(prisma);

  const dry = await service.revalueWorldPlayers(1n, { mode: 'PERIODIC', dryRun: true, throttleMs: 0 });
  assert.equal(dry.scanned, 1); // Retired player #2 excluded
  assert.equal(dry.updated, 1);
  assert.equal(state.bulkUpdates, 0);

  const real = await service.revalueWorldPlayers(1n, { mode: 'PERIODIC', dryRun: false, throttleMs: 0 });
  assert.equal(real.scanned, 1);
  assert.equal(real.updated, 1);
  assert.equal(state.bulkUpdates, 1);
});

test('revaluePlayer skips retired players and returns full breakdown for active players', async () => {
  const { prisma } = createMockPrisma();
  const service = new PlayerValuationService(prisma);

  const retired = await service.revaluePlayer(2n);
  assert.equal(retired.updated, false);
  assert.equal(retired.reason, 'RETIRED_SKIPPED');

  const active = await service.revaluePlayer(1n, { mode: 'EVENT' });
  assert.equal(active.updated, true);
  assert.ok(active.breakdown.finalValue > 5_000_000);
});
