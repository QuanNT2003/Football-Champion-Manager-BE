const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { Prisma } = require('@prisma/client');
const {
  AI_FIRST_TEAM_MIN_BY_CATEGORY,
  AI_PLAYER_MAX_BIDS_PER_FREE_AGENT,
  buildAiPlayerOfferTerms,
  planAiClubPositionShortages,
  planPostWindowYouthPromotions,
  selectFreeAgentPlayerForOffer,
} = require('../dist/modules/competitions/ai-player-recruitment.rules');
const { AiPlayerRecruitmentService } = require('../dist/modules/competitions/ai-player-recruitment.service');
const { AiClubMaintenanceService } = require('../dist/modules/competitions/ai-club-maintenance.service');
const { GameWorldService } = require('../dist/modules/game-world/game-world.service');
const { FreeAgentTransfersService } = require('../dist/modules/transfers/free-agent-transfers.service');
const { TransfersService } = require('../dist/modules/transfers/transfers.service');
const { catalog } = require('../scripts/normalize-player-play-styles.cjs').sources();

const D = (v) => new Prisma.Decimal(v);

function deterministicRandom(seedInit = 42) {
  let seed = seedInit >>> 0;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

function makeRoster(counts) {
  const list = [];
  let id = 1n;
  for (const [cat, count] of Object.entries(counts)) {
    for (let i = 0; i < count; i++) {
      list.push({ id: id++, squadType: 'FIRST_TEAM', positionCategory: cat });
    }
  }
  return list;
}

test('planAiClubPositionShortages detects positional gaps even when total >= 20 and respects pending offers & 28 cap', () => {
  // 21 players total (2 GK, 9 DEF, 8 MID, 2 ATT) -> ATT is below min 4 -> needs 2 ATT!
  const roster = makeRoster({ GK: 2, DEF: 9, MID: 8, ATT: 2 });
  const plan = planAiClubPositionShortages(roster, []);
  assert.equal(plan.currentFirstTeamCount, 21);
  assert.equal(plan.needs.length, 2);
  assert.deepEqual(plan.needs.map((n) => n.category), ['ATT', 'ATT']);
  assert.equal(plan.needs[0].isCriticalFloor, false);

  // With 1 ATT offer already PENDING -> only needs 1 more ATT
  const planWithPending = planAiClubPositionShortages(roster, ['ATT']);
  assert.equal(planWithPending.needs.length, 1);
  assert.equal(planWithPending.needs[0].category, 'ATT');

  // With 28 players (2 GK, 12 DEF, 12 MID, 2 ATT) -> hard cap 28 prevents exceeding limit
  const fullRoster = makeRoster({ GK: 2, DEF: 12, MID: 12, ATT: 2 });
  const fullPlan = planAiClubPositionShortages(fullRoster, []);
  assert.equal(fullPlan.needs.length, 0);

  // Thin squad (1 GK, 5 DEF, 5 MID, 4 ATT = 15) -> fills GK(1), DEF(1), MID(1) to 18, then tops up to 23
  const thinRoster = makeRoster({ GK: 1, DEF: 5, MID: 5, ATT: 4 });
  const thinPlan = planAiClubPositionShortages(thinRoster, []);
  assert.equal(thinPlan.needs.length, 8); // 15 -> 23
  assert.equal(thinPlan.needs[0].category, 'GK');
  assert.equal(thinPlan.needs[0].isCriticalFloor, true);
  assert.ok(thinPlan.needs.filter((n) => n.isCriticalFloor).length >= 5); // 15 -> 20 are critical floor
});

test('selectFreeAgentPlayerForOffer allows up to 3 competing AI bids per player then spreads across the pool', () => {
  const pool = [
    { id: 101n, age: 24, ovr: 60, potential: 64, reputation: 2000, nationalityId: 3n, positionCategory: 'ATT', greed: 50 },
    { id: 102n, age: 25, ovr: 58, potential: 60, reputation: 1600, nationalityId: 3n, positionCategory: 'ATT', greed: 50 },
    { id: 103n, age: 24, ovr: 62, potential: 65, reputation: 2200, nationalityId: 3n, positionCategory: 'GK', greed: 50 },
  ];
  const bidCountByPlayerId = new Map();

  // First 3 clubs can bid on 101n (or 102n once congestion penalty tips the score)
  const picks = [];
  for (let i = 0; i < 4; i++) {
    const picked = selectFreeAgentPlayerForOffer({
      pool,
      clubTier: 3,
      clubCountryId: 3n,
      category: 'ATT',
      bidCountByPlayerId,
    });
    assert.ok(picked);
    assert.equal(picked.positionCategory, 'ATT');
    picks.push(picked.id);
    bidCountByPlayerId.set(picked.id, (bidCountByPlayerId.get(picked.id) || 0) + 1);
  }
  // Both 101n and 102n receive bids, and no player exceeds AI_PLAYER_MAX_BIDS_PER_FREE_AGENT
  assert.ok((bidCountByPlayerId.get(101n) || 0) <= AI_PLAYER_MAX_BIDS_PER_FREE_AGENT);
  assert.ok((bidCountByPlayerId.get(102n) || 0) <= AI_PLAYER_MAX_BIDS_PER_FREE_AGENT);
  assert.ok(picks.includes(101n) && picks.includes(102n));
});

test('buildAiPlayerOfferTerms generates competitive valid wages and staggered contract years', () => {
  const candidate = {
    id: 101n, age: 24, ovr: 56, potential: 62, reputation: 1500,
    nationalityId: 3n, positionCategory: 'MID', greed: 55,
  };
  const low = buildAiPlayerOfferTerms(candidate, 3, () => 0.0);
  const high = buildAiPlayerOfferTerms(candidate, 3, () => 0.99);
  assert.ok(low.proposedWage > 0);
  assert.ok(high.proposedWage > low.proposedWage);
  assert.ok(low.contractYears >= 2 && low.contractYears <= 4);
});

test('AiPlayerRecruitmentService skips when transfer window is closed or world is paused', async () => {
  const makeService = (timeline) => new AiPlayerRecruitmentService({
    seasons: { findFirst: async () => ({ id: 10n, world_id: 1n, season_number: 2, current_day: 5, total_days: 36, is_transfer_window_open: false }) },
    server_timeline: { findUnique: async () => timeline },
  });

  const closedRes = await makeService({ world_id: 1n, season_day: 5, is_paused: false, is_transfer_window_open: false })
    .runDailyRecruitmentForWorld(1n);
  assert.equal(closedRes.skipped, true);
  assert.equal(closedRes.offersCreatedCount, 0);

  const pausedRes = await makeService({ world_id: 1n, season_day: 1, is_paused: true, is_transfer_window_open: true })
    .runDailyRecruitmentForWorld(1n);
  assert.equal(pausedRes.skipped, true);
});

test('AI clubs send competing free-agent transfer_offers (including against human bids) and settle cleanly via FreeAgentTransfersService', async () => {
  const rng = deterministicRandom(777);
  const createdOffers = [];
  const createdPlayers = [];

  // Two AI clubs (10n, 20n) both short on ATT (only 3 ATT, 21 players total) + Club 20n also has only 1 GK (critical floor!)
  // Free agent pool: 1 ATT (301n) who ALREADY has a PENDING bid from human club 99n, and NO free-agent GK!
  const state = {
    clubs: [
      { id: 10n, world_id: 1n, country_id: 3n, reputation: 2500, owner_user_id: null, competitions: { tier: 3 } },
      { id: 20n, world_id: 1n, country_id: 3n, reputation: 2000, owner_user_id: null, competitions: { tier: 3 } },
    ],
    players: [
      // Club 10n: 2 GK, 8 DEF, 8 MID, 3 ATT (21 total -> needs 1 ATT)
      ...Array.from({ length: 2 }, (_, i) => ({ id: BigInt(100 + i), current_club_id: 10n, squad_type: 'FIRST_TEAM', squad_number: i + 1, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] })),
      ...Array.from({ length: 8 }, (_, i) => ({ id: BigInt(110 + i), current_club_id: 10n, squad_type: 'FIRST_TEAM', squad_number: i + 3, player_positions: [{ is_preferred: true, positions: { code: 'CB' } }] })),
      ...Array.from({ length: 8 }, (_, i) => ({ id: BigInt(120 + i), current_club_id: 10n, squad_type: 'FIRST_TEAM', squad_number: i + 11, player_positions: [{ is_preferred: true, positions: { code: 'CM' } }] })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: BigInt(130 + i), current_club_id: 10n, squad_type: 'FIRST_TEAM', squad_number: i + 19, player_positions: [{ is_preferred: true, positions: { code: 'ST' } }] })),
      // Club 20n: 1 GK, 8 DEF, 8 MID, 3 ATT (20 total -> needs 1 GK [critical] + 1 ATT)
      { id: 200n, current_club_id: 20n, squad_type: 'FIRST_TEAM', squad_number: 1, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
      ...Array.from({ length: 8 }, (_, i) => ({ id: BigInt(210 + i), current_club_id: 20n, squad_type: 'FIRST_TEAM', squad_number: i + 2, player_positions: [{ is_preferred: true, positions: { code: 'CB' } }] })),
      ...Array.from({ length: 8 }, (_, i) => ({ id: BigInt(220 + i), current_club_id: 20n, squad_type: 'FIRST_TEAM', squad_number: i + 10, player_positions: [{ is_preferred: true, positions: { code: 'CM' } }] })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: BigInt(230 + i), current_club_id: 20n, squad_type: 'FIRST_TEAM', squad_number: i + 18, player_positions: [{ is_preferred: true, positions: { code: 'ST' } }] })),
      // Free Agent ATT 301n (fits Tier 3, even though human club 99n is bidding on him!)
      {
        id: 301n, world_id: 1n, current_club_id: null, nationality_id: 3n,
        age: 24, ovr: 55, potential: 61, reputation: 1500,
        player_mentality: { greed: 50 },
        player_positions: [{ is_preferred: true, positions: { code: 'ST' } }],
      },
    ],
  };

  let capturedFreeAgentWhere = null;
  const prisma = {
    seasons: { findFirst: async () => ({ id: 4n, world_id: 1n, season_number: 4, current_day: 1, total_days: 36, is_transfer_window_open: true }) },
    server_timeline: { findUnique: async () => ({ world_id: 1n, season_day: 1, real_date: new Date('2027-04-14Z'), is_paused: false, is_transfer_window_open: true }) },
    clubs: { findMany: async () => state.clubs },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    positions: { findMany: async () => [{ id: 1n, code: 'GK' }, { id: 2n, code: 'CB' }, { id: 3n, code: 'CM' }, { id: 4n, code: 'ST' }] },
    play_styles: { findMany: async () => catalog },
    players: {
      findMany: async ({ where }) => {
        if (where.current_club_id === null) {
          capturedFreeAgentWhere = where;
          return state.players.filter((p) => p.current_club_id === null);
        }
        if (where.current_club_id?.in) {
          return state.players.filter((p) => where.current_club_id.in.includes(p.current_club_id));
        }
        return [];
      },
      create: async ({ data }) => {
        const created = { id: BigInt(9000 + createdPlayers.length), ...data };
        createdPlayers.push(created);
        return created;
      },
    },
    transfer_offers: {
      findMany: async () => [],
      createMany: async ({ data }) => {
        createdOffers.push(...data);
        return { count: data.length };
      },
      updateMany: async () => ({ count: 0 }),
    },
  };

  const service = new AiPlayerRecruitmentService(prisma);
  const res = await service.runDailyRecruitmentForWorld(1n, { random: rng });

  assert.equal(res.skipped, false);
  assert.equal(res.clubsChecked, 2);
  assert.equal(res.clubsWithShortages, 2);
  // 1. Free-agent query does NOT exclude players with pending human bids (AI competes with humans!)
  assert.equal(capturedFreeAgentWhere.transfer_offers, undefined);
  // 2. BOTH AI clubs (10n and 20n) submitted competing PENDING offers for Free Agent ST 301n!
  assert.equal(res.offersCreatedCount, 2);
  assert.equal(createdOffers.length, 2);
  assert.deepEqual(createdOffers.map((o) => o.from_club_id).sort(), [10n, 20n]);
  for (const offer of createdOffers) {
    assert.equal(offer.player_id, 301n);
    assert.equal(offer.to_club_id, null);
    assert.equal(offer.is_loan, false);
    assert.equal(offer.offer_amount, 0);
    assert.equal(offer.status, 'PENDING');
    assert.equal(offer.transfer_type, 'DOMESTIC');
    assert.ok(offer.proposed_wage > 0);
  }
  // 3. During open transfer window, AI does NOT fallback-generate seniors immediately (waits until window closes -> youth promotion -> fallback)
  assert.equal(res.fallbackGeneratedSeniorPlayersCount, 0);
  assert.equal(createdPlayers.length, 0);
});

test('planPostWindowYouthPromotions promotes matching youth positions, respects youth floors, and flags remaining critical needs', () => {
  // First team: 1 GK, 8 DEF, 8 MID, 3 ATT (20 total -> missing 1 GK [critical] + 1 ATT [non-critical])
  const firstTeam = makeRoster({ GK: 1, DEF: 8, MID: 8, ATT: 3 });
  // Youth: 19 players (2 GK — right at floor! + 17 outfield including 2 ATT aged 19 & 16)
  const youth = [
    { id: 501n, age: 19, ovr: 50, potential: 62, positionCategory: 'GK' },
    { id: 502n, age: 18, ovr: 48, potential: 60, positionCategory: 'GK' },
    { id: 503n, age: 19, ovr: 55, potential: 68, positionCategory: 'ATT' },
    { id: 504n, age: 16, ovr: 56, potential: 75, positionCategory: 'ATT' },
    ...Array.from({ length: 15 }, (_, i) => ({
      id: BigInt(510 + i), age: 18, ovr: 46, potential: 58, positionCategory: 'MID',
    })),
  ];

  const plan = planPostWindowYouthPromotions(firstTeam, youth, 17, 2);
  // ATT promoted: picks 19yo 503n (mature >=18 preferred over 16yo 504n)
  assert.deepEqual(plan.promoteYouthIds, [503n]);
  // GK could NOT be promoted because youth has only 2 GKs (at floor) -> flagged as remaining critical need!
  assert.equal(plan.remainingCriticalNeeds.length, 1);
  assert.equal(plan.remainingCriticalNeeds[0].category, 'GK');
});

test('reconcilePostTransferWindowSquads promotes matching youth after window closes and only fallbacks when still below critical floor', async () => {
  const promotedUpdates = [];
  const contractRoleUpdates = [];
  const createdFallbacks = [];

  const players = [
    // Club 10n: 1 GK, 8 DEF, 8 MID, 3 ATT (20 total -> needs 1 GK [critical] + 1 ATT)
    { id: 100n, current_club_id: 10n, age: 25, ovr: 56, potential: 58, squad_type: 'FIRST_TEAM', squad_number: 1, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
    ...Array.from({ length: 8 }, (_, i) => ({ id: BigInt(110 + i), current_club_id: 10n, age: 24, ovr: 55, potential: 58, squad_type: 'FIRST_TEAM', squad_number: i + 2, player_positions: [{ is_preferred: true, positions: { code: 'CB' } }] })),
    ...Array.from({ length: 8 }, (_, i) => ({ id: BigInt(120 + i), current_club_id: 10n, age: 24, ovr: 55, potential: 58, squad_type: 'FIRST_TEAM', squad_number: i + 10, player_positions: [{ is_preferred: true, positions: { code: 'CM' } }] })),
    ...Array.from({ length: 3 }, (_, i) => ({ id: BigInt(130 + i), current_club_id: 10n, age: 24, ovr: 55, potential: 58, squad_type: 'FIRST_TEAM', squad_number: i + 18, player_positions: [{ is_preferred: true, positions: { code: 'ST' } }] })),
    // Youth: 19 players (2 GK at floor, 1 mature ST 503n, 16 CM)
    { id: 501n, current_club_id: 10n, age: 19, ovr: 49, potential: 60, squad_type: 'YOUTH_U21', squad_number: 1, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
    { id: 502n, current_club_id: 10n, age: 18, ovr: 48, potential: 59, squad_type: 'YOUTH_U21', squad_number: 2, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
    { id: 503n, current_club_id: 10n, age: 19, ovr: 54, potential: 66, squad_type: 'YOUTH_U21', squad_number: 9, player_positions: [{ is_preferred: true, positions: { code: 'ST' } }] },
    ...Array.from({ length: 16 }, (_, i) => ({ id: BigInt(510 + i), current_club_id: 10n, age: 18, ovr: 46, potential: 58, squad_type: 'YOUTH_U21', squad_number: i + 10, player_positions: [{ is_preferred: true, positions: { code: 'CM' } }] })),
  ];

  const prisma = {
    clubs: { findMany: async () => [{ id: 10n, country_id: 3n, competitions: { tier: 3 } }] },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    positions: { findMany: async () => [{ id: 1n, code: 'GK' }, { id: 2n, code: 'CB' }, { id: 3n, code: 'CM' }, { id: 4n, code: 'ST' }] },
    play_styles: { findMany: async () => catalog },
    players: {
      findMany: async () => players,
      update: async ({ where, data }) => { promotedUpdates.push({ id: where.id, ...data }); return data; },
      create: async ({ data }) => { createdFallbacks.push(data); return { id: 9001n, ...data }; },
    },
    player_contracts: {
      updateMany: async ({ where, data }) => { contractRoleUpdates.push({ ids: where.player_id.in, ...data }); return { count: where.player_id.in.length }; },
    },
  };

  const service = new AiPlayerRecruitmentService(prisma);
  const res = await service.reconcilePostTransferWindowSquads(
    1n,
    { seasonId: 4n, seasonNumber: 4, seasonDay: 3, totalDays: 36, referenceDate: new Date('2027-04-16Z') },
    { random: deterministicRandom(123) },
  );

  assert.equal(res.promotedYouthCount, 1);
  assert.equal(promotedUpdates[0].id, 503n);
  assert.equal(promotedUpdates[0].squad_type, 'FIRST_TEAM');
  assert.equal(contractRoleUpdates[0].squad_role, 'ROTATION');

  assert.equal(res.fallbackGeneratedSeniorPlayersCount, 1);
  assert.equal(createdFallbacks[0].player_positions.create.position_id, 1n); // GK
});

test('GameWorldService triggers post-window youth promotion ONLY when transfer window closes (Day 2->3 and Day 19->20)', async () => {
  for (const [day, shouldReconcile] of [[1, false], [2, true], [3, false], [18, false], [19, true]]) {
    const season = {
      id: 70n, world_id: 9n, season_number: 3, current_day: day, total_days: 36,
      status: 'ACTIVE', is_transfer_window_open: day <= 2 || (day >= 18 && day <= 19),
    };
    const reconcileCalls = [];
    const tx = {
      seasons: {
        findUnique: async () => season,
        updateMany: async () => { season.current_day++; return { count: 1 }; },
      },
      $executeRaw: async () => 1,
      $queryRaw: async () => [],
    };
    const prisma = {
      seasons: { findFirst: async () => ({ ...season }) },
      $transaction: (work) => work(tx),
      $executeRaw: async () => 1,
      transfer_offers: { updateMany: async () => ({ count: 0 }) },
    };
    const competitions = {
      progressKnockoutStages: async () => ({ progressedCount: 0 }),
      checkAndAwardCompletedCompetitions: async () => ({ awardedCount: 0 }),
    };
    const freeAgents = { settleDay: async () => {} };
    const licenses = { processDue: async () => {} };
    const aiRecruitment = {
      reconcilePostTransferWindowSquads: async (worldId, ctx) => {
        reconcileCalls.push({ worldId, ...ctx });
        return { promotedYouthCount: 0, fallbackGeneratedSeniorPlayersCount: 0 };
      },
    };

    await new GameWorldService(prisma, competitions, freeAgents, licenses, aiRecruitment).advanceDay(9n);
    assert.equal(reconcileCalls.length, shouldReconcile ? 1 : 0, `day ${day} -> ${day + 1}`);
    if (shouldReconcile) {
      assert.equal(reconcileCalls[0].seasonDay, day + 1);
    }
  }
});

test('maintainUnownedClubsForNewSeason with skipFirstTeamRecruitment skips direct FA signing while keeping youth regens', async () => {
  let freeAgentQueryCalled = false;
  const createdPlayers = [];
  const prisma = {
    clubs: { findMany: async () => [{ id: 20n, country_id: 3n, reputation: 1200, competitions: { tier: 4 } }] },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    positions: { findMany: async () => [{ id: 1n, code: 'GK' }, { id: 2n, code: 'CB' }, { id: 3n, code: 'CM' }, { id: 4n, code: 'ST' }] },
    play_styles: { findMany: async () => catalog },
    formations: { findMany: async () => [{ id: 1n }] },
    sponsors: { findMany: async () => [] },
    facilities: { findMany: async () => [] },
    players: {
      findMany: async ({ where }) => {
        if (where.current_club_id === null) {
          freeAgentQueryCalled = true;
          return [];
        }
        // 18 first-team players + 15 youth players -> should generate 5 youth regens, 0 senior signings
        return [
          ...Array.from({ length: 18 }, (_, i) => ({
            id: BigInt(100 + i), current_club_id: 20n, age: 24, ovr: 49, potential: 54,
            squad_type: 'FIRST_TEAM', squad_number: i + 1,
            player_positions: [{ is_preferred: true, positions: { code: i < 2 ? 'GK' : 'CM' } }],
          })),
          ...Array.from({ length: 15 }, (_, i) => ({
            id: BigInt(200 + i), current_club_id: 20n, age: 18, ovr: 42, potential: 60,
            squad_type: 'YOUTH_U21', squad_number: i + 1,
            player_positions: [{ is_preferred: true, positions: { code: i < 2 ? 'GK' : 'CB' } }],
          })),
        ];
      },
      create: async ({ data }) => {
        createdPlayers.push(data);
        return { id: BigInt(5000 + createdPlayers.length), ...data };
      },
    },
    club_sponsorships: { findMany: async () => [] },
    financial_accounts: { findMany: async () => [{ id: 1n, club_id: 20n, balance_cash: 2_000_000 }] },
  };

  const service = new AiClubMaintenanceService(prisma);
  const res = await service.maintainUnownedClubsForNewSeason(
    1n,
    { id: 4n, season_number: 4, start_date: new Date('2027-04-14Z'), total_days: 36 },
    undefined,
    deterministicRandom(123),
    { skipStaffCoverage: true, skipFirstTeamRecruitment: true },
  );

  assert.equal(freeAgentQueryCalled, false);
  assert.equal(res.aiSignedFreeAgentPlayersCount, 0);
  assert.equal(res.aiGeneratedSeniorPlayersCount, 0);
  assert.equal(res.aiGeneratedYouthRegensCount, 5);
  assert.ok(createdPlayers.every((p) => p.squad_type === 'YOUTH_U21'));
});
