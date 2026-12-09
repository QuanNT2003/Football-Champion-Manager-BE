const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { PlayerEditService } = require('../dist/modules/players/player-edit.service');
const { EditPlayerDto } = require('../dist/modules/players/dto/edit-player.dto');
const { validate } = require('class-validator');

function fixture() {
  let state = {
    gold: 500, cash: 123456, account: true, ledger: [], failLedger: false, failPlayer: false,
    players: [
      [1n, 'FIRST_TEAM', 7, 1n], [2n, 'FIRST_TEAM', 9, 1n],
      [3n, 'YOUTH_U21', 9, 1n], [4n, 'YOUTH_U19', 5, 1n],
      [5n, 'YOUTH_U21', 11, 1n], [6n, 'FIRST_TEAM', 9, 2n], [7n, 'RESERVES', 9, 1n],
    ].map(([id, squad_type, squad_number, current_club_id]) => ({
      id, squad_type, squad_number, current_club_id, first_name: 'Player', last_name: String(id),
      preferred_foot: 'RIGHT', height: 180, weight: 75,
    })),
  };
  const locks = [];
  let tail = Promise.resolve();
  const db = {
    clubs: { findUnique: async ({ where }) => where.id === 1n ? { owner_user_id: 100n, world_id: 9n } : null },
    seasons: { findFirst: async () => ({ id: 20n, current_day: 8 }) },
    players: {
      findUnique: async ({ where }) => structuredClone(state.players.find(player => player.id === where.id) ?? null),
      findMany: async ({ where }) => structuredClone(state.players.filter(player => player.current_club_id === where.current_club_id && where.squad_type.in.includes(player.squad_type))),
      update: async ({ where, data }) => {
        if (state.failPlayer && where.id === 1n) throw new Error('player write failed');
        const player = state.players.find(player => player.id === where.id);
        Object.assign(player, data); return structuredClone(player);
      },
    },
    financial_accounts: {
      findFirst: async ({ where }) => state.account && where.club_id === 1n ? { id: 10n, club_id: 1n, balance_gold: state.gold, balance_cash: state.cash } : null,
      updateMany: async ({ where, data }) => {
        if (!state.account || state.gold < where.balance_gold.gte) return { count: 0 };
        state.gold -= data.balance_gold.decrement; return { count: 1 };
      },
    },
    financial_transactions: { create: async ({ data }) => {
      if (state.failLedger) throw new Error('ledger write failed');
      state.ledger.push(data); return data;
    } },
    $queryRaw: async (strings, ...values) => {
      const sql = strings.join('?'); locks.push(sql);
      assert.match(sql, /FOR UPDATE/);
      if (sql.includes('FROM clubs')) return values[0] === 1n && values[1] === 100n ? [{ id: 1n }] : [];
      if (sql.includes('SELECT * FROM players')) return structuredClone(state.players.filter(player => player.id === values[0]));
      if (sql.includes('SELECT id, squad_number')) {
        const [club, group, excluded, number] = values;
        return structuredClone(state.players.filter(player => player.current_club_id === club && group.values.includes(player.squad_type) && player.id !== excluded && player.squad_number === number));
      }
      return state.players.filter(player => player.current_club_id === values[0]).map(({ id }) => ({ id }));
    },
    $transaction: async work => {
      // Model the serialization provided by the club row lock and transactional rollback.
      const previous = tail; let release;
      tail = new Promise(resolve => { release = resolve; });
      await previous;
      const before = structuredClone(state);
      try { return await work(db); }
      catch (error) { state = before; throw error; }
      finally { release(); }
    },
  };
  return { service: new PlayerEditService(db), get state() { return state; }, locks };
}

test('edit options require the owning manager and group U19/U21 separately from first team and reserves', async () => {
  const f = fixture();
  const options = await f.service.getOptions(100n, 4n);
  assert.deepEqual(options.teammates.map(player => player.id), ['3', '4', '5']);
  assert.deepEqual(options.costs, { squadNumber: 0, preferredFoot: 50, height: 50, weight: 50 });
  assert.equal(options.player.height, 180);
  await assert.rejects(f.service.getOptions(200n, 1n), error => error.getStatus() === 403);
  await assert.rejects(f.service.getOptions(100n, 999n), error => error.getStatus() === 404);
});

test('free shirt changes and first-team swaps never touch youth, reserves or another club', async () => {
  const f = fixture(); f.state.gold = 0; f.state.account = false;
  const result = await f.service.update(100n, 1n, { squadNumber: 9 });
  assert.deepEqual(result.swappedPlayer, { id: '2', squad_number: 7 });
  assert.deepEqual(f.state.players.map(player => player.squad_number), [9, 7, 9, 5, 11, 9, 9]);
  assert.equal(result.goldSpent, 0);
  assert.equal(f.state.ledger.length, 0);
  await f.service.update(100n, 1n, { squadNumber: 99 });
  assert.equal(f.state.players[0].squad_number, 99);
  assert.equal(f.state.players[1].squad_number, 7);
  assert.ok(f.locks.some(sql => sql.includes('FROM clubs')));
});

test('U19 can exchange numbers with U21, without changing first team numbers', async () => {
  const f = fixture();
  const result = await f.service.update(100n, 4n, { squadNumber: 9 });
  assert.deepEqual(result.swappedPlayer, { id: '3', squad_number: 5 });
  assert.equal(f.state.players[1].squad_number, 9);
  assert.equal(f.state.players[2].squad_number, 5);
  assert.equal(f.state.players[3].squad_number, 9);
});

test('a player without a number can take an occupied number, leaving the previous owner unassigned', async () => {
  const f = fixture(); f.state.players[0].squad_number = null;
  await f.service.update(100n, 1n, { squadNumber: 9 });
  assert.equal(f.state.players[0].squad_number, 9);
  assert.equal(f.state.players[1].squad_number, null);
});

test('each changed paid field costs exactly 50 Gold, with one Gold ledger entry and unchanged cash', async () => {
  for (const [input, expected] of [
    [{ preferredFoot: 'LEFT' }, 50], [{ preferredFoot: 'BOTH' }, 50],
    [{ height: 182.5 }, 50], [{ weight: 78.25 }, 50],
    [{ height: 182, weight: 78 }, 100],
    [{ preferredFoot: 'LEFT', height: 182, weight: 78, squadNumber: 9 }, 150],
  ]) {
    const f = fixture();
    const result = await f.service.update(100n, 1n, input);
    assert.equal(result.goldSpent, expected);
    assert.equal(result.gold, 500 - expected);
    assert.equal(f.state.cash, 123456);
    assert.equal(f.state.ledger.length, 1);
    assert.equal(f.state.ledger[0].currency_type, 'GOLD');
    assert.equal(f.state.ledger[0].amount, -expected);
  }
});

test('unchanged values are free and repeated/concurrent submissions do not charge twice', async () => {
  const f = fixture();
  const noChange = await f.service.update(100n, 1n, { squadNumber: 7, preferredFoot: 'RIGHT', height: 180, weight: 75 });
  assert.equal(noChange.goldSpent, 0);
  const results = await Promise.all([
    f.service.update(100n, 1n, { preferredFoot: 'LEFT' }),
    f.service.update(100n, 1n, { preferredFoot: 'LEFT' }),
  ]);
  assert.deepEqual(results.map(result => result.goldSpent).sort(), [0, 50]);
  assert.equal(f.state.gold, 450);
  assert.equal(f.state.ledger.length, 1);
});

test('insufficient Gold rolls back shirt swaps, profile changes and ledger writes', async () => {
  const f = fixture(); f.state.gold = 49;
  const before = structuredClone(f.state);
  await assert.rejects(f.service.update(100n, 1n, { squadNumber: 9, preferredFoot: 'BOTH' }), error => error.getStatus() === 400);
  assert.deepEqual(f.state, before);
});

test('concurrent paid edits cannot overspend the last 50 Gold', async () => {
  const f = fixture(); f.state.gold = 50;
  const results = await Promise.allSettled([
    f.service.update(100n, 1n, { preferredFoot: 'LEFT' }),
    f.service.update(100n, 2n, { preferredFoot: 'BOTH' }),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(f.state.gold, 0);
  assert.equal(f.state.ledger.length, 1);
});

test('ledger or player write failures roll back the complete transaction', async () => {
  for (const failure of ['failLedger', 'failPlayer']) {
    const f = fixture(); f.state[failure] = true;
    const before = structuredClone(f.state);
    await assert.rejects(f.service.update(100n, 1n, { squadNumber: 9, weight: 80 }), /write failed/);
    assert.deepEqual(f.state, before);
  }
});

test('non-owners, free agents, missing accounts and ambiguous shirt ownership cannot cause partial changes', async () => {
  const f = fixture();
  await assert.rejects(f.service.update(200n, 1n, { height: 190 }), error => error.getStatus() === 403);
  f.state.players[0].current_club_id = null;
  await assert.rejects(f.service.update(100n, 1n, { height: 190 }), error => error.getStatus() === 403);
  f.state.players[0].current_club_id = 1n; f.state.account = false;
  await assert.rejects(f.service.update(100n, 1n, { height: 190 }), error => error.getStatus() === 400);
  f.state.players[4].squad_number = 9;
  await assert.rejects(f.service.update(100n, 4n, { squadNumber: 9 }), error => error.getStatus() === 409);
  assert.equal(f.state.gold, 500);
  assert.equal(f.state.players[0].height, 180);
});

test('invalid edits are rejected by both DTO validation and the service', async () => {
  const f = fixture();
  for (const input of [
    { squadNumber: 0 }, { squadNumber: 100 }, { squadNumber: 2.5 }, { squadNumber: null },
    { preferredFoot: 'INVALID' }, { preferredFoot: null },
    { height: -1 }, { weight: 1000 }, { height: 180.123 }, { height: NaN }, { weight: null }, { weight: '80' },
  ]) {
    assert.ok((await validate(Object.assign(new EditPlayerDto(), input))).length > 0);
    await assert.rejects(f.service.update(100n, 1n, input), error => error.getStatus() === 400);
  }
  assert.equal(f.state.gold, 500);
  assert.equal(f.state.ledger.length, 0);
});
