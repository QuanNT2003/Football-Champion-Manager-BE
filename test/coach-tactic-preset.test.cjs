require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { coachPositionPresets, coachTacticPreset } = require('../dist/modules/tactics/coach-tactic-preset');
const { TACTICAL_RULEBOOK: book } = require('../dist/modules/matches/tactical-rulebook');
const { TacticsService } = require('../dist/modules/tactics/tactics.service');
const { fixture, formation, player } = require('./helpers/match-lineup-fixture.cjs');

function shape(code) {
  const f = book.formations.find(f => f.code === code);
  assert.ok(f, code);
  return { id: code, formation_positions: f.positions.map((p, i) => ({ id: String(i), positions: { code: p.position }, order_no: i + 1 })) };
}
const assignments = (f, style) => coachPositionPresets(f.formation_positions, style);
const at = (f, rows, code, index = 0) => rows[f.formation_positions.map((p, i) => [p.positions.code, i]).filter(([p]) => p === code)[index][1]];

test('all catalog formations and styles produce complete, deterministic, engine-supported assignments', () => {
  for (const formation of book.formations) for (const style of book.styles) {
    const f = shape(formation.code), before = structuredClone(f);
    const rows = assignments(f, style.code);
    assert.equal(rows.length, 11);
    assert.equal(new Set(rows.map(row => row.formationPositionId)).size, 11);
    assert.ok(rows.every(row => book.roles.includes(row.role)), `${formation.code}/${style.code}`);
    assert.ok(rows.every(row => ['ATTACK', 'SUPPORT', 'DEFEND'].includes(row.duty)));
    assert.equal(at(f, rows, 'GK').duty, 'DEFEND');
    assert.ok(rows.some(row => row.duty === 'DEFEND' && row.role !== at(f, rows, 'GK').role));
    assert.deepEqual(assignments(f, style.code), rows);
    assert.deepEqual(f, before);
  }
});

test('Tiki-Taka creates a false nine and runners; direct two-striker formations use complementary forwards', () => {
  const f = formation(1n), tiki = assignments(f, 'TIKI_TAKA'), direct = assignments(f, 'DIRECT_ATTACK');
  assert.equal(at(f, tiki, 'ST').role, 'FALSE_NINE'); assert.equal(at(f, tiki, 'ST').duty, 'SUPPORT');
  assert.equal(at(f, tiki, 'GK').role, 'SWEEPER_KEEPER');
  assert.equal(at(f, tiki, 'DM').duty, 'DEFEND');
  assert.ok(tiki.some(row => row.role === 'MEZZALA' && row.duty === 'ATTACK'));
  assert.notDeepEqual(direct, tiki);
  const two = { id: 'two', formation_positions: ['GK', 'LB', 'CB', 'CB', 'RB', 'LM', 'CM', 'CM', 'RM', 'ST', 'ST'].map((code, i) => ({ id: i, positions: { code } })) };
  const pair = assignments(two, 'DIRECT_ATTACK');
  assert.equal(at(two, pair, 'ST', 0).role, 'TARGET_MAN'); assert.equal(at(two, pair, 'ST', 0).duty, 'SUPPORT');
  assert.equal(at(two, pair, 'ST', 1).role, 'POACHER'); assert.equal(at(two, pair, 'ST', 1).duty, 'ATTACK');
  assert.equal(at(two, pair, 'CM', 0).duty, 'DEFEND');
});

test('three centre-backs permit attacking wingbacks; defensive style and aliases retain protection', () => {
  const f = { id: 'three', formation_positions: ['GK', 'CB', 'CB', 'CB', 'LWB', 'CM', 'CM', 'RWB', 'AM', 'ST', 'ST'].map((code, i) => ({ id: i, positions: { code } })) };
  const wing = assignments(f, 'WING_PLAY'), bus = assignments(f, 'PARK_THE_BUS');
  for (const code of ['LWB', 'RWB']) {
    assert.equal(at(f, wing, code).role, 'COMPLETE_WINGBACK'); assert.equal(at(f, wing, code).duty, 'ATTACK');
    assert.equal(at(f, bus, code).duty, 'DEFEND');
  }
  assert.deepEqual(assignments(f, 'CATENACCIO'), bus);
  assert.deepEqual(assignments(f, 'UNKNOWN'), assignments(f, 'BALANCED'));
  assert.equal(coachPositionPresets([{ id: '99', slot_code: 'LCB' }])[0].role, 'NO_NONSENSE_CB');
  assert.deepEqual(coachPositionPresets([{ id: '1', slot_code: 'UNSUPPORTED' }])[0], { formationPositionId: '1', role: 'STANDARD', duty: 'SUPPORT' });
});

test('new pre-match tactics receive coach assignments while saved and submitted lineups keep their roles', async () => {
  const f = fixture();
  const result = await f.prepare();
  assert.equal(result.home.positions.find(p => p.slot?.positions.code === 'ST').role, 'FALSE_NINE');
  assert.equal(f.state().matchPlayers.find(p => p.started && p.position_code === 'ST').role, 'FALSE_NINE');
  const g = fixture(); g.addTactic();
  const saved = await g.prepare();
  assert.ok(saved.home.positions.filter(p => p.slot).every(p => p.role === 'CUSTOM_ROLE' && p.duty === 'ATTACK'));
});

test('opening tactics initializes role/duty once and returns an editable coach preset without overwriting saved roles', async () => {
  const f = formation(1n), roster = Array.from({ length: 20 }, (_, i) => player(BigInt(i + 1), 10n, i));
  let tactic = null, writes = 0;
  const rows = [];
  const staff = { id: 1n, name: 'Coach', tactical_style: 'TIKI_TAKA', preferred_formation_id: 1n, preferred_formation: f };
  const hydrate = () => tactic && ({ ...tactic, formations: f, club_tactic_positions: rows.map(row => ({ ...row,
    players: roster.find(player => player.id === row.player_id) || null,
    formation_positions: f.formation_positions.find(slot => slot.id === row.formation_position_id),
  })) });
  const db = {
    matches: { findFirst: async () => null }, match_players: { findMany: async () => [] },
    staff_contracts: { findFirst: async () => ({ staff }) },
    formations: { findUnique: async () => f }, players: { findMany: async () => roster },
    club_tactics: { findFirst: async () => hydrate(), findUnique: async () => hydrate(), create: async ({ data }) => { writes++; tactic = { id: 1n, ...data }; return tactic; } },
    club_tactic_positions: { create: async ({ data }) => { writes++; rows.push({ id: BigInt(rows.length + 1), ...data }); } },
  };
  const service = new TacticsService(db);
  const initial = await service.getClubTactic(10n);
  const st = rows.find(row => row.formation_position_id === f.formation_positions[9].id);
  assert.equal(st.role, 'FALSE_NINE'); assert.equal(st.duty, 'SUPPORT');
  assert.deepEqual(initial.headCoach.preferredTactic, coachTacticPreset(f, 'TIKI_TAKA'));
  assert.ok(rows.filter(row => row.lineup_role === 'SUBSTITUTE').every(row => row.role === 'BENCH' && row.duty === 'SUPPORT'));
  st.role = 'POACHER'; st.duty = 'DEFEND';
  staff.tactical_style = 'GEGENPRESSING'; const before = writes;
  const reopened = await service.getClubTactic(10n);
  assert.equal(writes, before);
  assert.equal(st.role, 'POACHER'); assert.equal(st.duty, 'DEFEND');
  assert.equal(reopened.headCoach.preferredTactic.positions.find(row => row.formationPositionId === String(st.formation_position_id)).role, 'PRESSING_FORWARD');
});
