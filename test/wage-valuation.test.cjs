const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Prisma } = require('@prisma/client');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const {
  calculatePlayerWageValuation,
  calculateStaffWageValuation,
  buildStaffRoleWages,
} = require('../dist/common/wage-valuation');
const { TransfersService } = require('../dist/modules/transfers/transfers.service');
const { FreeAgentTransfersService } = require('../dist/modules/transfers/free-agent-transfers.service');

const D = (v) => new Prisma.Decimal(v);

test('calculatePlayerWageValuation prices players realistically across OVR, reputation, achievements, and previous tier', () => {
  const freeOvr45 = calculatePlayerWageValuation({ ovr: 45, age: 24, reputation: 1000, isFreeAgent: true });
  const freeOvr60 = calculatePlayerWageValuation({ ovr: 60, age: 26, reputation: 1000, isFreeAgent: true });
  const freeOvr75 = calculatePlayerWageValuation({ ovr: 75, age: 26, reputation: 1000, isFreeAgent: true });

  assert.ok(freeOvr45.recommendedWage >= 1800 && freeOvr45.recommendedWage <= 3500, `ovr45=${freeOvr45.recommendedWage}`);
  assert.ok(freeOvr60.recommendedWage >= 7500 && freeOvr60.recommendedWage <= 11000, `ovr60=${freeOvr60.recommendedWage}`);
  assert.ok(freeOvr75.recommendedWage >= 28000 && freeOvr75.recommendedWage <= 42000, `ovr75=${freeOvr75.recommendedWage}`);
  assert.ok(freeOvr45.recommendedWage < freeOvr60.recommendedWage && freeOvr60.recommendedWage < freeOvr75.recommendedWage);
  assert.ok(freeOvr60.minAcceptableWage < freeOvr60.recommendedWage && freeOvr60.minAcceptableWage > 5000);

  // Higher reputation increases wage
  const lowRep = calculatePlayerWageValuation({ ovr: 65, age: 26, reputation: 1000 });
  const highRep = calculatePlayerWageValuation({ ovr: 65, age: 26, reputation: 7000 });
  assert.ok(highRep.recommendedWage > lowRep.recommendedWage * 1.35);

  // Past performance & awards increase wage
  const unproven = calculatePlayerWageValuation({ ovr: 65, age: 26, reputation: 1000, appearances: 0 });
  const provenStar = calculatePlayerWageValuation({
    ovr: 65, age: 26, reputation: 1000,
    appearances: 90, goals: 45, assists: 20, averageRating: 7.6, motm: 12, awardsCount: 2,
  });
  assert.ok(provenStar.recommendedWage > unproven.recommendedWage * 1.25);

  // Previous competition tier & continental experience
  const tier4 = calculatePlayerWageValuation({ ovr: 60, age: 26, previousTier: 4 });
  const tier1 = calculatePlayerWageValuation({ ovr: 60, age: 26, previousTier: 1 });
  const tier1C1 = calculatePlayerWageValuation({ ovr: 60, age: 26, previousTier: 1, continentalLevel: 'C1' });
  assert.ok(tier4.recommendedWage < tier1.recommendedWage);
  assert.ok(tier1.recommendedWage < tier1C1.recommendedWage);

  // Renewal with already generous salary preserves keep-same-wage validity
  const generousRenew = calculatePlayerWageValuation({
    ovr: 52, age: 27, previousTier: 4, isRenewal: true, currentContractSalary: 8500,
  });
  assert.ok(8500 >= generousRenew.minAcceptableWage);

  // Renewal for breakout academy player expects wage closer to real OVR value
  const breakoutRenew = calculatePlayerWageValuation({
    ovr: 62, age: 21, previousTier: 1, isRenewal: true, currentContractSalary: 500,
  });
  assert.ok(breakoutRenew.minAcceptableWage > 5000);
});

test('calculateStaffWageValuation prices staff by OVR, license, role, reputation, trophies, and previous tier', () => {
  const tier1HC = calculateStaffWageValuation({
    ovr: 63, age: 48, reputation: 1000, coachingLicense: 'B', roleOffered: 'HEAD_COACH', previousTier: 1,
  });
  const tier1AC = calculateStaffWageValuation({
    ovr: 63, age: 48, reputation: 1000, coachingLicense: 'B', roleOffered: 'ASSISTANT_COACH', previousTier: 1,
  });
  const tier1FC = calculateStaffWageValuation({
    ovr: 63, age: 48, reputation: 1000, coachingLicense: 'B', roleOffered: 'FITNESS_COACH', previousTier: 1,
  });
  assert.ok(tier1HC.recommendedWage >= 24000 && tier1HC.recommendedWage <= 32000, `tier1HC=${tier1HC.recommendedWage}`);
  assert.ok(tier1AC.recommendedWage >= 14000 && tier1AC.recommendedWage <= 20000, `tier1AC=${tier1AC.recommendedWage}`);
  assert.ok(tier1FC.recommendedWage >= 10000 && tier1FC.recommendedWage <= 16000, `tier1FC=${tier1FC.recommendedWage}`);
  assert.ok(tier1HC.recommendedWage > tier1AC.recommendedWage && tier1AC.recommendedWage > tier1FC.recommendedWage);

  // Free agent high-OVR scout is no longer priced at 1800
  const freeProScout = calculateStaffWageValuation({
    ovr: 76, age: 44, reputation: 1000, staffType: 'SCOUT', roleOffered: 'SCOUT', coachingLicense: 'PRO', isFreeAgent: true,
  });
  assert.ok(freeProScout.recommendedWage > 25000, `freeProScout=${freeProScout.recommendedWage}`);

  // License & trophy pedigree increase staff valuation
  const licenseC = calculateStaffWageValuation({ ovr: 62, coachingLicense: 'C', roleOffered: 'HEAD_COACH', trophiesWon: 0 });
  const licenseProWinner = calculateStaffWageValuation({ ovr: 62, coachingLicense: 'PRO', roleOffered: 'HEAD_COACH', trophiesWon: 3, seasonsWorked: 5, previousTier: 1 });
  assert.ok(licenseProWinner.recommendedWage > licenseC.recommendedWage * 1.45);

  const roleWages = buildStaffRoleWages({ ovr: 64, coachingLicense: 'A', reputation: 2000, staffType: 'COACH', isFreeAgent: true });
  assert.ok(roleWages.HEAD_COACH.recommendedWage > roleWages.YOUTH_DIRECTOR.recommendedWage);
  assert.ok(roleWages.YOUTH_DIRECTOR.recommendedWage > roleWages.ASSISTANT_COACH.recommendedWage);
  assert.ok(roleWages.ASSISTANT_COACH.recommendedWage > roleWages.ASSISTANT_COACH_YOUTH.recommendedWage);
});

test('makeOffer and makeStaffOffer reject wages below minAcceptableWage and default omitted wages to recommendedWage', async () => {
  let savedPlayerOffer = null;
  const playerPrisma = {
    players: {
      findUnique: async () => ({
        id: 1n, world_id: 1n, ovr: 65, potential: 70, age: 25, reputation: 1500,
        current_club_id: null, squad_type: 'FIRST_TEAM', market_value: 60000,
        player_status: null, player_mentality: { greed: 50 },
        player_positions: [{ is_preferred: true, ability: 20, positions: { code: 'ST' } }],
        clubs_players_current_club_idToclubs: null,
      }),
      findMany: async () => [],
    },
    player_statistics: { findMany: async () => [] },
    player_awards: { count: async () => 0 },
    player_contracts: { findFirst: async () => null, findMany: async () => [] },
    clubs: { findUnique: async () => ({ id: 10n, world_id: 1n }) },
    financial_accounts: { findFirst: async () => ({ balance_cash: 500000 }) },
    facilities: { findFirst: async () => null },
    server_timeline: { findUnique: async () => ({ is_transfer_window_open: true, season_number: 1, season_day: 2 }) },
    transfer_offers: {
      findMany: async () => [],
      create: async ({ data }) => { savedPlayerOffer = data; return { id: 99n, ...data }; },
    },
  };
  const transfers = new TransfersService(playerPrisma);

  await assert.rejects(
    transfers.makeOffer(10n, { player_id: '1', proposed_wage: 1000 }),
    (err) => err.response?.code === 'PLAYER_WAGE_TOO_LOW' && err.response?.params?.minWage > 9000,
  );

  // Omitting proposed_wage fills recommendedWage dynamically (never hardcoded 1000)
  await transfers.makeOffer(10n, { player_id: '1' });
  assert.ok(savedPlayerOffer.proposed_wage > 10000, `savedPlayerOffer=${savedPlayerOffer.proposed_wage}`);

  // Staff offer check
  let savedStaffOffer = null;
  const staffPrisma = {
    staff: {
      findUnique: async () => ({
        id: 50n, world_id: 1n, ovr: 68, potential: 72, age: 45, reputation: 1000,
        staff_type: 'COACH', coaching_license: 'A', staff_contracts: [],
      }),
    },
    staff_contracts: { findMany: async () => [], findFirst: async () => null },
    staff_license_courses: { count: async () => 0 },
    club_trophies: { findMany: async () => [] },
    clubs: { findUnique: async () => ({ id: 10n, world_id: 1n }) },
    server_timeline: { findUnique: async () => ({ season_number: 1, season_day: 3 }) },
    financial_accounts: { findFirst: async () => ({ balance_cash: 500000 }) },
    staff_offers: {
      findFirst: async () => null,
      create: async ({ data }) => { savedStaffOffer = data; return { id: 77n, ...data }; },
    },
  };
  const staffTransfers = new TransfersService(staffPrisma);

  await assert.rejects(
    staffTransfers.makeStaffOffer({ staff_id: '50', club_id: '10', role_offered: 'HEAD_COACH', proposed_wage: 1800 }),
    (err) => err.response?.code === 'STAFF_WAGE_TOO_LOW' && err.response?.params?.minWage > 20000,
  );

  await staffTransfers.makeStaffOffer({ staff_id: '50', club_id: '10', role_offered: 'HEAD_COACH' });
  assert.ok(savedStaffOffer.proposed_wage > 25000, `savedStaffOffer=${savedStaffOffer.proposed_wage}`);
});

test('renewPlayerContract, renewStaffContract, and changeStaffRole enforce wage valuation and auto-adjust promotions', async () => {
  const updatedContracts = [];
  const prisma = {
    player_contracts: {
      findFirst: async () => ({ id: 1n, player_id: 1n, club_id: 10n, status: 'ACTIVE', salary: D(500), end_season_id: 2n, is_loan_contract: false }),
      findMany: async () => [{ status: 'ACTIVE', salary: D(500), clubs_player_contracts_club_idToclubs: { competitions: { tier: 1 } } }],
      update: async ({ data }) => { updatedContracts.push(data); return { id: 1n, ...data }; },
    },
    players: {
      findUnique: async () => ({
        id: 1n, ovr: 62, potential: 70, age: 23, reputation: 1000, current_club_id: 10n, squad_type: 'FIRST_TEAM',
        player_mentality: { greed: 50 }, player_positions: [], clubs_players_current_club_idToclubs: { competitions: { tier: 1 } },
      }),
    },
    player_statistics: { findMany: async () => [] },
    player_awards: { count: async () => 0 },
    staff_contracts: {
      findFirst: async ({ where } = {}) => {
        if (where?.staff_id && typeof where.staff_id === 'object' && 'not' in where.staff_id) return null;
        return {
          id: 2n, staff_id: 2n, club_id: 10n, role: 'ASSISTANT_COACH', squad_type: 'FIRST_TEAM',
          status: 'ACTIVE', salary: D(14000), end_season_id: 2n, salary_currency_id: 1n,
          staff: { world_id: 1n },
        };
      },
      findMany: async () => [{
        club_id: 10n, role: 'ASSISTANT_COACH', status: 'ACTIVE', salary: D(14000),
        start_season_id: 1n, end_season_id: 2n, clubs: { competitions: { tier: 1 } },
      }],
      update: async ({ data }) => ({ id: 2n, ...data }),
      updateMany: async () => ({ count: 1 }),
      create: async ({ data }) => ({ id: 3n, ...data }),
    },
    staff: {
      findUnique: async () => ({
        id: 2n, ovr: 63, potential: 66, age: 45, reputation: 1000, staff_type: 'COACH', coaching_license: 'B',
      }),
    },
    staff_license_courses: { count: async () => 0 },
    club_trophies: { findMany: async () => [] },
    server_timeline: { findUnique: async () => ({ season_number: 1, season_day: 3, real_date: new Date('2026-12-27T00:00:00Z') }) },
    $transaction: async (fn) => fn(prisma),
  };

  const service = new TransfersService(prisma);

  await assert.rejects(
    service.renewPlayerContract(1n, { additional_seasons: 2, proposed_wage: 1000, club_id: '10' }),
    (err) => err.response?.code === 'PLAYER_WAGE_TOO_LOW',
  );
  const okPlayerRenew = await service.renewPlayerContract(1n, { additional_seasons: 2, proposed_wage: 12000, club_id: '10' });
  assert.equal(okPlayerRenew.contract.salary, 12000);

  await assert.rejects(
    service.renewStaffContract(2n, { additional_seasons: 2, proposed_wage: 2000, club_id: '10' }),
    (err) => err.response?.code === 'STAFF_WAGE_TOO_LOW',
  );
  const okStaffRenew = await service.renewStaffContract(2n, { additional_seasons: 2, proposed_wage: 15000, club_id: '10' });
  assert.equal(okStaffRenew.contract.salary, 15000);

  // Promoting ASSISTANT_COACH (14k) to HEAD_COACH without explicit wage auto-adjusts to HEAD_COACH recommended wage (> 22k)
  const promoted = await service.changeStaffRole(2n, { role: 'HEAD_COACH', club_id: '10' });
  assert.ok(promoted.contract.salary > 22000, `promotedSalary=${promoted.contract.salary}`);
});

test('FreeAgentTransfersService rejects free-agent player and staff offers below minAcceptableWage', async () => {
  const playerOfferStatuses = new Map([[1n, 'PENDING']]);
  const staffOfferStatuses = new Map([[2n, 'PENDING']]);
  let createdPlayerContracts = 0;
  let createdStaffContracts = 0;

  const tx = {
    $queryRaw: async () => [],
    server_timeline: {
      findUnique: async () => ({
        world_id: 1n, season_id: 1n, season_number: 1, season_day: 2,
        real_date: new Date('2026-12-27T00:00:00Z'), is_transfer_window_open: true, is_paused: false,
      }),
    },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    players: {
      findMany: async () => [{ id: 10n }],
      findUnique: async () => ({
        id: 10n, world_id: 1n, first_name: 'Star', last_name: 'Free', age: 25, ovr: 66, potential: 70,
        reputation: 1000, current_club_id: null, squad_type: 'FIRST_TEAM',
        player_mentality: { greed: 50 }, player_positions: [], clubs_players_current_club_idToclubs: null,
      }),
    },
    player_statistics: { findMany: async () => [] },
    player_awards: { count: async () => 0 },
    player_contracts: {
      findFirst: async () => null,
      findMany: async () => [],
      create: async () => { createdPlayerContracts++; },
    },
    transfer_offers: {
      findMany: async () => [{ id: 1n, player_id: 10n, from_club_id: 100n, to_club_id: null, proposed_wage: D(1000), status: 'PENDING' }],
      updateMany: async ({ where, data }) => {
        for (const id of where.id?.in || [where.id]) {
          if (playerOfferStatuses.get(id) === 'PENDING') playerOfferStatuses.set(id, data.status);
        }
        return { count: 1 };
      },
    },
    staff: {
      findMany: async () => [{ id: 20n }],
      findUnique: async () => ({
        id: 20n, world_id: 1n, ovr: 70, potential: 72, age: 46, reputation: 1000,
        staff_type: 'COACH', coaching_license: 'PRO',
      }),
    },
    staff_contracts: {
      findFirst: async () => null,
      findMany: async () => [],
      create: async () => { createdStaffContracts++; },
    },
    staff_license_courses: { count: async () => 0 },
    club_trophies: { findMany: async () => [] },
    staff_offers: {
      findMany: async () => [{ id: 2n, staff_id: 20n, club_id: 100n, current_club_id: null, role_offered: 'HEAD_COACH', proposed_wage: D(1800), signing_bonus: D(0), status: 'PENDING' }],
      updateMany: async ({ where, data }) => {
        for (const id of where.id?.in || [where.id]) {
          if (staffOfferStatuses.get(id) === 'PENDING') staffOfferStatuses.set(id, data.status);
        }
        return { count: 1 };
      },
    },
  };

  const service = new FreeAgentTransfersService({});
  await service.settleDay(tx, 1n);

  assert.equal(createdPlayerContracts, 0, 'lowball player offer must not sign');
  assert.equal(playerOfferStatuses.get(1n), 'REJECTED');
  assert.equal(createdStaffContracts, 0, 'lowball staff offer must not sign');
  assert.equal(staffOfferStatuses.get(2n), 'REJECTED');
});
