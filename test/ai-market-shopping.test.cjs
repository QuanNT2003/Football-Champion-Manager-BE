const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const {
  AI_MARKET_SHOPPING_CLUBS_PER_TICK,
  AI_MARKET_SHOPPING_CRON,
  buildCoachDrivenShoppingNeeds,
  computeAiSpendableTransferBudget,
  sampleHealthyAiClubs,
  selectAiShoppingCandidate,
} = require('../dist/modules/competitions/ai-market-shopping.rules');
const { AiMarketShoppingService } = require('../dist/modules/competitions/ai-market-shopping.service');
const { catalog } = require('../scripts/normalize-player-play-styles.cjs').sources();

function styleId(code) {
  const row = catalog.find((s) => s.code === code);
  assert.ok(row, `Missing play style ${code}`);
  return row.id;
}

test('cron runs every 30 minutes and checks 10 healthy AI clubs per tick', () => {
  assert.equal(AI_MARKET_SHOPPING_CRON, '0 */30 * * * *');
  assert.equal(AI_MARKET_SHOPPING_CLUBS_PER_TICK, 10);

  // Tier 3 minCashReserve = 1,500,000
  assert.equal(computeAiSpendableTransferBudget(1_500_000, 3), 0);
  assert.equal(computeAiSpendableTransferBudget(-200_000, 3), 0);
  assert.equal(computeAiSpendableTransferBudget(5_500_000, 3), 2_600_000); // 65% of 4M surplus

  const pool = Array.from({ length: 25 }, (_, i) => i + 1);
  const sampled = sampleHealthyAiClubs(pool, 10, () => 0.3);
  assert.equal(sampled.length, 10);
  assert.equal(new Set(sampled).size, 10);
});

test('buildCoachDrivenShoppingNeeds matches scouting screen formation positions & head coach play styles', () => {
  const slots = [
    { id: 1, positions: { code: 'GK' } },
    { id: 2, positions: { code: 'CB' } },
    { id: 3, positions: { code: 'CB' } },
    { id: 4, positions: { code: 'LB' } },
    { id: 5, positions: { code: 'RB' } },
    { id: 6, positions: { code: 'DM' } },
    { id: 7, positions: { code: 'CM' } },
    { id: 8, positions: { code: 'CM' } },
    { id: 9, positions: { code: 'LW' } },
    { id: 10, positions: { code: 'RW' } },
    { id: 11, positions: { code: 'ST' } },
  ];
  // Roster has 0 ST -> ST has highest deficit (2 needed)
  const roster = [
    { ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
    { ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
    ...Array.from({ length: 4 }, () => ({ ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'CB' } }] })),
    ...Array.from({ length: 2 }, () => ({ ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'LB' } }] })),
    ...Array.from({ length: 2 }, () => ({ ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'RB' } }] })),
    ...Array.from({ length: 2 }, () => ({ ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'DM' } }] })),
    ...Array.from({ length: 4 }, () => ({ ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'CM' } }] })),
    ...Array.from({ length: 2 }, () => ({ ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'LW' } }] })),
    ...Array.from({ length: 2 }, () => ({ ovr: 60, player_positions: [{ is_preferred: true, positions: { code: 'RW' } }] })),
  ];

  // TIKI_TAKA with 1 ST -> coach wants FALSE_NINE!
  const needs = buildCoachDrivenShoppingNeeds(slots, roster, 'TIKI_TAKA', catalog, 2);
  assert.equal(needs.length, 1);
  assert.equal(needs[0].position, 'ST');
  assert.deepEqual(needs[0].roleCodes, ['FALSE_NINE']);
  assert.deepEqual(needs[0].styleIds, [styleId('FALSE_NINE')]);
});

test('selectAiShoppingCandidate filters by coach play style & budget and prefers transfer-listed bargains', () => {
  const falseNineId = styleId('FALSE_NINE');
  const poacherId = styleId('POACHER');
  const need = {
    position: 'ST',
    deficit: 2,
    minOvr: 55,
    maxOvr: 70,
    roleCodes: ['FALSE_NINE'],
    styleIds: [falseNineId],
  };

  const candidates = [
    // Wrong play style (POACHER) -> must be ignored even with higher OVR!
    {
      id: 1n, clubId: 50n, clubCountryId: 3n, nationalityId: 3n, age: 23, ovr: 68, potential: 72,
      reputation: 2500, marketValue: 1_500_000, isTransferListed: true, askingPrice: 1_200_000,
      primaryStyleId: poacherId, secondaryStyleId: null, greed: 50,
    },
    // Right play style (FALSE_NINE) but too expensive -> skipped!
    {
      id: 2n, clubId: 51n, clubCountryId: 3n, nationalityId: 3n, age: 23, ovr: 67, potential: 72,
      reputation: 2500, marketValue: 5_000_000, isTransferListed: true, askingPrice: 4_500_000,
      primaryStyleId: falseNineId, secondaryStyleId: null, greed: 50,
    },
    // Right play style (FALSE_NINE) & affordable transfer-listed -> PICKED!
    {
      id: 3n, clubId: 52n, clubCountryId: 3n, nationalityId: 3n, age: 24, ovr: 63, potential: 68,
      reputation: 2000, marketValue: 2_000_000, isTransferListed: true, askingPrice: 1_700_000,
      primaryStyleId: falseNineId, secondaryStyleId: null, greed: 50,
    },
  ];

  const picked = selectAiShoppingCandidate(candidates, need, 3n, 2_500_000, new Set(), () => 0.5);
  assert.ok(picked);
  assert.equal(picked.candidate.id, 3n);
  assert.equal(picked.offerAmount, 1_700_000);
});

test('AiMarketShoppingService samples up to 10 healthy AI clubs, prefers transfer-listed market then scouts unlisted players', async () => {
  const falseNineId = styleId('FALSE_NINE');
  const createdOffers = [];

  // 12 healthy AI clubs + 2 distressed AI clubs -> should find 12 healthy, sample exactly 10!
  const clubs = [
    ...Array.from({ length: 12 }, (_, i) => ({
      id: BigInt(10 + i),
      country_id: 3n,
      reputation: 2000,
      competitions: { tier: 3 }, // minReserve 1.5M
      financial_accounts: [{ balance_cash: 6_500_000 }], // surplus 5M -> spendable 3.25M!
    })),
    { id: 90n, country_id: 3n, reputation: 2000, competitions: { tier: 3 }, financial_accounts: [{ balance_cash: 1_000_000 }] },
    { id: 91n, country_id: 3n, reputation: 2000, competitions: { tier: 3 }, financial_accounts: [{ balance_cash: -500_000 }] },
  ];

  const slots = [
    { id: 1n, positions: { code: 'GK' } },
    { id: 2n, positions: { code: 'ST' } },
  ];

  const marketListedPlayer = {
    id: 501n, current_club_id: 200n, nationality_id: 3n, age: 24, ovr: 61, potential: 66,
    reputation: 1800, market_value: 2_000_000,
    clubs_players_current_club_idToclubs: { country_id: 3n },
    player_status: { is_transfer_listed: true, asking_price: 1_700_000 },
    player_tactics: { primary_style_id: falseNineId, secondary_style_id: null },
    player_mentality: { greed: 50 },
  };
  const scoutedPlayer = {
    id: 502n, current_club_id: 201n, nationality_id: 5n, age: 22, ovr: 60, potential: 67,
    reputation: 1600, market_value: 1_800_000,
    clubs_players_current_club_idToclubs: { country_id: 5n },
    player_status: { is_transfer_listed: false, asking_price: null },
    player_tactics: { primary_style_id: falseNineId, secondary_style_id: null },
    player_mentality: { greed: 50 },
  };

  const prisma = {
    seasons: { findFirst: async () => ({ id: 4n, world_id: 1n, season_number: 4, current_day: 1, is_transfer_window_open: true }) },
    server_timeline: { findUnique: async () => ({ world_id: 1n, season_day: 1, is_paused: false, is_transfer_window_open: true }) },
    clubs: { findMany: async () => clubs },
    play_styles: { findMany: async () => catalog },
    staff_contracts: {
      findFirst: async () => ({
        staff: { tactical_style: 'TIKI_TAKA', preferred_formation_id: 1n, secondary_formation_id: null },
      }),
    },
    club_tactics: { findFirst: async () => ({ formation_id: 1n }) },
    formation_positions: { findMany: async () => slots },
    players: {
      findMany: async ({ where }) => {
        if (where.squad_type === 'FIRST_TEAM') {
          // 2 GKs, 0 ST -> every sampled club needs ST (FALSE_NINE)
          return [
            { id: 1n, ovr: 58, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
            { id: 2n, ovr: 58, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
          ];
        }
        if (where.player_status?.is_transfer_listed) {
          return [marketListedPlayer];
        }
        return [scoutedPlayer];
      },
    },
    transfer_offers: {
      findMany: async () => [],
      createMany: async ({ data }) => {
        createdOffers.push(...data);
        return { count: data.length };
      },
    },
  };

  const service = new AiMarketShoppingService(prisma);
  const res = await service.runShoppingTickForWorld(1n, { random: () => 0.5 });

  assert.equal(res.skipped, false);
  assert.equal(res.healthyClubsFound, 12);
  assert.equal(res.clubsSampled, 10);
  // Club #1 grabs market-listed 501n (DOMESTIC), Club #2 falls back to scouted unlisted 502n (INTERNATIONAL)
  assert.equal(res.offersCreatedCount, 2);
  assert.equal(res.marketListedOffersCount, 1);
  assert.equal(res.scoutedOffersCount, 1);
  assert.equal(createdOffers[0].player_id, 501n);
  assert.equal(createdOffers[0].to_club_id, 200n);
  assert.equal(createdOffers[0].offer_amount, 1_700_000);
  assert.equal(createdOffers[0].transfer_type, 'DOMESTIC');
  assert.equal(createdOffers[1].player_id, 502n);
  assert.equal(createdOffers[1].to_club_id, 201n);
  assert.equal(createdOffers[1].transfer_type, 'INTERNATIONAL');
  assert.ok(createdOffers[1].offer_amount > 0 && createdOffers[1].offer_amount <= 3_250_000);
});

test('AiMarketShoppingService skips when transfer window is closed', async () => {
  const service = new AiMarketShoppingService({
    seasons: { findFirst: async () => ({ id: 4n, world_id: 1n, season_number: 4, current_day: 5, is_transfer_window_open: false }) },
    server_timeline: { findUnique: async () => ({ world_id: 1n, season_day: 5, is_paused: false, is_transfer_window_open: false }) },
  });
  const res = await service.runShoppingTickForWorld(1n);
  assert.equal(res.skipped, true);
  assert.equal(res.offersCreatedCount, 0);
});

test('P0-1 & P1-1 & P1-4: AiMarketShoppingService excludes loaned players, subtracts committed pending cash, and filters listedRows by affordability', async () => {
  const falseNineId = styleId('FALSE_NINE');
  const capturedWhere = [];
  const createdOffers = [];

  const prisma = {
    seasons: { findFirst: async () => ({ id: 4n, world_id: 1n, season_number: 4, current_day: 1, is_transfer_window_open: true }) },
    server_timeline: { findUnique: async () => ({ world_id: 1n, season_day: 1, is_paused: false, is_transfer_window_open: true }) },
    clubs: {
      findMany: async () => [{
        id: 10n, country_id: 3n, reputation: 2000,
        competitions: { tier: 3 }, // minReserve 1.5M
        financial_accounts: [{ balance_cash: 4_500_000 }], // surplus 3M -> spendable 1.95M
      }],
    },
    play_styles: { findMany: async () => catalog },
    staff_contracts: {
      findFirst: async () => ({
        staff: { tactical_style: 'TIKI_TAKA', preferred_formation_id: 1n, secondary_formation_id: null },
      }),
    },
    club_tactics: { findFirst: async () => ({ formation_id: 1n }) },
    formation_positions: { findMany: async () => [{ id: 1n, positions: { code: 'GK' } }, { id: 2n, positions: { code: 'ST' } }] },
    players: {
      findMany: async ({ where }) => {
        if (where.squad_type === 'FIRST_TEAM') {
          return [{ id: 1n, ovr: 58, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] }];
        }
        capturedWhere.push(where);
        return [];
      },
    },
    transfer_offers: {
      // Club already committed 1,800,000 in a PENDING paid offer -> remaining effectiveBudget = 150,000 (< 250,000 min) -> must skip!
      findMany: async () => [{
        player_id: 999n, to_club_id: 50n, offer_amount: 1_800_000, status: 'PENDING', season_number: 4,
        players: { player_positions: [{ is_preferred: true, positions: { code: 'CB' } }] },
      }],
      createMany: async ({ data }) => { createdOffers.push(...data); return { count: data.length }; },
    },
  };

  // 1. Committed cash leaves only 150k (< 250k) -> skips club completely!
  const resOvercommitted = await new AiMarketShoppingService(prisma).runShoppingTickForWorld(1n, { random: () => 0.5 });
  assert.equal(resOvercommitted.offersCreatedCount, 0);
  assert.equal(capturedWhere.length, 0);

  // 2. With 500k committed (effectiveBudget = 1,450,000) -> queries exclude active loans AND filter listedRows by <= 1,450,000!
  prisma.transfer_offers.findMany = async () => [{
    player_id: 999n, to_club_id: 50n, offer_amount: 500_000, status: 'PENDING', season_number: 4,
    players: { player_positions: [{ is_preferred: true, positions: { code: 'CB' } }] },
  }];
  await new AiMarketShoppingService(prisma).runShoppingTickForWorld(1n, { random: () => 0.5 });
  assert.ok(capturedWhere.length >= 1);
  const listedWhere = capturedWhere[0];
  assert.ok(
    listedWhere.player_contracts.none.OR.some((cond) => cond.status === 'ACTIVE' && cond.is_loan_contract === true),
    'Must exclude players currently on loan',
  );
  assert.equal(listedWhere.OR[0].player_status.asking_price.lte, 1_450_000);
});

test('P0-1: TransfersService.respondOffer blocks selling a player with an active loan contract', async () => {
  const { TransfersService } = require('../dist/modules/transfers/transfers.service');
  const tx = {
    $queryRaw: async () => [],
    server_timeline: {
      findUnique: async () => ({
        world_id: 1n, season_id: 4n, season_number: 4, season_day: 1, total_season_days: 36,
        is_transfer_window_open: true,
        seasons: { id: 4n, status: 'ACTIVE', world_id: 1n, is_transfer_window_open: true },
      }),
    },
    transfer_offers: { updateMany: async () => ({ count: 1 }) },
    players: { findUnique: async () => ({ id: 10n, current_club_id: 20n, age: 23, first_name: 'Loan', last_name: 'Player' }) },
    player_contracts: {
      findFirst: async ({ where }) =>
        where.is_loan_contract === true ? { id: 77n } : null,
    },
  };
  const prisma = {
    transfer_offers: {
      findUnique: async () => ({
        id: 1n, player_id: 10n, from_club_id: 30n, to_club_id: 20n,
        status: 'PENDING', is_loan: false, offer_amount: 1_000_000,
        players: { id: 10n, world_id: 1n, first_name: 'Loan', last_name: 'Player', age: 23 },
        clubs_transfer_offers_from_club_idToclubs: { id: 30n, name: 'Buyer', owner_user_id: null },
        clubs_transfer_offers_to_club_idToclubs: { id: 20n, name: 'Borrower', owner_user_id: null },
      }),
    },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    clubs: {
      findUnique: async ({ where }) => ({ id: where.id, world_id: 1n, name: 'Club', owner_user_id: null }),
    },
    server_timeline: { findUnique: async () => ({ world_id: 1n, season_id: 4n, season_day: 1, is_transfer_window_open: true }) },
    $transaction: async (work) => work(tx),
  };

  await assert.rejects(
    new TransfersService(prisma).respondOffer(1n, 20n, 'ACCEPTED'),
    /cho mượn/,
  );
});
