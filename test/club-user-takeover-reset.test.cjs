const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { ClubsService } = require('../dist/modules/clubs/clubs.service');

function buildMockTx({ club, hasFinancialAccount = true }) {
  const calls = {
    clubUpdateData: null,
    deletedSponsorshipsFor: null,
    deletedTransactionsFor: null,
    cancelledTransferOffersFor: null,
    cancelledStaffOffersFor: null,
    updatedAccountData: null,
    createdAccountData: null,
  };

  const tx = {
    $queryRaw: async () => [],
    clubs: {
      findFirst: async () => null,
      findUnique: async () => club,
      findMany: async () => [{ id: club.id, name: club.name }],
      updateMany: async ({ data }) => {
        calls.clubUpdateData = data;
        return { count: 1 };
      },
    },
    club_sponsorships: {
      deleteMany: async ({ where }) => {
        calls.deletedSponsorshipsFor = where.club_id;
        return { count: 2 };
      },
    },
    financial_transactions: {
      deleteMany: async ({ where }) => {
        calls.deletedTransactionsFor = where.club_id;
        return { count: 5 };
      },
    },
    transfer_offers: {
      updateMany: async ({ where, data }) => {
        if (where.status === 'PENDING' && data.status === 'CANCELLED') {
          calls.cancelledTransferOffersFor = where.from_club_id;
        }
        return { count: 4 };
      },
    },
    staff_offers: {
      updateMany: async ({ where, data }) => {
        if (where.status === 'PENDING' && data.status === 'CANCELLED') {
          calls.cancelledStaffOffersFor = where.club_id;
        }
        return { count: 2 };
      },
    },
    financial_accounts: {
      findFirst: async () => (hasFinancialAccount ? { id: 99n } : null),
      updateMany: async ({ data }) => {
        calls.updatedAccountData = data;
        return { count: 1 };
      },
      create: async ({ data }) => {
        calls.createdAccountData = data;
        return { id: 100n, ...data };
      },
    },
  };

  return { tx, calls };
}

test('claimClub allows taking over an ELITE AI club and resets profile, sponsorships, transactions, cash=40M, gold=100', async () => {
  const club = {
    id: 500n,
    world_id: 1n,
    name: 'Elite FC',
    owner_user_id: null,
    ai_profile: 'ELITE',
    competitions: { tier: 1 },
    financial_accounts: [{ id: 99n, balance_cash: 350_000_000, balance_gold: 500 }],
  };
  const { tx, calls } = buildMockTx({ club, hasFinancialAccount: true });
  const prisma = {
    $transaction: async (fn) => fn(tx),
  };
  const service = new ClubsService(prisma, {});
  service.getClubById = async () => ({ id: '500', name: 'Elite FC' });

  const res = await service.claimClub(10n, 500n, true);
  assert.equal(res.club.id, '500');
  assert.deepEqual(calls.clubUpdateData, { owner_user_id: 10n, ai_profile: 'STANDARD' });
  assert.equal(calls.deletedSponsorshipsFor, 500n);
  assert.equal(calls.deletedTransactionsFor, 500n);
  assert.equal(calls.cancelledTransferOffersFor, 500n);
  assert.equal(calls.cancelledStaffOffersFor, 500n);
  assert.deepEqual(calls.updatedAccountData, {
    balance_cash: 40_000_000,
    balance_gold: 100,
    status: 'ACTIVE',
  });
  assert.equal(calls.createdAccountData, null);
});

test('claimRandomStarterClub resets STANDARD AI club without existing financial account to 40M cash and 100 gold', async () => {
  const club = {
    id: 700n,
    world_id: 1n,
    name: 'Starter Town',
    owner_user_id: null,
    ai_profile: 'STANDARD',
    competitions: { tier: 4 },
  };
  const { tx, calls } = buildMockTx({ club, hasFinancialAccount: false });
  const prisma = {
    countries: { findUnique: async () => ({ id: 1n, name: 'France' }) },
    $transaction: async (fn) => fn(tx),
  };
  const service = new ClubsService(prisma, {});
  service.getClubById = async () => ({ id: '700', name: 'Starter Town' });

  const res = await service.claimRandomStarterClub(20n, '1', 4, 1n);
  assert.equal(res.club.id, '700');
  assert.deepEqual(calls.clubUpdateData, { owner_user_id: 20n, ai_profile: 'STANDARD' });
  assert.equal(calls.deletedSponsorshipsFor, 700n);
  assert.equal(calls.deletedTransactionsFor, 700n);
  assert.equal(calls.updatedAccountData, null);
  assert.deepEqual(calls.createdAccountData, {
    club_id: 700n,
    balance_cash: 40_000_000,
    balance_gold: 100,
    status: 'ACTIVE',
  });
});
