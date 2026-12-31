const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { Prisma } = require('@prisma/client');
const { TransfersService } = require('../dist/modules/transfers/transfers.service');
const {
  FREE_AGENT_SETTLE_CRON,
  FreeAgentTransfersService,
} = require('../dist/modules/transfers/free-agent-transfers.service');
const { GameWorldService } = require('../dist/modules/game-world/game-world.service');
const D = value => new Prisma.Decimal(value);

test('FREE_AGENT_SETTLE_CRON runs daily at 23:30 UTC end of day', () => {
  assert.equal(FREE_AGENT_SETTLE_CRON, '0 30 23 * * *');
});

function fixture() {
  let state = {
    timeline: { world_id: 9n, season_id: 70n, season_number: 3, season_day: 2, real_date: new Date('2026-12-13'), is_transfer_window_open: true },
    players: [{ id: 1n, world_id: 9n, current_club_id: null, first_name: 'Free', last_name: 'Player' }],
    staff: [{ id: 2n, world_id: 9n }],
    clubs: [{ id: 10n, world_id: 9n, reputation: 1000 }, { id: 20n, world_id: 9n, reputation: 9000 }, { id: 30n, world_id: 8n, reputation: 10000 }],
    transfer_offers: [], staff_offers: [], player_contracts: [], staff_contracts: [],
    transfers: [], player_club_history: [], player_statistics: [], club_news: [], financial_transactions: [],
    financial_accounts: [{ id: 1n, club_id: 10n, balance_cash: D(1000) }, { id: 2n, club_id: 20n, balance_cash: D(1000) }],
  };
  const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => {
    if (key.startsWith('clubs_')) return matches(state.clubs.find(club => club.id === (row.from_club_id ?? row.club_id)), value);
    if (key === 'transfer_offers' || key === 'staff_offers') {
      const fk = key === 'transfer_offers' ? 'player_id' : 'staff_id';
      return state[key].some(offer => offer[fk] === row.id && matches(offer, value.some));
    }
    if (key === 'staff_contracts') return !state.staff_contracts.some(contract => contract.staff_id === row.id && matches(contract, value.none));
    if (value && typeof value === 'object' && !(value instanceof Date) && !Prisma.Decimal.isDecimal(value)) {
      if ('not' in value) return row[key] !== value.not;
      if ('gt' in value) return Number(row[key]) > Number(value.gt);
      if ('gte' in value) return Number(row[key]) >= Number(value.gte);
    }
    return row[key] === value;
  });
  const locks = [];
  const tx = {
    $queryRaw: async strings => { locks.push(strings.join('?')); return []; },
    server_timeline: { findUnique: async ({ where }) => where.world_id === state.timeline.world_id ? state.timeline : null },
    currencies: { findFirst: async () => ({ id: 5n }) },
    player_status: { upsert: async () => ({}) },
  };
  for (const model of Object.keys(state).filter(key => Array.isArray(state[key]))) {
    tx[model] = {
      findUnique: async ({ where }) => state[model].find(row => matches(row, where)),
      findFirst: async ({ where }) => state[model].find(row => matches(row, where)),
      findMany: async ({ where, orderBy }) => {
        const rows = state[model].filter(row => matches(row, where));
        if (model.endsWith('_offers')) {
          assert.equal(orderBy[0].proposed_wage, 'desc');
          assert.equal(Object.values(orderBy[1])[0].reputation, 'desc');
          rows.sort((a, b) => Number(b.proposed_wage) - Number(a.proposed_wage)
            || state.clubs.find(c => c.id === (b.from_club_id ?? b.club_id)).reputation - state.clubs.find(c => c.id === (a.from_club_id ?? a.club_id)).reputation
            || a.created_at - b.created_at || Number(a.id - b.id));
        }
        return rows;
      },
      create: async ({ data }) => {
        if (model === 'club_news' && state.failNews) throw new Error('news failed');
        const row = { id: BigInt(state[model].length + 1), ...data };
        state[model].push(row); return row;
      },
      update: async ({ where, data }) => Object.assign(state[model].find(row => matches(row, where)), data),
      updateMany: async ({ where, data }) => {
        const rows = state[model].filter(row => matches(row, where));
        for (const row of rows) for (const [key, value] of Object.entries(data)) {
          row[key] = value && typeof value === 'object' && 'decrement' in value ? D(row[key]).minus(value.decrement) : value;
        }
        return { count: rows.length };
      },
    };
  }
  const prisma = { $transaction: async work => {
    const snapshot = Object.fromEntries(Object.entries(state).map(([key, value]) => [key, Array.isArray(value) ? value.map(row => ({ ...row })) : value]));
    try { return await work(tx); } catch (error) { state = snapshot; throw error; }
  } };
  const service = new FreeAgentTransfersService(new TransfersService(prisma));
  function offer(kind, id, club, wage, extra = {}) {
    const common = { id: BigInt(id), proposed_wage: D(wage), status: 'PENDING', contract_years: 2, created_at: new Date('2026-12-13'), ...extra };
    if (kind === 'player') state.transfer_offers.push({ player_id: 1n, from_club_id: BigInt(club), to_club_id: null, is_loan: false, transfer_type: 'DOMESTIC', ...common });
    else state.staff_offers.push({ staff_id: 2n, club_id: BigInt(club), current_club_id: null, role_offered: 'SCOUT', signing_bonus: D(0), ...common });
  }
  return { get state() { return state; }, tx, locks, offer, run: () => prisma.$transaction(tx => service.settleDay(tx, 9n)) };
}

for (const kind of ['player', 'staff']) {
  for (const [label, wage1, wage2, winner] of [['salary first', 2000, 1000, 10n], ['club reputation on equal salary', 1000, 1000, 20n]]) {
    test(`${kind}: ${label}, rejects competitors and never signs twice`, async () => {
      const f = fixture();
      f.offer(kind, 1, 10, wage1); f.offer(kind, 2, 20, wage2);
      await f.run(); await f.run();
      const contracts = f.state[kind === 'player' ? 'player_contracts' : 'staff_contracts'];
      assert.equal(contracts.length, 1); assert.equal(contracts[0].club_id, winner);
      assert.equal(Number(contracts[0].salary), Math.max(wage1, wage2));
      assert.equal(contracts[0].salary_currency_id, 5n);
      assert.equal(contracts[0].start_season_day, 2);
      assert.equal(contracts[0].end_date.toISOString().slice(0, 10), '2027-03-29');
      const offers = f.state[kind === 'player' ? 'transfer_offers' : 'staff_offers'];
      assert.equal(offers.filter(o => o.status === 'ACCEPTED').length, 1);
      assert.equal(offers.filter(o => o.status === 'REJECTED').length, 1);
      if (kind === 'player') {
        assert.equal(f.state.players[0].current_club_id, winner);
        assert.equal(f.state.transfers[0].from_club_id, null);
        assert.equal(f.state.transfers[0].transfer_fee, 0);
        assert.equal(f.state.transfers[0].season_id, 70n);
        assert.equal(f.state.player_club_history.length, 1);
        assert.equal(f.state.player_statistics.length, 1);
      }
    });
  }
  test(`${kind}: ignores cancelled, loan/owned and foreign-world offers`, async () => {
    const f = fixture();
    f.offer(kind, 1, 30, 5000);
    f.offer(kind, 2, 20, 4000, { status: 'CANCELLED' });
    f.offer(kind, 3, 20, 3000, kind === 'player' ? { to_club_id: 10n } : { current_club_id: 10n });
    if (kind === 'player') f.offer(kind, 4, 20, 2500, { is_loan: true });
    f.offer(kind, 5, 10, 1000);
    await f.run();
    assert.equal(f.state[kind === 'player' ? 'player_contracts' : 'staff_contracts'][0].club_id, 10n);
  });
}

test('no offers, paused world and already employed people are untouched; closed window blocks players but still settles free-agent staff daily', async () => {
  for (const setup of [() => {}, f => { f.state.timeline.is_paused = true; }, f => {
    f.state.players[0].current_club_id = 10n;
    f.state.staff_contracts.push({ staff_id: 2n, club_id: 10n, status: 'ACTIVE' });
  }]) {
    const f = fixture(); setup(f);
    if (f.state.timeline.is_paused || f.state.players[0].current_club_id) {
      f.offer('player', 1, 20, 1000); f.offer('staff', 2, 20, 1000);
    }
    await f.run();
    assert.equal(f.state.player_contracts.length, 0);
    assert.equal(f.state.staff_contracts.filter(c => c.club_id === 20n).length, 0);
  }

  // Closed player transfer window: free-agent player stays unsigned, free-agent staff still settles daily.
  const closed = fixture();
  closed.state.timeline.is_transfer_window_open = false;
  closed.offer('player', 1, 20, 1000);
  closed.offer('staff', 2, 20, 1000);
  await closed.run();
  assert.equal(closed.state.player_contracts.length, 0);
  assert.equal(closed.state.staff_contracts.length, 1);
  assert.equal(closed.state.staff_contracts[0].club_id, 20n);
});

test('staff signing bonus is paid once; unaffordable offer gives way to the next offer', async () => {
  const f = fixture();
  f.offer('staff', 1, 20, 3000, { signing_bonus: D(2000) });
  f.offer('staff', 2, 10, 2000, { signing_bonus: D(500) });
  await f.run(); await f.run();
  assert.equal(f.state.staff_contracts[0].club_id, 10n);
  assert.equal(Number(f.state.financial_accounts[0].balance_cash), 500);
  assert.equal(f.state.financial_transactions.length, 1);
  assert.equal(Number(f.state.financial_transactions[0].amount), 500);
});

for (const kind of ['player', 'staff']) test(`${kind}: complete ties prefer the earlier offer, then the smaller ID`, async () => {
  const f = fixture(); f.state.clubs[1].reputation = 1000;
  f.offer(kind, 3, 20, 1000, { created_at: new Date('2026-12-13T01:00:00Z') });
  f.offer(kind, 2, 20, 1000); f.offer(kind, 1, 10, 1000);
  await f.run();
  assert.equal(f.state[kind === 'player' ? 'player_contracts' : 'staff_contracts'][0].club_id, 10n);
});

test('a failed signing rolls back offers, contracts, ownership and history', async () => {
  const f = fixture(); f.offer('player', 1, 10, 1000); f.state.failNews = true;
  await assert.rejects(f.run(), /news failed/);
  assert.equal(f.state.players[0].current_club_id, null);
  assert.equal(f.state.transfer_offers[0].status, 'PENDING');
  for (const key of ['player_contracts', 'transfers', 'player_club_history', 'player_statistics']) assert.equal(f.state[key].length, 0);
  f.state.failNews = false; await f.run(); assert.equal(f.state.player_contracts.length, 1);
});

for (const day of [1, 2, 18, 19]) test(`day ${day} settles before the timeline advances or offers are cancelled`, async () => {
  const season = { id: 70n, world_id: 9n, season_number: 3, current_day: day, total_days: 36, status: 'ACTIVE' };
  const events = [];
  const tx = {
    seasons: { findUnique: async () => season, updateMany: async () => { season.current_day++; return { count: 1 }; } },
    $executeRaw: async () => events.push('timeline'), $queryRaw: async () => [],
  };
  const prisma = {
    seasons: { findFirst: async () => ({ ...season }) }, $transaction: work => work(tx), $executeRaw: async () => 1,
    transfer_offers: { updateMany: async ({ where }) => { assert.equal(where.players.world_id, 9n); events.push('cancel'); } },
    staff_offers: { updateMany: async ({ where }) => { assert.equal(where.staff.world_id, 9n); events.push('cancelStaff'); } },
  };
  const competitions = { progressKnockoutStages: async () => ({ progressedCount: 0 }), checkAndAwardCompletedCompetitions: async () => ({ awardedCount: 0 }) };
  const freeAgents = { settleDay: async (client, world) => { assert.equal(client, tx); assert.equal(world, 9n); events.push('settle'); } };
  const licenses = { processDue: async world => { assert.equal(world, 9n); events.push('licenses'); } };
  const result = await new GameWorldService(prisma, competitions, freeAgents, licenses).advanceDay(9n);
  assert.equal(result.current_day, day + 1);
  assert.deepEqual(events.slice(0, 2), ['settle', 'timeline']);
  assert.equal(events.includes('cancel'), day === 2 || day === 19);
  assert.equal(events.includes('cancelStaff'), false, 'closing player transfer window must not cancel staff offers');
  assert.equal(events.at(-1), 'licenses');
});

test('player free-agent offers have no seller or transfer fee and reject loans', async () => {
  let saved;
  const prisma = {
    players: { findUnique: async () => ({ id: 1n, world_id: 9n, current_club_id: null, market_value: 999999 }) },
    player_contracts: { findFirst: async () => null },
    clubs: { findUnique: async () => ({ world_id: 9n }) },
    financial_accounts: { findFirst: async () => ({ balance_cash: 0 }) },
    server_timeline: { findUnique: async () => ({ is_transfer_window_open: true }) },
    transfer_offers: { create: async ({ data }) => { saved = data; return { ...data, id: 1n }; } },
  };
  const service = new TransfersService(prisma);
  await service.makeOffer(10n, { player_id: '1', to_club_id: '20', offer_amount: 999999, proposed_wage: 2000 });
  assert.equal(saved.to_club_id, null); assert.equal(saved.offer_amount, 0); assert.equal(saved.proposed_wage, 2000);
  await assert.rejects(service.makeOffer(10n, { player_id: '1', is_loan: true }), /Không thể mượn/);
});
