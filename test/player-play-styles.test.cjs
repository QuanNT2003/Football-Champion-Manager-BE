const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { sources, normalizeStyles, normalizeSql } = require('../scripts/normalize-player-play-styles.cjs');
const { defaultStyleForPosition, styleFitsPosition, naturalPosition, engineTraits, playerTacticsForCreate, PLAYER_TACTIC_HABITS } = require('../dist/common/player-play-styles');
const { generateCandidate } = require('../dist/modules/academy/academy.rules');
const { catalog, positions, ddl } = sources();
const style = code => catalog.find(s => s.code === code);

test('catalog API filters by position ID and rejects unknown or invalid IDs', async () => {
  require('reflect-metadata');
  require('tsconfig-paths').register({ baseUrl: path.join(__dirname, '../dist'), paths: { '@/*': ['*'] } });
  const { PlayersService } = require('../dist/modules/players/players.service');
  const service = new PlayersService({
    positions: { findUnique: async ({ where }) => where.id === 1n ? { id: 1n, code: 'GK' } : null },
    play_styles: { findMany: async () => catalog },
  });
  assert.equal((await service.getPlayStyles()).length, 36);
  const keepers = await service.getPlayStyles('1');
  assert.deepEqual(keepers.map(s => s.code), ['SWEEPER_KEEPER', 'SHOT_STOPPER', 'COMMANDING_KEEPER']);
  assert.ok(keepers.every(s => typeof s.id === 'number'));
  await assert.rejects(service.getPlayStyles('GK'), /ID vị trí không hợp lệ/);
  await assert.rejects(service.getPlayStyles('999'), /Vị trí không tồn tại/);
});

test('catalog IDs are unique and generation selects a valid style for all 18 positions', () => {
  assert.equal(catalog.length, 36);
  assert.equal(new Set(catalog.map(s => s.id)).size, 36);
  const allowed = new Set(positions.values());
  for (const row of catalog) for (const pos of row.position_codes) assert.ok(allowed.has(pos));
  for (const [id, code] of positions) {
    const candidate = generateCandidate(1, 3n, 1, { id: BigInt(id), code }, catalog, () => .5);
    assert.equal(candidate.profile_data.version, 2);
    assert.ok(styleFitsPosition(catalog.find(s => s.id === candidate.profile_data.tactics.primary_style_id), code));
    assert.equal(candidate.profile_data.tactics.secondary_style_id, null);
    assert.ok(!('primary_style' in candidate.profile_data.tactics));
    assert.ok(styleFitsPosition(defaultStyleForPosition(catalog, code), code));
  }
});

test('normalization preserves valid styles and repairs wrong, missing and duplicate ones by natural position', () => {
  assert.deepEqual(normalizeStyles('TRADITIONAL_WINGER', 'INVERTED_WINGER', 'GK', catalog), { primary_style_id: style('SHOT_STOPPER').id, secondary_style_id: null });
  assert.deepEqual(normalizeStyles(style('SWEEPER_KEEPER').id, style('SHOT_STOPPER').id, 'GK', catalog), { primary_style_id: style('SWEEPER_KEEPER').id, secondary_style_id: style('SHOT_STOPPER').id });
  assert.deepEqual(normalizeStyles('POACHER', 'POACHER', 'ST', catalog), { primary_style_id: style('POACHER').id, secondary_style_id: null });
  assert.equal(normalizeStyles('UNKNOWN', null, 'CM', catalog).primary_style_id, style('BOX_TO_BOX').id);
  assert.throws(() => normalizeStyles('POACHER', null, undefined, catalog), /no natural position/);
});

test('new tactics writes accept catalog IDs only and whitelist habit fields', () => {
  const input = { primary_style_id: style('SHOT_STOPPER').id, secondary_style_id: style('SWEEPER_KEEPER').id,
    ...Object.fromEntries(PLAYER_TACTIC_HABITS.map(k => [k, 0])) };
  assert.deepEqual(playerTacticsForCreate({ ...input, player_id: 999, unexpected: 'ignored' }, catalog, 'GK'), input);
  for (const primary_style_id of ['35', 'SHOT_STOPPER', true, 0, -1, 1.5, 99999]) {
    assert.throws(() => playerTacticsForCreate({ ...input, primary_style_id }, catalog, 'GK'));
  }
  for (const secondary_style_id of ['34', 'SWEEPER_KEEPER', undefined, 99999, input.primary_style_id, style('TRADITIONAL_WINGER').id]) {
    assert.throws(() => playerTacticsForCreate({ ...input, secondary_style_id }, catalog, 'GK'));
  }
  assert.throws(() => playerTacticsForCreate({ ...input, primary_style: 'SHOT_STOPPER' }, catalog, 'GK'), /phải dùng ID/);
  assert.throws(() => playerTacticsForCreate({ ...input, secondary_style: null }, catalog, 'GK'), /phải dùng ID/);
  assert.throws(() => playerTacticsForCreate({ ...input, shoots_distance: '1' }, catalog, 'GK'), /Thói quen/);
});

test('natural position order uses preferred flag, ability and a stable position ID tie-break', () => {
  const row = (code, id, ability, preferred) => ({ positions: { code }, position_id: BigInt(id), ability, is_preferred: preferred });
  assert.equal(naturalPosition([row('ST', 18, 100, false), row('GK', 1, 20, true)]), 'GK');
  assert.equal(naturalPosition([row('ST', 18, 100, true), row('GK', 1, 100, true)]), 'GK');
});

test('engine adapter resolves catalog IDs without changing engine replay inputs or leaking relations', () => {
  const primary = style('SWEEPER_KEEPER'), secondary = style('SHOT_STOPPER');
  const data = { player_id: 1n, primary_style_id: primary.id, secondary_style_id: secondary.id,
    primary_play_style: primary, secondary_play_style: secondary, places_shots: 1, comes_deep: 0 };
  assert.deepEqual(engineTraits(data, 'GK'), { primary_style: 'SWEEPER_KEEPER', secondary_style: 'SHOT_STOPPER', places_shots: 1, comes_deep: 0 });
  assert.deepEqual(engineTraits(data, 'LW'), { primary_style: null, secondary_style: null, places_shots: 1, comes_deep: 0 });
});

test('SQL conversion repairs GK/winger mistakes, preserves habits and is idempotent for data-only and full dumps', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-play-style-test-'));
  try {
    for (const full of [false, true]) {
      const file = path.join(dir, full ? 'full.sql' : 'world.sql');
      const habits = '1,0,1,0,1,0,1,0,1,0,1,0';
      const oldDdl = full ? ddl('player_tactics').replace(/primary_style_id/g, 'primary_style').replace(/secondary_style_id/g, 'secondary_style') + '\n' : '';
      fs.writeFileSync(file, `SET NAMES utf8mb4;\nLOCK TABLES \`player_positions\` WRITE;\nINSERT INTO \`player_positions\` VALUES (2,15,80,1),(1,18,100,0),(1,1,20,1);\nUNLOCK TABLES;\n${full ? 'DROP TABLE IF EXISTS `player_tactics`;\n' : ''}${oldDdl}INSERT INTO \`player_tactics\` VALUES (1,'TRADITIONAL_WINGER',NULL,${habits}),(2,'INVERTED_WINGER','SHOT_STOPPER',${habits});\n`);
      const result = await normalizeSql(file, true);
      assert.equal(result.rows, 2); assert.equal(result.repairedPrimary, 1); assert.equal(result.removedSecondary, 1);
      const output = fs.readFileSync(file, 'utf8');
      assert.ok(output.includes(`(1,${style('SHOT_STOPPER').id},NULL,${habits})`));
      assert.ok(output.includes(`(2,${style('INVERTED_WINGER').id},NULL,${habits})`));
      assert.ok(output.includes('`primary_style_id`'));
      const hash = () => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      const first = hash(); const rerun = await normalizeSql(file, true);
      assert.equal(rerun.repairedPrimary, 0); assert.equal(hash(), first);
    }
  } finally {
    assert.ok(path.resolve(dir).startsWith(path.resolve(os.tmpdir()) + path.sep));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
