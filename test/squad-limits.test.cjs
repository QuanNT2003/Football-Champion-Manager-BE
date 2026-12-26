const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { Prisma } = require('@prisma/client');
const {
  FIRST_TEAM_SQUAD_LIMIT,
  YOUTH_SQUAD_BASE_LIMIT,
  clampAcademyLevel,
  youthSquadLimit,
  resolveIncomingSquad,
  getClubSquadCapacity,
} = require('../dist/modules/players/squad-limits');
const { PlayersService } = require('../dist/modules/players/players.service');
const { AcademyService } = require('../dist/modules/academy/academy.service');
const { TransfersService } = require('../dist/modules/transfers/transfers.service');
const { TransfersController } = require('../dist/modules/transfers/transfers.controller');
const { FreeAgentTransfersService } = require('../dist/modules/transfers/free-agent-transfers.service');
const { catalog } = require('../scripts/normalize-player-play-styles.cjs').sources();

const D = value => new Prisma.Decimal(value);

test('first team limit is 28 and youth limit is 20 + academyLevel (clamped 1..10)', () => {
  assert.equal(FIRST_TEAM_SQUAD_LIMIT, 28);
  assert.equal(YOUTH_SQUAD_BASE_LIMIT, 20);
  assert.equal(clampAcademyLevel(0), 1);
  assert.equal(clampAcademyLevel(null), 1);
  assert.equal(clampAcademyLevel(99), 10);
  assert.deepEqual(
    Array.from({ length: 10 }, (_, idx) => youthSquadLimit(idx + 1)),
    [21, 22, 23, 24, 25, 26, 27, 28, 29, 30],
  );
});

test('resolveIncomingSquad blocks over-21 players when first team is full, blocks any acquisition during overflow, and allows loan return overflow', () => {
  const open = { academyLevel: 1, firstTeamCount: 20, firstTeamLimit: 28, youthCount: 10, youthLimit: 21 };
  assert.equal(resolveIncomingSquad(open, 25, false), 'FIRST_TEAM');
  assert.equal(resolveIncomingSquad(open, 19, false), 'YOUTH_U21');
  assert.equal(resolveIncomingSquad(open, 21, false), 'YOUTH_U21');

  const firstFull = { academyLevel: 3, firstTeamCount: 28, firstTeamLimit: 28, youthCount: 18, youthLimit: 23 };
  assert.equal(resolveIncomingSquad(firstFull, 27, false), null);
  assert.equal(resolveIncomingSquad(firstFull, 19, false), 'YOUTH_U21');

  const firstOverflow = { academyLevel: 3, firstTeamCount: 29, firstTeamLimit: 28, youthCount: 5, youthLimit: 23 };
  assert.equal(resolveIncomingSquad(firstOverflow, 19, false), null);
  assert.equal(resolveIncomingSquad(firstOverflow, 26, false), null);

  const youthOverflow = { academyLevel: 1, firstTeamCount: 20, firstTeamLimit: 28, youthCount: 22, youthLimit: 21 };
  assert.equal(resolveIncomingSquad(youthOverflow, 26, false), null);
  assert.equal(resolveIncomingSquad(youthOverflow, 19, false), null);

  const youthFull = { academyLevel: 3, firstTeamCount: 25, firstTeamLimit: 28, youthCount: 23, youthLimit: 23 };
  assert.equal(resolveIncomingSquad(youthFull, 18, false), 'FIRST_TEAM');

  const bothFull = { academyLevel: 2, firstTeamCount: 28, firstTeamLimit: 28, youthCount: 22, youthLimit: 22 };
  assert.equal(resolveIncomingSquad(bothFull, 26, false), null);
  assert.equal(resolveIncomingSquad(bothFull, 19, false), null);
  assert.equal(resolveIncomingSquad(bothFull, 26, true), 'FIRST_TEAM');
  assert.equal(resolveIncomingSquad(bothFull, 19, true), 'YOUTH_U21');
});

function createPlayersFixture({ firstTeamCount = 0, youthU21Count = 0, youthU19Count = 0, academyLevel = 1 }) {
  const players = [];
  let nextId = 1n;
  for (let i = 0; i < firstTeamCount; i++) {
    players.push({
      id: nextId++,
      first_name: 'First',
      last_name: `${i + 1}`,
      current_club_id: 10n,
      squad_type: 'FIRST_TEAM',
      squad_number: i + 1,
    });
  }
  for (let i = 0; i < youthU21Count; i++) {
    players.push({
      id: nextId++,
      first_name: 'Youth21',
      last_name: `${i + 1}`,
      current_club_id: 10n,
      squad_type: 'YOUTH_U21',
      squad_number: i + 1,
    });
  }
  for (let i = 0; i < youthU19Count; i++) {
    players.push({
      id: nextId++,
      first_name: 'Youth19',
      last_name: `${i + 1}`,
      current_club_id: 10n,
      squad_type: 'YOUTH_U19',
      squad_number: youthU21Count + i + 1,
    });
  }

  let currentLevel = academyLevel;
  const tx = {
    $queryRaw: async () => [{ id: 10n }],
    facilities: {
      findFirst: async () => ({ facility_levels: { level: currentLevel } }),
    },
    players: {
      findUnique: async ({ where }) => players.find(p => p.id === where.id) || null,
      findMany: async ({ where }) => players.filter(p => p.current_club_id === where.current_club_id),
      update: async ({ where, data }) => {
        const player = players.find(p => p.id === where.id);
        Object.assign(player, data);
        return player;
      },
    },
    club_tactics: { findMany: async () => [] },
    club_tactic_positions: { updateMany: async () => ({ count: 0 }) },
  };
  const prisma = { ...tx, $transaction: async work => work(tx) };
  return {
    players,
    setAcademyLevel: level => { currentLevel = level; },
    service: new PlayersService(prisma),
  };
}

test('updatePlayerSquad blocks promoting to first team at 28/28, allows at 27/28, and allows demoting out of an over-limit first team', async () => {
  const full = createPlayersFixture({ firstTeamCount: 28, youthU21Count: 5, academyLevel: 1 });
  const youthPlayer = full.players.find(p => p.squad_type === 'YOUTH_U21');
  await assert.rejects(
    full.service.updatePlayerSquad(youthPlayer.id, 'FIRST_TEAM', undefined, 10n),
    /giới hạn tối đa 28 cầu thủ/,
  );

  const open = createPlayersFixture({ firstTeamCount: 27, youthU21Count: 5, academyLevel: 1 });
  const promoteTarget = open.players.find(p => p.squad_type === 'YOUTH_U21');
  const promoted = await open.service.updatePlayerSquad(promoteTarget.id, 'FIRST_TEAM', undefined, 10n);
  assert.equal(promoted.player.squad_type, 'FIRST_TEAM');
  assert.equal(promoted.player.squad_number, 28);

  const overflow = createPlayersFixture({ firstTeamCount: 30, youthU21Count: 5, academyLevel: 1 });
  const firstPlayer = overflow.players.find(p => p.squad_type === 'FIRST_TEAM');
  // Same-squad shirt update stays allowed even when over limit.
  const sameSquad = await overflow.service.updatePlayerSquad(firstPlayer.id, 'FIRST_TEAM', 99, 10n);
  assert.equal(sameSquad.player.squad_number, 99);
  // Demoting out of an over-limit first team into an open youth squad succeeds.
  const demoted = await overflow.service.updatePlayerSquad(firstPlayer.id, 'YOUTH_U21', undefined, 10n);
  assert.equal(demoted.player.squad_type, 'YOUTH_U21');
});

test('updatePlayerSquad enforces youth limit 20 + academyLevel across U19 and U21 combined', async () => {
  const f = createPlayersFixture({ firstTeamCount: 20, youthU21Count: 16, youthU19Count: 5, academyLevel: 1 });
  const firstPlayer = f.players.find(p => p.squad_type === 'FIRST_TEAM');
  // Level 1 -> limit 21, already 16 + 5 = 21 -> blocked
  await assert.rejects(
    f.service.updatePlayerSquad(firstPlayer.id, 'YOUTH_U21', undefined, 10n),
    /giới hạn tối đa 21 cầu thủ/,
  );

  // Upgrade academy to level 2 -> limit 22 -> allowed
  f.setAcademyLevel(2);
  const moved = await f.service.updatePlayerSquad(firstPlayer.id, 'YOUTH_U21', undefined, 10n);
  assert.equal(moved.player.squad_type, 'YOUTH_U21');
  assert.equal(moved.player.squad_number, 22);
});

test('academy overview reports youthLimit = 20 + academyLevel and signCandidate blocks when youth squad is full', async () => {
  let academyLevel = 1;
  const players = Array.from({ length: 21 }, (_, idx) => ({
    id: BigInt(idx + 1),
    current_club_id: 10n,
    squad_type: idx < 18 ? 'YOUTH_U21' : 'YOUTH_U19',
    squad_number: idx + 1,
    first_name: 'Kid',
    last_name: `${idx + 1}`,
    age: 16,
    ovr: 40,
    potential: 75,
    countries_players_nationality_idTocountries: { id: 3n, name: 'VN', code: 'VN', flag_url: null },
    player_positions: [{ positions: { code: 'ST', name: 'ST' } }],
  }));
  const intakes = [];
  const candidates = [];
  const news = [];
  const club = () => ({ id: 10n, world_id: 1n, owner_user_id: 100n, country_id: 3n, facilities: [{ facility_levels: { level: academyLevel } }] });
  const season = { id: 1n, world_id: 1n, status: 'ACTIVE', season_number: 1, name: 'Season 1', total_days: 36, start_date: new Date('2026-11-01Z'), is_transfer_window_open: true };
  const timeline = { season_id: 1n, season_day: 1, world_id: 1n, real_date: new Date('2026-11-01Z'), is_transfer_window_open: true };

  const tx = {
    $queryRaw: async () => [{ id: 1n }],
    clubs: { findUnique: async () => club() },
    server_timeline: { findUnique: async () => ({ ...timeline, seasons: { ...season } }) },
    positions: { findMany: async () => [{ id: 1n, code: 'GK' }, { id: 2n, code: 'ST' }] },
    play_styles: { findMany: async () => catalog },
    currencies: { findFirst: async () => ({ id: 1n }) },
    youth_intakes: {
      findUnique: async () => intakes[0] ?? null,
      create: async ({ data }) => { const row = { id: 1n, ...data }; intakes.push(row); return row; },
      update: async ({ data }) => Object.assign(intakes[0], data),
    },
    youth_intake_candidates: {
      count: async () => candidates.filter(c => c.status === 'AVAILABLE').length,
      createMany: async ({ data }) => {
        candidates.push(...data.map((row, i) => ({ id: BigInt(i + 1), status: 'AVAILABLE', signed_player_id: null, ...structuredClone(row) })));
        return { count: data.length };
      },
      findMany: async () => candidates.filter(c => c.status === 'AVAILABLE').map(c => ({ ...c, countries: { id: 3n, name: 'VN', code: 'VN' }, positions: { code: 'ST', name: 'ST' } })),
      findFirst: async ({ where }) => {
        const c = candidates.find(item => item.id === where.id);
        return c ? { ...c, positions: { code: c.primary_position_id === 1n ? 'GK' : 'ST' } } : null;
      },
      updateMany: async ({ where, data }) => {
        const rows = candidates.filter(c => c.id === where.id && c.status === where.status && c.signed_player_id === null);
        rows.forEach(c => Object.assign(c, data));
        return { count: rows.length };
      },
      update: async ({ where, data }) => Object.assign(candidates.find(c => c.id === where.id), data),
    },
    players: {
      findMany: async () => players,
      create: async ({ data }) => {
        const row = { id: BigInt(1000 + players.length), ...structuredClone(data), player_positions: [{ positions: { code: 'ST' } }] };
        players.push(row);
        return row;
      },
    },
    club_news: { create: async ({ data }) => { news.push(data); return data; } },
  };
  const service = new AcademyService({ ...tx, $transaction: async work => work(tx) });

  const overview = await service.getOverview(100n, 10n);
  assert.equal(overview.academyLevel, 1);
  assert.equal(overview.youthLimit, 21);
  assert.equal(overview.youthCount, 21);
  assert.equal(overview.isYouthFull, true);

  const pool = await service.getRecruitment(100n, 10n);
  await assert.rejects(
    service.signCandidate(100n, 10n, pool.candidates[0].id),
    /giới hạn tối đa 21 cầu thủ/,
  );
  assert.equal(candidates[0].status, 'AVAILABLE');
  assert.equal(players.length, 21);

  // Academy upgraded to level 2 -> limit 22 -> signing 1 more succeeds
  academyLevel = 2;
  const signed = await service.signCandidate(100n, 10n, pool.candidates[0].id);
  assert.equal(players.length, 22);
  assert.equal(signed.remainingCandidates, pool.candidates.length - 1);
});

test('makeOffer blocks over-21 bids when first team is 28/28 even if youth is open, blocks during overflow, and accounts for pending offers', async () => {
  const buildPrisma = (buyerPlayers, targetPlayer, pendingOffers = []) => ({
    players: {
      findUnique: async () => ({ world_id: 1n, current_club_id: 20n, market_value: 100000, player_status: null, ...targetPlayer }),
      findMany: async ({ where }) => buyerPlayers.filter(p => p.current_club_id === where.current_club_id),
    },
    facilities: { findFirst: async () => ({ facility_levels: { level: 1 } }) },
    player_contracts: { findFirst: async () => null },
    clubs: { findUnique: async () => ({ world_id: 1n }) },
    financial_accounts: { findFirst: async () => ({ balance_cash: 500000 }) },
    server_timeline: { findUnique: async () => ({ is_transfer_window_open: true, season_number: 1, season_day: 1 }) },
    transfer_offers: {
      findMany: async () => pendingOffers,
      create: async ({ data }) => ({ ...data, id: 777n }),
    },
  });

  // 1. First team 28/28, youth 0/21 -> bidding on a 24yo is blocked with structured i18n code
  const firstFullPlayers = Array.from({ length: 28 }, (_, i) => ({ id: BigInt(i + 1), current_club_id: 10n, squad_type: 'FIRST_TEAM' }));
  await assert.rejects(
    new TransfersService(buildPrisma(firstFullPlayers, { id: 999n, age: 24 }))
      .makeOffer(10n, { player_id: '999', to_club_id: '20', offer_amount: 100000, proposed_wage: 2000 }),
    error => {
      const res = error.getResponse();
      return res.code === 'SQUAD_FIRST_TEAM_FULL_TRANSFER' && res.params.count === 28 && res.params.limit === 28;
    },
  );

  // 2. First team 28/28 (not overflowing), youth 0/21 -> bidding on a 19yo succeeds (targets youth)
  const youthBid = await new TransfersService(buildPrisma(firstFullPlayers, { id: 998n, age: 19 }))
    .makeOffer(10n, { player_id: '998', to_club_id: '20', offer_amount: 100000, proposed_wage: 2000 });
  assert.equal(youthBid.offerId, '777');

  // 3. First team overflowing 29/28, youth 0/21 -> bidding even on a 19yo is blocked until overflow is cleared
  const overflowPlayers = Array.from({ length: 29 }, (_, i) => ({ id: BigInt(i + 1), current_club_id: 10n, squad_type: 'FIRST_TEAM' }));
  await assert.rejects(
    new TransfersService(buildPrisma(overflowPlayers, { id: 997n, age: 19 }))
      .makeOffer(10n, { player_id: '997', to_club_id: '20', offer_amount: 100000, proposed_wage: 2000 }),
    error => {
      const res = error.getResponse();
      return res.code === 'SQUAD_FIRST_TEAM_OVERFLOW' && res.params.count === 29 && res.params.limit === 28;
    },
  );

  // 4. First team 27/28 + 1 pending offer for a 26yo -> second over-21 offer is blocked
  const almostFullPlayers = Array.from({ length: 27 }, (_, i) => ({ id: BigInt(i + 1), current_club_id: 10n, squad_type: 'FIRST_TEAM' }));
  await assert.rejects(
    new TransfersService(buildPrisma(almostFullPlayers, { id: 996n, age: 25 }, [{ player_id: 888n, players: { age: 26 } }]))
      .makeOffer(10n, { player_id: '996', to_club_id: '20', offer_amount: 100000, proposed_wage: 2000 }),
    error => {
      const res = error.getResponse();
      return res.code === 'SQUAD_FIRST_TEAM_FULL_TRANSFER' && res.params.pendingCount === 1;
    },
  );
});

test('free-agent settlement skips a full winning club and signs with the next club with capacity', async () => {
  const fullClubPlayers = [
    ...Array.from({ length: 28 }, (_, i) => ({ id: BigInt(100 + i), current_club_id: 20n, squad_type: 'FIRST_TEAM', squad_number: i + 1 })),
    ...Array.from({ length: 21 }, (_, i) => ({ id: BigInt(200 + i), current_club_id: 20n, squad_type: 'YOUTH_U21', squad_number: i + 1 })),
  ];
  const state = {
    timeline: { world_id: 9n, season_id: 70n, season_number: 3, season_day: 2, real_date: new Date('2026-12-13'), is_transfer_window_open: true },
    players: [{ id: 1n, world_id: 9n, current_club_id: null, first_name: 'Free', last_name: 'Star', age: 25 }, ...fullClubPlayers],
    staff: [],
    clubs: [{ id: 10n, world_id: 9n, reputation: 1000 }, { id: 20n, world_id: 9n, reputation: 9000 }],
    transfer_offers: [
      { id: 1n, player_id: 1n, from_club_id: 20n, to_club_id: null, is_loan: false, transfer_type: 'DOMESTIC', proposed_wage: D(5000), status: 'PENDING', contract_years: 2, created_at: new Date('2026-12-13') },
      { id: 2n, player_id: 1n, from_club_id: 10n, to_club_id: null, is_loan: false, transfer_type: 'DOMESTIC', proposed_wage: D(2000), status: 'PENDING', contract_years: 2, created_at: new Date('2026-12-13') },
    ],
    staff_offers: [], player_contracts: [], staff_contracts: [], transfers: [],
    player_club_history: [], player_statistics: [], club_news: [], financial_transactions: [], financial_accounts: [],
  };
  const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => {
    if (key.startsWith('clubs_')) return matches(state.clubs.find(c => c.id === (row.from_club_id ?? row.club_id)), value);
    if (key === 'transfer_offers') return state.transfer_offers.some(o => o.player_id === row.id && matches(o, value.some));
    if (value && typeof value === 'object' && !(value instanceof Date) && !Prisma.Decimal.isDecimal(value)) {
      if ('not' in value) return row[key] !== value.not;
      if ('gt' in value) return Number(row[key]) > Number(value.gt);
    }
    return row[key] === value;
  });
  const tx = {
    $queryRaw: async () => [],
    server_timeline: { findUnique: async () => state.timeline },
    currencies: { findFirst: async () => ({ id: 5n }) },
    facilities: { findFirst: async () => ({ facility_levels: { level: 1 } }) },
    player_status: { upsert: async () => ({}) },
  };
  for (const model of Object.keys(state).filter(key => Array.isArray(state[key]))) {
    tx[model] = {
      findUnique: async ({ where }) => state[model].find(row => matches(row, where)),
      findFirst: async ({ where }) => state[model].find(row => matches(row, where)),
      findMany: async ({ where, orderBy }) => {
        const rows = state[model].filter(row => matches(row, where));
        if (orderBy && model === 'transfer_offers') {
          rows.sort((a, b) => Number(b.proposed_wage) - Number(a.proposed_wage));
        }
        return rows;
      },
      create: async ({ data }) => { const row = { id: BigInt(state[model].length + 1), ...data }; state[model].push(row); return row; },
      update: async ({ where, data }) => Object.assign(state[model].find(row => matches(row, where)), data),
      updateMany: async ({ where, data }) => {
        const rows = state[model].filter(row => matches(row, where));
        rows.forEach(row => Object.assign(row, data));
        return { count: rows.length };
      },
    };
  }
  const freeAgents = new FreeAgentTransfersService(new TransfersService(tx));
  await freeAgents.settleDay(tx, 9n);

  const signedPlayer = state.players.find(p => p.id === 1n);
  assert.equal(signedPlayer.current_club_id, 10n);
  assert.equal(signedPlayer.squad_type, 'FIRST_TEAM');
  assert.equal(signedPlayer.squad_number, 1);
  assert.equal(state.player_contracts.length, 1);
  assert.equal(state.player_contracts[0].club_id, 10n);
  assert.equal(state.transfer_offers.find(o => o.id === 2n).status, 'ACCEPTED');
  assert.equal(state.transfer_offers.find(o => o.id === 1n).status, 'REJECTED');
});

test('getClubSquadCapacity counts U19 and U21 together and excludes specified playerId', async () => {
  const client = {
    facilities: { findFirst: async () => ({ facility_levels: { level: 6 } }) },
    players: {
      findMany: async () => [
        { id: 1n, squad_type: 'FIRST_TEAM' },
        { id: 2n, squad_type: null },
        { id: 3n, squad_type: 'YOUTH_U21' },
        { id: 4n, squad_type: 'YOUTH_U19' },
        { id: 5n, squad_type: 'RESERVES' },
      ],
    },
  };
  const cap = await getClubSquadCapacity(client, 10n, 1n);
  assert.deepEqual(cap, {
    academyLevel: 6,
    firstTeamCount: 1,
    firstTeamLimit: 28,
    youthCount: 2,
    youthLimit: 26,
  });
});

test('TransfersController.cancelOffer rejects non-numeric offer IDs like "undefined" with 400 BadRequestException', async () => {
  const controller = new TransfersController({
    cancelOffer: async () => { throw new Error('service should not be called'); },
  });
  await assert.rejects(
    controller.cancelOffer({ id: '1', clubId: '10' }, 'undefined', { clubId: '10' }),
    error => error.getStatus && error.getStatus() === 400,
  );
  await assert.rejects(
    controller.cancelOffer({ id: '1', clubId: '10' }, undefined, { clubId: '10' }),
    error => error.getStatus && error.getStatus() === 400,
  );
});
