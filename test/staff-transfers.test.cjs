const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { Prisma } = require('@prisma/client');
const { TransfersService } = require('../dist/modules/transfers/transfers.service');
const { FreeAgentTransfersService } = require('../dist/modules/transfers/free-agent-transfers.service');

const D = value => new Prisma.Decimal(value);

test('makeStaffOffer works outside the player transfer window for free-agent staff and strips compensation_fee', async () => {
  let createdOffer = null;
  const prisma = {
    staff: { findUnique: async () => ({ id: 50n, world_id: 1n, staff_type: 'COACH', reputation: 5000, staff_contracts: [] }) },
    clubs: { findUnique: async () => ({ world_id: 1n }) },
    server_timeline: { findUnique: async () => ({ world_id: 1n, is_transfer_window_open: false, season_number: 2, season_day: 11 }) },
    financial_accounts: { findFirst: async () => ({ id: 1n, club_id: 10n, balance_cash: D(200000) }) },
    staff_contracts: { findFirst: async () => null },
    staff_offers: {
      findFirst: async () => null,
      create: async ({ data }) => { createdOffer = { id: 99n, ...data }; return createdOffer; },
    },
  };

  const service = new TransfersService(prisma);
  const res = await service.makeStaffOffer({
    staff_id: '50',
    club_id: '10',
    role_offered: 'HEAD_COACH',
    proposed_wage: 12000,
    contract_years: 3,
    signing_bonus: 50000,
    compensation_fee: 300000,
  });

  assert.equal(createdOffer.current_club_id, null);
  assert.equal(createdOffer.compensation_fee, 0);
  assert.equal(createdOffer.signing_bonus, 50000);
  assert.equal(res.offer.compensation_fee, 0);
});

test('makeStaffOffer persists compensation_fee for employed staff and validates buyer cash for compensation + signing bonus', async () => {
  let savedData = null;
  const makePrisma = (balance) => ({
    staff: {
      findUnique: async () => ({
        id: 50n, world_id: 1n, staff_type: 'COACH', reputation: 5000,
        staff_contracts: [{ id: 7n, club_id: 20n, status: 'ACTIVE' }],
      }),
    },
    clubs: { findUnique: async () => ({ world_id: 1n }) },
    server_timeline: { findUnique: async () => ({ world_id: 1n, is_transfer_window_open: false, season_number: 2, season_day: 12 }) },
    financial_accounts: { findFirst: async () => ({ id: 1n, club_id: 10n, balance_cash: D(balance) }) },
    staff_contracts: { findFirst: async () => null },
    staff_offers: {
      findFirst: async () => null,
      create: async ({ data }) => { savedData = { id: 101n, ...data }; return savedData; },
    },
  });

  // Insufficient cash for compensation (200k) + signing bonus (50k) = 250k
  await assert.rejects(
    new TransfersService(makePrisma(200000)).makeStaffOffer({
      staff_id: '50', club_id: '10', role_offered: 'ASSISTANT_COACH',
      proposed_wage: 8000, contract_years: 2, signing_bonus: 50000, compensation_fee: 200000,
    }),
    error => {
      const res = error.getResponse();
      return res.code === 'STAFF_INSUFFICIENT_BUDGET' && res.params.required === 250000 && res.params.balance === 200000;
    },
  );

  // Sufficient cash succeeds even while transfer window is closed
  const ok = await new TransfersService(makePrisma(300000)).makeStaffOffer({
    staff_id: '50', club_id: '10', role_offered: 'ASSISTANT_COACH',
    proposed_wage: 8000, contract_years: 2, signing_bonus: 50000, compensation_fee: 200000,
  });
  assert.equal(savedData.current_club_id, 20n);
  assert.equal(savedData.compensation_fee, 200000);
  assert.equal(ok.offer.compensation_fee, 200000);
});

function createRespondStaffFixture({ buyerCash = 500000, sellerCash = 100000, compensation = 200000, bonus = 50000, role = 'HEAD_COACH_YOUTH', buyerSlotOccupied = false } = {}) {
  const state = {
    staff: [{ id: 50n, world_id: 1n, name: 'Coach Nguyen', photo_url: null }],
    clubs: [
      { id: 10n, world_id: 1n, name: 'Buyer FC' },
      { id: 20n, world_id: 1n, name: 'Seller FC' },
    ],
    financial_accounts: [
      { id: 1n, club_id: 10n, balance_cash: D(buyerCash) },
      { id: 2n, club_id: 20n, balance_cash: D(sellerCash) },
    ],
    staff_contracts: [
      { id: 1n, staff_id: 50n, club_id: 20n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', salary: D(10000), status: 'ACTIVE' },
      ...(buyerSlotOccupied ? [{ id: 2n, staff_id: 88n, club_id: 10n, role, squad_type: 'YOUTH_U21', salary: D(7000), status: 'ACTIVE' }] : []),
    ],
    staff_offers: [
      {
        id: 100n, staff_id: 50n, club_id: 10n, current_club_id: 20n,
        role_offered: role, proposed_wage: D(15000), contract_years: 3,
        signing_bonus: D(bonus), compensation_fee: D(compensation), status: 'PENDING',
      },
      {
        id: 101n, staff_id: 50n, club_id: 30n, current_club_id: 20n,
        role_offered: 'ASSISTANT_COACH', proposed_wage: D(12000), contract_years: 2,
        signing_bonus: D(0), compensation_fee: D(100000), status: 'PENDING',
      },
    ],
    financial_transactions: [],
    club_news: [],
  };

  const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && !(value instanceof Date) && !Prisma.Decimal.isDecimal(value)) {
      if ('not' in value) return row[key] !== value.not;
      if ('gte' in value) return Number(row[key]) >= Number(value.gte);
    }
    return row[key] === value;
  });

  const attachOfferRelations = (offer) => {
    if (!offer) return null;
    return {
      ...offer,
      staff: state.staff.find(s => s.id === offer.staff_id),
      clubs_staff_offers_club_idToclubs: {
        ...state.clubs.find(c => c.id === offer.club_id),
        financial_accounts: state.financial_accounts.filter(a => a.club_id === offer.club_id),
      },
      clubs_staff_offers_current_club_idToclubs: {
        ...state.clubs.find(c => c.id === offer.current_club_id),
        financial_accounts: state.financial_accounts.filter(a => a.club_id === offer.current_club_id),
      },
    };
  };

  const tx = {
    $queryRaw: async () => [],
    server_timeline: {
      findUnique: async () => ({ world_id: 1n, season_id: 5n, season_number: 2, season_day: 14, real_date: new Date('2026-12-20Z'), is_transfer_window_open: false }),
    },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    staff_offers: {
      findUnique: async ({ where, include }) => {
        const row = state.staff_offers.find(o => matches(o, where)) || null;
        return include ? attachOfferRelations(row) : row;
      },
      update: async ({ where, data }) => Object.assign(state.staff_offers.find(o => matches(o, where)), data),
      updateMany: async ({ where, data }) => {
        const rows = state.staff_offers.filter(o => matches(o, where));
        rows.forEach(r => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    staff_contracts: {
      findFirst: async ({ where }) => state.staff_contracts.find(c => matches(c, where)) || null,
      updateMany: async ({ where, data }) => {
        const rows = state.staff_contracts.filter(c => matches(c, where));
        rows.forEach(r => Object.assign(r, data));
        return { count: rows.length };
      },
      create: async ({ data }) => {
        const row = { id: BigInt(state.staff_contracts.length + 1), ...data };
        state.staff_contracts.push(row);
        return row;
      },
    },
    financial_accounts: {
      findFirst: async ({ where }) => state.financial_accounts.find(a => matches(a, where)) || null,
      update: async ({ where, data }) => {
        const row = state.financial_accounts.find(a => matches(a, where));
        if (data.balance_cash?.increment !== undefined) row.balance_cash = D(row.balance_cash).plus(data.balance_cash.increment);
        if (data.balance_cash?.decrement !== undefined) row.balance_cash = D(row.balance_cash).minus(data.balance_cash.decrement);
        return row;
      },
      updateMany: async ({ where, data }) => {
        const rows = state.financial_accounts.filter(a => matches(a, where));
        for (const row of rows) {
          if (data.balance_cash?.decrement !== undefined) row.balance_cash = D(row.balance_cash).minus(data.balance_cash.decrement);
        }
        return { count: rows.length };
      },
    },
    financial_transactions: {
      create: async ({ data }) => { state.financial_transactions.push(data); return data; },
    },
    club_news: {
      create: async ({ data }) => { state.club_news.push(data); return data; },
    },
  };

  const prisma = { ...tx, $transaction: async work => work(tx) };
  return { state, service: new TransfersService(prisma) };
}

test('respondStaffOffer ACCEPTED transfers compensation from buyer to seller, charges signing bonus, moves contract, and writes ledger + news', async () => {
  const { state, service } = createRespondStaffFixture({ buyerCash: 500000, sellerCash: 100000, compensation: 200000, bonus: 50000, role: 'HEAD_COACH_YOUTH' });
  const res = await service.respondStaffOffer(100n, 20n, 'ACCEPTED');
  assert.equal(res.success, true);

  // Buyer paid 200k compensation + 50k signing bonus = 250k -> 500k - 250k = 250k
  assert.equal(Number(state.financial_accounts.find(a => a.club_id === 10n).balance_cash), 250000);
  // Seller received 200k compensation -> 100k + 200k = 300k
  assert.equal(Number(state.financial_accounts.find(a => a.club_id === 20n).balance_cash), 300000);

  // Ledger recorded buyer compensation EXPENSE, seller compensation INCOME, buyer signing bonus EXPENSE
  assert.equal(state.financial_transactions.length, 3);
  assert.equal(state.financial_transactions.filter(t => t.club_id === 10n && t.category === 'TRANSFER_FEE' && t.type === 'EXPENSE')[0].amount, 200000);
  assert.equal(state.financial_transactions.filter(t => t.club_id === 20n && t.category === 'TRANSFER_FEE' && t.type === 'INCOME')[0].amount, 200000);
  assert.equal(state.financial_transactions.filter(t => t.club_id === 10n && t.category === 'SIGNING_BONUS' && t.type === 'EXPENSE')[0].amount, 50000);

  // Old contract terminated, new contract active at buyer with YOUTH_U21 squad_type
  assert.equal(state.staff_contracts[0].status, 'TERMINATED');
  const newContract = state.staff_contracts.find(c => c.club_id === 10n && c.status === 'ACTIVE');
  assert.ok(newContract);
  assert.equal(newContract.role, 'HEAD_COACH_YOUTH');
  assert.equal(newContract.squad_type, 'YOUTH_U21');
  assert.equal(Number(newContract.salary), 15000);

  // Competing pending offer rejected & club news written for both clubs
  assert.equal(state.staff_offers.find(o => o.id === 100n).status, 'ACCEPTED');
  assert.equal(state.staff_offers.find(o => o.id === 101n).status, 'REJECTED');
  assert.equal(state.club_news.length, 2);
});

test('respondStaffOffer REJECTED updates status without touching cash or contracts, and ACCEPTED rejects insufficient buyer cash or occupied slot', async () => {
  const rejected = createRespondStaffFixture();
  await rejected.service.respondStaffOffer(100n, 20n, 'REJECTED');
  assert.equal(rejected.state.staff_offers[0].status, 'REJECTED');
  assert.equal(Number(rejected.state.financial_accounts[0].balance_cash), 500000);
  assert.equal(rejected.state.staff_contracts[0].status, 'ACTIVE');

  const broke = createRespondStaffFixture({ buyerCash: 100000, compensation: 200000, bonus: 50000 });
  await assert.rejects(
    broke.service.respondStaffOffer(100n, 20n, 'ACCEPTED'),
    error => error.getResponse().code === 'STAFF_INSUFFICIENT_BUDGET' && error.getResponse().params.otherClub === 1,
  );

  const occupied = createRespondStaffFixture({ buyerSlotOccupied: true, role: 'HEAD_COACH_YOUTH' });
  await assert.rejects(
    occupied.service.respondStaffOffer(100n, 20n, 'ACCEPTED'),
    error => error.getResponse().code === 'STAFF_ROLE_SLOT_OCCUPIED',
  );

  // Non-owning club cannot respond
  await assert.rejects(rejected.service.respondStaffOffer(101n, 10n, 'ACCEPTED'), /không có quyền/);
});

test('FreeAgentTransfersService settles youth coach free agent daily outside transfer window with YOUTH_U21 squad_type', async () => {
  const contracts = [];
  const offers = [{
    id: 1n, staff_id: 77n, club_id: 10n, current_club_id: null,
    role_offered: 'HEAD_COACH_YOUTH', proposed_wage: D(9000), contract_years: 2,
    signing_bonus: D(0), status: 'PENDING', created_at: new Date('2026-12-20Z'),
  }];
  const tx = {
    $queryRaw: async () => [],
    server_timeline: { findUnique: async () => ({ world_id: 1n, season_id: 5n, season_number: 2, season_day: 10, real_date: new Date('2026-12-20Z'), is_transfer_window_open: false, is_paused: false }) },
    currencies: { findFirst: async () => ({ id: 1n }) },
    players: { findMany: async () => [] },
    staff: { findMany: async () => [{ id: 77n }] },
    staff_contracts: {
      findFirst: async () => null,
      updateMany: async () => ({ count: 0 }),
      create: async ({ data }) => { contracts.push(data); return data; },
    },
    staff_offers: {
      findMany: async () => offers,
      updateMany: async ({ where, data }) => {
        if (where.staff) return { count: 0 };
        const rows = offers.filter(o => (where.id === undefined || o.id === where.id) && o.status === where.status);
        rows.forEach(r => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    financial_accounts: { findFirst: async () => ({ id: 1n, balance_cash: D(100000) }) },
  };
  await new FreeAgentTransfersService(new TransfersService(tx)).settleDay(tx, 1n);
  assert.equal(contracts.length, 1);
  assert.equal(contracts[0].squad_type, 'YOUTH_U21');
  assert.equal(contracts[0].role, 'HEAD_COACH_YOUTH');
});
