const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const {
  computeDistressAskingPrice,
  planAiFinancialDistressListings,
} = require('../dist/modules/competitions/ai-club-maintenance.rules');
const { AiClubMaintenanceService } = require('../dist/modules/competitions/ai-club-maintenance.service');
const { assessAiTransferOffer } = require('../dist/modules/transfers/ai-transfer-offers.rules');
const { catalog } = require('../scripts/normalize-player-play-styles.cjs').sources();

function makeFirstTeam(count, gkCount, valueByIndex) {
  return Array.from({ length: count }, (_, i) => ({
    id: BigInt(i + 1),
    ovr: 60 - Math.floor(i / 5),
    marketValue: valueByIndex ? valueByIndex(i) : 500_000,
    squadType: 'FIRST_TEAM',
    isGoalkeeper: i < gkCount,
    isTransferListed: false,
  }));
}

test('planAiFinancialDistressListings lists highest-value players until shortfall is covered and respects squad/GK floors', () => {
  // Tier 3 minCashReserve = 1,500,000. Balance = -1,000,000 -> shortfall = 2,500,000 (negative cash => 85% asking price).
  // 23 first-team players (2 GK, 21 outfield) -> can sell at most 3 outfielders (and 0 GKs since GK == 2!).
  const players = makeFirstTeam(23, 2, (i) => {
    if (i === 0) return 5_000_000; // Star GK — protected by GK floor (only 2 GKs)!
    if (i === 2) return 2_000_000; // Best outfielder -> asking 1,700,000
    if (i === 3) return 1_500_000; // 2nd best outfielder -> asking 1,280,000 (total 2,980,000 >= 2,500,000 -> STOP!)
    if (i === 4) return 1_000_000; // 3rd best -> should NOT be listed because shortfall already covered
    return 300_000;
  });

  const plan = planAiFinancialDistressListings(3, -1_000_000, players);
  assert.equal(plan.inDistress, true);
  assert.equal(plan.shortfall, 2_500_000);
  assert.equal(plan.toList.length, 2);
  assert.deepEqual(plan.toList.map((x) => x.playerId), [3n, 4n]);
  assert.equal(plan.toList[0].askingPrice, computeDistressAskingPrice(2_000_000, 60, true));
  assert.equal(plan.toList[1].askingPrice, computeDistressAskingPrice(1_500_000, 60, true));
  assert.ok(plan.projectedProceeds >= plan.shortfall);

  // Verify the listed player is genuinely purchasable at asking_price under assessAiTransferOffer!
  const evalOffer = assessAiTransferOffer({
    offerAmount: plan.toList[0].askingPrice,
    marketValue: 2_000_000,
    askingPrice: plan.toList[0].askingPrice,
    isTransferListed: true,
    isLoan: false,
    age: 24,
    squadType: 'FIRST_TEAM',
    overall: 60,
    potential: 65,
    importance: 0.9,
    squadDepth: { firstTeamCount: 23, firstTeamGkCount: 2, youthCount: 18, youthGkCount: 2, isGoalkeeper: false },
  });
  assert.equal(evalOffer.accept, true);
  assert.equal(evalOffer.reason, 'OFFER_MEETS_ASKING_PRICE');
});

test('planAiFinancialDistressListings delists previously listed players when club finances recover', () => {
  const players = makeFirstTeam(22, 2);
  players[2].isTransferListed = true;
  players[3].isTransferListed = true;

  // Tier 4 minCashReserve = 800,000. Balance = 1,200,000 -> healthy!
  const plan = planAiFinancialDistressListings(4, 1_200_000, players);
  assert.equal(plan.inDistress, false);
  assert.equal(plan.shortfall, 0);
  assert.equal(plan.toList.length, 0);
  assert.deepEqual(plan.toDelistIds, [3n, 4n]);
});

test('maintainUnownedClubsForNewSeason lists top-value players for distressed AI clubs and delists for healthy ones', async () => {
  const upsertedStatuses = [];
  const delistedBatches = [];

  const clubs = [
    // Club 10n (Tier 3, minReserve 1.5M): balance -500k -> shortfall 2M -> distress!
    { id: 10n, country_id: 3n, reputation: 2200, competitions: { tier: 3 } },
    // Club 20n (Tier 4, minReserve 800k): balance 2M -> healthy, should delist player 205n!
    { id: 20n, country_id: 3n, reputation: 1200, competitions: { tier: 4 } },
  ];

  const players = [
    // Club 10n: 23 first-team players (2 GK, 21 outfield) + 18 youth
    ...Array.from({ length: 23 }, (_, i) => ({
      id: BigInt(100 + i), current_club_id: 10n, age: 24, ovr: 58, potential: 62,
      market_value: i === 2 ? 3_000_000 : 400_000,
      squad_type: 'FIRST_TEAM', squad_number: i + 1,
      player_status: { is_transfer_listed: false },
      player_positions: [{ is_preferred: true, positions: { code: i < 2 ? 'GK' : 'CM' } }],
    })),
    ...Array.from({ length: 18 }, (_, i) => ({
      id: BigInt(150 + i), current_club_id: 10n, age: 18, ovr: 45, potential: 60,
      market_value: 200_000,
      squad_type: 'YOUTH_U21', squad_number: i + 1,
      player_status: { is_transfer_listed: false },
      player_positions: [{ is_preferred: true, positions: { code: i < 2 ? 'GK' : 'CB' } }],
    })),
    // Club 20n: 22 first-team players (player 205n was previously transfer-listed) + 18 youth
    ...Array.from({ length: 22 }, (_, i) => ({
      id: BigInt(200 + i), current_club_id: 20n, age: 24, ovr: 50, potential: 55,
      market_value: 300_000,
      squad_type: 'FIRST_TEAM', squad_number: i + 1,
      player_status: { is_transfer_listed: i === 5 },
      player_positions: [{ is_preferred: true, positions: { code: i < 2 ? 'GK' : 'CM' } }],
    })),
    ...Array.from({ length: 18 }, (_, i) => ({
      id: BigInt(250 + i), current_club_id: 20n, age: 18, ovr: 42, potential: 58,
      market_value: 150_000,
      squad_type: 'YOUTH_U21', squad_number: i + 1,
      player_status: { is_transfer_listed: false },
      player_positions: [{ is_preferred: true, positions: { code: i < 2 ? 'GK' : 'CB' } }],
    })),
  ];

  const prisma = {
    clubs: { findMany: async () => clubs },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    positions: { findMany: async () => [{ id: 1n, code: 'GK' }, { id: 2n, code: 'CB' }, { id: 3n, code: 'CM' }, { id: 4n, code: 'ST' }] },
    play_styles: { findMany: async () => catalog },
    formations: { findMany: async () => [{ id: 1n }] },
    sponsors: { findMany: async () => [] },
    facilities: { findMany: async () => [] },
    players: {
      findMany: async ({ where }) =>
        where.current_club_id?.in
          ? players.filter((p) => where.current_club_id.in.includes(p.current_club_id))
          : [],
    },
    player_status: {
      upsert: async ({ where, update }) => {
        upsertedStatuses.push({ playerId: where.player_id, ...update });
        return update;
      },
      updateMany: async ({ where, data }) => {
        delistedBatches.push({ playerIds: where.player_id?.in ?? [], ...data });
        return { count: where.player_id?.in?.length ?? 0 };
      },
    },
    club_sponsorships: { findMany: async () => [] },
    financial_accounts: {
      findMany: async () => [
        { id: 1n, club_id: 10n, balance_cash: -500_000 },
        { id: 2n, club_id: 20n, balance_cash: 2_000_000 },
      ],
    },
  };

  const service = new AiClubMaintenanceService(prisma);
  const res = await service.maintainUnownedClubsForNewSeason(
    1n,
    { id: 4n, season_number: 4, start_date: new Date('2027-04-14Z'), total_days: 36 },
    undefined,
    () => 0.5,
    { skipStaffCoverage: true, skipFirstTeamRecruitment: true },
  );

  assert.equal(res.aiDistressClubsCount, 1);
  assert.equal(res.aiDistressListedPlayersCount, 1);
  assert.equal(res.aiDistressDelistedPlayersCount, 1);
  assert.equal(res.aiCashReserveTopUpsCount, 0);

  // Club 10n listed its 3M star (102n) at 85% = 2,550,000 (covers 2M shortfall in 1 listing!)
  assert.equal(upsertedStatuses.length, 1);
  assert.equal(upsertedStatuses[0].playerId, 102n);
  assert.equal(upsertedStatuses[0].is_transfer_listed, true);
  assert.equal(upsertedStatuses[0].asking_price, 2_550_000);

  // Club 20n delisted its previously listed player 205n
  assert.equal(delistedBatches.length, 1);
  assert.deepEqual(delistedBatches[0].playerIds, [205n]);
  assert.equal(delistedBatches[0].is_transfer_listed, false);
  assert.equal(delistedBatches[0].asking_price, null);
});

// =========================================================================
// REGRESSION TESTS FOR BLIND AUDIT FINDINGS (P0-1, P1-1, P1-2, P1-3, P1-4)
// =========================================================================

test('P0-1: maintainUnownedClubsForNewSeason skips sponsorship creation safely when an AI club lacks financial_accounts', async () => {
  const createdSponsorships = [];
  const prisma = {
    clubs: { findMany: async () => [{ id: 99n, country_id: 3n, reputation: 1500, competitions: { tier: 4 } }] },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    positions: { findMany: async () => [{ id: 1n, code: 'GK' }, { id: 2n, code: 'CM' }] },
    play_styles: { findMany: async () => catalog },
    formations: { findMany: async () => [{ id: 1n }] },
    sponsors: { findMany: async () => [{ id: 1n, reputation: 1000 }, { id: 2n, reputation: 1200 }] },
    facilities: { findMany: async () => [] },
    players: { findMany: async () => [], create: async () => ({ id: 1n }) },
    club_sponsorships: {
      findMany: async () => [],
      createMany: async ({ data }) => { createdSponsorships.push(...data); return { count: data.length }; },
    },
    financial_accounts: { findMany: async () => [] }, // Missing account!
    $transaction: async () => { throw new Error('Should not enter sponsorship transaction when no valid sponsored clubs'); },
  };

  const service = new AiClubMaintenanceService(prisma);
  const res = await service.maintainUnownedClubsForNewSeason(
    1n,
    { id: 4n, season_number: 4, start_date: new Date('2027-04-14Z'), total_days: 36 },
    undefined,
    () => 0.5,
    { skipStaffCoverage: true, skipFirstTeamRecruitment: true },
  );
  assert.equal(res.aiSponsorshipsCreatedCount, 0);
  assert.equal(createdSponsorships.length, 0);
});

test('P1-1: AiTransferOffersService refreshes player_status after a sale so post-sale distress delisting blocks second fire-sale', async () => {
  const { AiTransferOffersService } = require('../dist/modules/transfers/ai-transfer-offers.service');
  const decisions = [];
  const dbStatuses = new Map([
    ['101', { player_id: 101n, is_transfer_listed: true, is_loan_listed: false, asking_price: 1_700_000 }],
    ['102', { player_id: 102n, is_transfer_listed: true, is_loan_listed: false, asking_price: 1_700_000 }],
  ]);

  const makeOffer = (id, playerId) => ({
    id,
    player_id: playerId,
    from_club_id: 50n,
    to_club_id: 10n,
    offer_amount: 1_700_000, // 85% of 2M MV (matches distress asking price, below normal ~1.05x MV!)
    is_loan: false,
    players: {
      id: playerId,
      age: 24,
      ovr: 65,
      potential: 70,
      squad_type: 'FIRST_TEAM',
      market_value: 2_000_000,
      nationality_id: 3n,
      second_nationality_id: null,
      player_attributes: null,
      player_mentality: null,
      player_positions: [{ positions: { code: 'CM', position_attributes: [] } }],
      player_status: { ...dbStatuses.get(playerId.toString()) },
    },
    clubs_transfer_offers_from_club_idToclubs: { world_id: 1n, country_id: 3n },
  });

  const prisma = {
    server_timeline: { findMany: async () => [{ world_id: 1n, season_id: 4n, season_day: 1 }] },
    seasons: { findMany: async () => [{ id: 4n }] },
    transfer_offers: { findMany: async () => [makeOffer(1n, 101n), makeOffer(2n, 102n)] },
    player_statistics: { findMany: async () => [] },
    club_tactic_positions: {
      findMany: async () => [
        { player_id: 101n, club_tactics: { club_id: 10n } },
        { player_id: 102n, club_tactics: { club_id: 10n } },
      ],
    },
    players: {
      findMany: async () => Array.from({ length: 24 }, (_, i) => ({
        id: BigInt(100 + i),
        current_club_id: 10n,
        squad_type: 'FIRST_TEAM',
        player_positions: [{ positions: { code: i < 2 ? 'GK' : 'CM' } }],
      })),
    },
    player_status: {
      findMany: async ({ where }) =>
        where.player_id.in.map((pid) => dbStatuses.get(pid.toString())).filter(Boolean),
    },
  };

  const transfers = {
    respondOffer: async (offerId, _clubId, action) => {
      decisions.push({ offerId, action });
      if (offerId === 1n && action === 'ACCEPTED') {
        // Simulate BƯỚC 4.5 delisting remaining player 102n in DB once cash >= minCashReserve!
        dbStatuses.set('102', { player_id: 102n, is_transfer_listed: false, is_loan_listed: false, asking_price: null });
      }
    },
  };

  const service = new AiTransferOffersService(prisma, transfers);
  await service.processPendingOffers();

  // Offer 1 accepted at distress asking_price; Offer 2 refreshed as delisted -> rejected (1.7M < normal 2M+ threshold)!
  assert.deepEqual(decisions, [
    { offerId: 1n, action: 'ACCEPTED' },
    { offerId: 2n, action: 'REJECTED' },
  ]);
});

test('P1-2: buildAiPlayerOfferTerms and buildAiStaffOfferTerms honor DB minAcceptableWage floor', () => {
  const { buildAiPlayerOfferTerms } = require('../dist/modules/competitions/ai-player-recruitment.rules');
  const { buildAiStaffOfferTerms } = require('../dist/modules/competitions/ai-staff-lifecycle.rules');

  const pTerms = buildAiPlayerOfferTerms(
    { id: 1n, age: 28, ovr: 55, potential: 55, reputation: 1500, nationalityId: 3n, positionCategory: 'MID', greed: 50 },
    4,
    () => 0,
    { recommendedWage: 9000, minAcceptableWage: 8200 },
  );
  assert.ok(pTerms.proposedWage >= 8200);

  const sTerms = buildAiStaffOfferTerms(
    { id: 2n, age: 48, ovr: 55, potential: 60, reputation: 2000, nationalityId: 3n, coachingLicense: 'B', tacticalStyle: 'BALANCED' },
    4,
    'HEAD_COACH',
    () => 0,
    { recommendedWage: 12000, minAcceptableWage: 10500 },
  );
  assert.ok(sTerms.proposedWage >= 10500);
});

test('P1-3: FreeAgentTransfersService routes AI club U21 signing to FIRST_TEAM, skips AI club_news, and rejects full-squad offers', async () => {
  const { FreeAgentTransfersService } = require('../dist/modules/transfers/free-agent-transfers.service');
  const { Prisma } = require('@prisma/client');
  const D = (v) => new Prisma.Decimal(v);

  const newsCreated = [];
  const offerStatuses = new Map([['1', 'PENDING'], ['2', 'PENDING']]);
  let signedSquad = null;

  const tx = {
    $queryRaw: async () => [],
    server_timeline: { findUnique: async () => ({ world_id: 1n, season_id: 4n, season_number: 4, season_day: 1, real_date: new Date('2027-04-14Z'), is_paused: false, is_transfer_window_open: true }) },
    currencies: { findFirst: async () => ({ id: 1n }) },
    players: {
      findMany: async ({ where }) => {
        if (where?.current_club_id === 99n) {
          // Club 99n (full): 28 first team + 21 youth -> !targetSquad!
          return [
            ...Array.from({ length: 28 }, (_, i) => ({ id: BigInt(1000 + i), squad_type: 'FIRST_TEAM', squad_number: i + 1 })),
            ...Array.from({ length: 21 }, (_, i) => ({ id: BigInt(2000 + i), squad_type: 'YOUTH_U21', squad_number: i + 1 })),
          ];
        }
        if (where?.current_club_id === 20n) {
          // Club 20n (AI): 19 first team (open!), 18 youth (open!)
          return [
            ...Array.from({ length: 19 }, (_, i) => ({ id: BigInt(3000 + i), squad_type: 'FIRST_TEAM', squad_number: i + 1 })),
            ...Array.from({ length: 18 }, (_, i) => ({ id: BigInt(4000 + i), squad_type: 'YOUTH_U21', squad_number: i + 1 })),
          ];
        }
        return [{ id: 10n }];
      },
      findUnique: async () => ({ id: 10n, world_id: 1n, current_club_id: null, age: 19, first_name: 'Young', last_name: 'Star', photo_url: null }),
      update: async ({ data }) => { signedSquad = data.squad_type; return data; },
    },
    facilities: { findFirst: async () => null },
    clubs: {
      findUnique: async ({ where }) => ({ id: where.id, owner_user_id: null }),
    },
    player_contracts: {
      findFirst: async () => null,
      create: async () => ({ id: 1n }),
    },
    player_status: { upsert: async () => ({}) },
    transfers: { create: async () => ({ id: 1n }) },
    player_club_history: { updateMany: async () => ({ count: 0 }), create: async () => ({ id: 1n }) },
    player_statistics: { findFirst: async () => null, create: async () => ({ id: 1n }) },
    club_news: { create: async ({ data }) => { newsCreated.push(data); return data; } },
    transfer_offers: {
      findMany: async () => [
        // Offer 1 from full AI club 99n (higher wage, but full!) -> must be rejected, not left PENDING
        { id: 1n, player_id: 10n, from_club_id: 99n, to_club_id: null, is_loan: false, transfer_type: 'DOMESTIC', proposed_wage: D(5000), contract_years: 3, status: 'PENDING' },
        // Offer 2 from AI club 20n -> wins and routes 19yo to FIRST_TEAM!
        { id: 2n, player_id: 10n, from_club_id: 20n, to_club_id: null, is_loan: false, transfer_type: 'DOMESTIC', proposed_wage: D(3000), contract_years: 3, status: 'PENDING' },
      ],
      updateMany: async ({ where, data }) => {
        if (where.id && typeof where.id === 'bigint') {
          offerStatuses.set(where.id.toString(), data.status);
          return { count: 1 };
        }
        if (where.id?.not) {
          for (const [k, v] of offerStatuses.entries()) {
            if (k !== where.id.not.toString() && v === 'PENDING') offerStatuses.set(k, data.status);
          }
        }
        return { count: 1 };
      },
    },
    staff: { findMany: async () => [] },
    staff_offers: { updateMany: async () => ({ count: 0 }) },
  };

  await new FreeAgentTransfersService().settleDay(tx, 1n);
  assert.equal(signedSquad, 'FIRST_TEAM');
  assert.equal(offerStatuses.get('1'), 'REJECTED');
  assert.equal(offerStatuses.get('2'), 'ACCEPTED');
  assert.equal(newsCreated.length, 0);
});

test('P1-4: AiStaffLifecycleService excludes Day 36 sacked coaches from previous season on Day 2 of new season', async () => {
  const { AiStaffLifecycleService } = require('../dist/modules/competitions/ai-staff-lifecycle.service');
  let capturedTerminatedWhere = null;
  const createdOffers = [];

  const prisma = {
    clubs: { findMany: async () => [{ id: 10n, country_id: 3n, competitions: { tier: 3 } }] },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    formations: { findMany: async () => [{ id: 1n }] },
    staff: {
      findMany: async () => [
        // Sacked coach 701n (higher OVR) vs fresh coach 702n
        { id: 701n, age: 45, ovr: 60, potential: 62, reputation: 2500, nationality_id: 3n, coaching_license: 'B', tactical_style: 'BALANCED', staff_attributes: null },
        { id: 702n, age: 45, ovr: 55, potential: 58, reputation: 2000, nationality_id: 3n, coaching_license: 'B', tactical_style: 'GEGENPRESSING', staff_attributes: null },
      ],
    },
    staff_contracts: {
      findMany: async ({ where }) => {
        if (where.status === 'TERMINATED') {
          capturedTerminatedWhere = where;
          return [{ club_id: 10n, staff_id: 701n, role: 'HEAD_COACH', departure_season_number: 3, departure_season_day: 36 }];
        }
        // Club 10n (Tier 3) already has 6 other baseline roles, only missing HEAD_COACH
        return [
          { club_id: 10n, role: 'ASSISTANT_COACH' },
          { club_id: 10n, role: 'FITNESS_COACH' },
          { club_id: 10n, role: 'GOALKEEPING_COACH' },
          { club_id: 10n, role: 'PHYSIO' },
          { club_id: 10n, role: 'HEAD_COACH_YOUTH' },
          { club_id: 10n, role: 'ASSISTANT_COACH_YOUTH' },
        ];
      },
    },
    staff_offers: {
      findMany: async () => [],
      createMany: async ({ data }) => { createdOffers.push(...data); return { count: data.length }; },
    },
  };

  const service = new AiStaffLifecycleService(prisma);
  await service.ensureAiClubsStaffCoverage(1n, { seasonNumber: 4, seasonDay: 2, totalDays: 36 });

  // Query checked BOTH Season 4 AND end of Season 3
  assert.ok(Array.isArray(capturedTerminatedWhere.OR));
  assert.equal(capturedTerminatedWhere.OR.length, 2);
  // Coach 701n (sacked Day 36 of Season 3) was excluded; offer went to 702n!
  assert.equal(createdOffers.length, 1);
  assert.equal(createdOffers[0].staff_id, 702n);
});

test('AI staff expansion: Tier 1-2 covers 7 baseline + SCOUT (8 roles); Tier 3-4 covers 7 baseline (incl. GK_COACH & PHYSIO) without SCOUT', async () => {
  const { AiStaffLifecycleService } = require('../dist/modules/competitions/ai-staff-lifecycle.service');
  const { getAiRequiredStaffRoles } = require('../dist/modules/competitions/ai-club-maintenance.rules');

  assert.equal(getAiRequiredStaffRoles(1).length, 8);
  assert.equal(getAiRequiredStaffRoles(2).length, 8);
  assert.equal(getAiRequiredStaffRoles(3).length, 7);
  assert.equal(getAiRequiredStaffRoles(4).length, 7);

  const createdOffers = [];
  const createdFallbacks = [];
  const prisma = {
    clubs: {
      findMany: async () => [
        { id: 10n, country_id: 3n, competitions: { tier: 2 } }, // needs GK_COACH, PHYSIO, SCOUT
        { id: 20n, country_id: 3n, competitions: { tier: 4 } }, // needs GK_COACH, PHYSIO (NO SCOUT!)
      ],
    },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    formations: { findMany: async () => [{ id: 1n }] },
    staff: {
      findMany: async () => [
        { id: 801n, age: 40, ovr: 56, potential: 60, reputation: 2200, nationality_id: 3n, staff_type: 'PHYSIO', coaching_license: 'B', tactical_style: 'BALANCED', staff_attributes: { physiotherapy: 72, injury_prevent: 70, rehabilitation: 70 } },
        { id: 802n, age: 42, ovr: 58, potential: 62, reputation: 2500, nationality_id: 3n, staff_type: 'SCOUT', coaching_license: 'B', tactical_style: 'BALANCED', staff_attributes: { judge_ability: 74, judge_potential: 75, scout_network: 70 } },
      ],
      create: async ({ data }) => { createdFallbacks.push(data); return { id: 9000n, ...data }; },
    },
    staff_contracts: {
      findMany: async ({ where }) => {
        if (where.status === 'TERMINATED') return [];
        // Both clubs already have the original 5 roles; missing GK_COACH, PHYSIO (+ SCOUT for Tier 2)
        return [10n, 20n].flatMap((cid) => [
          { club_id: cid, role: 'HEAD_COACH' },
          { club_id: cid, role: 'ASSISTANT_COACH' },
          { club_id: cid, role: 'FITNESS_COACH' },
          { club_id: cid, role: 'HEAD_COACH_YOUTH' },
          { club_id: cid, role: 'ASSISTANT_COACH_YOUTH' },
        ]);
      },
    },
    staff_offers: {
      findMany: async () => [],
      createMany: async ({ data }) => { createdOffers.push(...data); return { count: data.length }; },
    },
  };

  const service = new AiStaffLifecycleService(prisma);
  await service.ensureAiClubsStaffCoverage(1n, { seasonNumber: 4, seasonDay: 1, totalDays: 36 });

  // Tier 2 club 10n sent offers for PHYSIO (801n) and SCOUT (802n), and generated fallback GOALKEEPING_COACH (COACH)
  assert.ok(createdOffers.some((o) => o.club_id === 10n && o.role_offered === 'PHYSIO' && o.staff_id === 801n));
  assert.ok(createdOffers.some((o) => o.club_id === 10n && o.role_offered === 'SCOUT' && o.staff_id === 802n));
  // Tier 4 club 20n sent offer for PHYSIO (801n), generated fallback GOALKEEPING_COACH, and did NOT hire SCOUT!
  assert.ok(createdOffers.some((o) => o.club_id === 20n && o.role_offered === 'PHYSIO' && o.staff_id === 801n));
  assert.equal(createdOffers.some((o) => o.club_id === 20n && o.role_offered === 'SCOUT'), false);
  assert.equal(createdFallbacks.filter((s) => s.staff_type === 'COACH' && s.staff_contracts.create.role === 'GOALKEEPING_COACH').length, 2);
});
