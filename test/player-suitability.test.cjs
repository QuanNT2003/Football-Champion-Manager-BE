const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { simulateMatchEngine } = require('../dist/modules/matches/match-engine');
const { PLAYER_FIT_MODEL, POSITION_CATEGORIES, ROLE_FAMILIES, positionAbilityAt, roleFamiliarity, roleExecutionFactor } = require('../dist/modules/matches/player-suitability');
const { engineInput } = require('./helpers/match-engine-fixture.cjs');
const { fixture } = require('./helpers/match-lineup-fixture.cjs');
const book = require('../dist/modules/matches/tactical-rulebook-v2').TACTICAL_RULEBOOK_V2;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fitInput(seed = 42) {
  const input = engineInput(seed);
  Object.assign(input.config, { tacticalModel: 'contextual_v2', playerFitModel: PLAYER_FIT_MODEL });
  for (const team of [input.home, input.away]) for (const p of team.players) p.positionAbilities = { [p.position]: p.positionAbility };
  return input;
}

test('position fit covers the catalog and preserves exact secondary abilities including zero', () => {
  const player = { position: 'CM', positionAbility: 100, positionAbilities: { CM: 100, AM: 92, ST: 0 } };
  assert.equal(Object.keys(POSITION_CATEGORIES).length, 18);
  assert.equal(positionAbilityAt(player, 'AM'), 92);
  assert.equal(positionAbilityAt(player, 'ST'), 0);
  assert.equal(positionAbilityAt(player, 'RM'), 65);
  assert.equal(positionAbilityAt(player, 'CB'), 35);
  assert.equal(positionAbilityAt(player, 'GK'), 35);
  assert.equal(positionAbilityAt({ position: 'CM', positionAbility: 80 }, 'CM'), 80);
  assert.equal(positionAbilityAt({ position: 'CM', positionAbility: 80 }, 'AM'), 65);
  assert.equal(positionAbilityAt({ ...player, positionAbilities: { CM: 150 } }, 'CM'), 100);
});

test('all 36 natural styles and all 23 assigned roles have an explicit familiarity family', () => {
  const sql = readFileSync(path.resolve(__dirname, '../../qkaito_football_champion_seed_data.sql'), 'utf8');
  const styles = sql.split('INSERT INTO `play_styles`')[1].split('ON DUPLICATE KEY UPDATE')[0];
  const codes = [...styles.matchAll(/\(\d+, '([A-Z_]+)'/g)].map(m => m[1]);
  assert.equal(codes.length, 36);
  assert.deepEqual(Object.keys(ROLE_FAMILIES).sort(), codes.sort());
  for (const role of book.roles) assert.ok(ROLE_FAMILIES[role], role);
});

test('primary, secondary and related styles reduce role mismatch; STANDARD and missing data stay neutral', () => {
  const player = fitInput().home.players[9]; player.role = 'FALSE_NINE';
  player.mentality.adaptability = 0;
  player.traits = { primary_style: 'FALSE_NINE' };
  assert.equal(roleFamiliarity(player), 100); assert.equal(roleExecutionFactor(player), 1);
  player.traits = { primary_style: 'POACHER', secondary_style: 'FALSE_NINE' };
  assert.equal(roleFamiliarity(player), 90); assert.equal(roleExecutionFactor(player), .98);
  player.traits = { primary_style: 'ADVANCED_PLAYMAKER' };
  assert.equal(roleFamiliarity(player), 75); assert.equal(roleExecutionFactor(player), .95);
  player.traits = { primary_style: 'POACHER', secondary_style: 'TREQUARTISTA' };
  assert.equal(roleFamiliarity(player), 65); assert.equal(roleExecutionFactor(player), .93);
  player.traits = { primary_style: 'POACHER' };
  assert.equal(roleFamiliarity(player), 40); assert.equal(roleExecutionFactor(player), .88);
  player.mentality.adaptability = 100;
  assert.equal(roleExecutionFactor(player), .91);
  player.role = 'STANDARD'; assert.equal(roleExecutionFactor(player), 1);
  player.role = 'FALSE_NINE'; player.traits = {}; assert.equal(roleExecutionFactor(player), 1);
  player.traits = { primary_style: 'FUTURE_STYLE' }; assert.equal(roleExecutionFactor(player), 1);
});

test('ten pre-upgrade contextual_v2 hashes replay exactly, with historical and current card rates', () => {
  for (const c of require('./fixtures/contextual-v2-replay-hashes.json').cases) {
    const input = structuredClone(require('./fixtures/contextual-v1-baseline.json').cases.find(row => row.scenario === c.scenario).input);
    Object.assign(input.config, { tacticalModel: 'contextual_v2', rulesetVersion: book.version, rulesetHash: book.hash });
    if (c.cardRate !== null) input.config.cardRate = c.cardRate;
    const result = simulateMatchEngine(input);
    assert.equal(result.version, '2.3.0'); assert.equal(hash(result), c.hash, `${c.scenario}/${c.cardRate}`);
  }
});

test('v2.4 snapshots replay immutably, and reject an unsupported or incompatible fit model', () => {
  const input = fitInput(), before = structuredClone(input);
  input.home.players[9].role = 'FALSE_NINE'; input.home.players[9].traits.primary_style = 'POACHER';
  const saved = structuredClone(input), result = simulateMatchEngine(input);
  assert.equal(result.version, '2.4.0');
  assert.deepEqual(result, simulateMatchEngine(JSON.parse(JSON.stringify(input))));
  assert.deepEqual(input, saved); assert.notDeepEqual(input, before);
  for (const config of [{ ...input.config, playerFitModel: 'future' }, { ...input.config, tacticalModel: 'contextual_v1' }]) {
    assert.throws(() => simulateMatchEngine({ ...input, config }), /Unsupported player fit model/);
  }
});

test('a substitute uses the target secondary position and inherits the actual role/duty without mutating the snapshot', () => {
  const input = fitInput(73);
  input.home.players = input.home.players.slice(0, 12);
  const outgoing = input.home.players[6], bench = input.home.players[11];
  outgoing.status.fitness = 0; outgoing.role = 'DEEP_LYING_PLAYMAKER'; outgoing.duty = 'DEFEND';
  Object.assign(bench, { position: 'RM', positionAbilities: { RM: 100, CM: 92 }, role: 'BENCH' });
  bench.traits = { primary_style: 'TRADITIONAL_WINGER', secondary_style: 'DEEP_LYING_PLAYMAKER' };
  const before = structuredClone(input), result = simulateMatchEngine(input);
  const row = result.home.players.find(p => p.player.id === bench.id);
  assert.ok(row.stats.minutes > 0); assert.equal(row.finalPosition, 'CM');
  assert.equal(row.player.position, 'CM'); assert.equal(row.player.positionAbility, 92);
  assert.equal(row.player.role, 'DEEP_LYING_PLAYMAKER'); assert.equal(row.player.duty, 'DEFEND');
  assert.equal(roleFamiliarity(row.player), 90); assert.deepEqual(input, before);
});

test('staff can choose a substitute with a strong secondary position over a weaker natural-position option', () => {
  const input = fitInput(73);
  input.home.players = input.home.players.slice(0, 13);
  input.home.players[6].status.fitness = 0;
  const secondary = input.home.players[11], natural = input.home.players[12];
  Object.assign(secondary, { position: 'RM', positionAbilities: { RM: 100, CM: 95 }, ovr: 90 });
  Object.assign(natural, { position: 'CM', positionAbilities: { CM: 100 }, ovr: 40 });
  const result = simulateMatchEngine(input);
  const first = result.events.find(e => e.clubId === input.home.id && e.eventType === 'SUBSTITUTION');
  assert.ok(first); assert.ok([first.playerId, first.relatedPlayerId].includes(secondary.id));
});

test('role mismatch lowers actual chance creation over paired seeds with the same roles, skills and positions', t => {
  const roles = { GK: ['SHOT_STOPPER', 'SWEEPER_KEEPER'], LB: ['ATTACKING_FULLBACK', 'INVERTED_FULLBACK'],
    RB: ['ATTACKING_FULLBACK', 'INVERTED_FULLBACK'], CB: ['BALL_PLAYING_DEFENDER', 'NO_NONSENSE_CB'],
    DM: ['ANCHOR_MAN', 'REGISTA'], CM: ['BOX_TO_BOX', 'DEEP_LYING_PLAYMAKER'],
    LW: ['TRADITIONAL_WINGER', 'WIDE_PLAYMAKER'], RW: ['TRADITIONAL_WINGER', 'WIDE_PLAYMAKER'], ST: ['POACHER', 'FALSE_NINE'] };
  let matchedAdvantage = 0, mismatchedAdvantage = 0;
  for (let seed = 3000; seed < 3064; seed++) {
    const input = fitInput(seed), side = seed % 2 ? 'home' : 'away', other = side === 'home' ? 'away' : 'home';
    for (const team of [input.home, input.away]) for (const p of team.players) {
      p.role = roles[p.position][0]; p.traits = { primary_style: p.role }; p.mentality.adaptability = 0;
    }
    const matched = simulateMatchEngine(input);
    for (const p of input[side].players) p.traits.primary_style = roles[p.position][1];
    const mismatched = simulateMatchEngine(input);
    matchedAdvantage += matched[side].statistics.xG - matched[other].statistics.xG;
    mismatchedAdvantage += mismatched[side].statistics.xG - mismatched[other].statistics.xG;
  }
  assert.ok(matchedAdvantage > mismatchedAdvantage,
    `role mismatch must affect runtime execution: matched xG advantage ${matchedAdvantage}, mismatched ${mismatchedAdvantage}`);
  t.diagnostic(`64 paired seeds: matched xG advantage ${matchedAdvantage.toFixed(2)}, mismatched ${mismatchedAdvantage.toFixed(2)}`);
});

test('v2.4 preserves the tactical counter advantage in held-out guide and all-pair calibrations', () => {
  for (const suite of ['guide', 'all-pairs']) {
    const [report] = require(`./fixtures/tactical-fit-${suite}-validation.json`);
    assert.equal(report.engine, '2.4.0'); assert.equal(report.playerFitModel, PLAYER_FIT_MODEL);
    assert.equal(report.hash, book.hash);
    assert.equal(report.sourceHash, require('../scripts/tactical-source-fingerprint.cjs')());
    assert.equal(report.guideHash, require('../scripts/tactical-source-fingerprint.cjs').guideHash());
    assert.ok(report.startSeed >= 12000 && report.samples >= 16);
    assert.equal(report.pairs.length, suite === 'guide' ? 16 : 76);
    assert.equal(report.matches, report.samples * 2 * report.pairs.length);
    assert.ok(report.winRate > .60 && report.winRate < .85, `${suite}: ${report.winRate}`);
    if (suite === 'guide') {
      assert.ok(report.samples >= 64);
      for (const pair of report.pairs) assert.ok(pair.wins / (report.samples * 2) > .60, `${pair.favored}/${pair.opponent}`);
    }
  }
});

test('new match service stores all position abilities privately and enables the fit model for JSON replay', async () => {
  const f = fixture();
  const player = f.state().players[0];
  player.player_positions.push({ position_id: 99n, ability: 72, positions: { code: 'CM', category: 'MID' } });
  const striker = f.state().players[9];
  striker.player_tactics = { primary_style_id: 1, secondary_style_id: 3,
    primary_play_style: { id: 1, code: 'POACHER', name: 'Poacher', name_vi: 'Săn bàn', position_codes: ['ST'] },
    secondary_play_style: { id: 3, code: 'FALSE_NINE', name: 'False nine', name_vi: 'Số 9 ảo', position_codes: ['ST', 'SS', 'AM'] } };
  const tactic = f.addTactic(); tactic.positions[9].role = 'FALSE_NINE';
  await f.simulator.simulateMatch(50n);
  const engines = f.state().lineups.map(l => l.tactics_snapshot.engine);
  assert.equal(engines.length, 2);
  assert.ok(engines.every(e => e.version === '2.5.0' && e.config.playerFitModel === PLAYER_FIT_MODEL && e.config.executionModel === 'contextual_actions_v1'));
  const saved = engines.find(e => e.input.id === '10').input.players.find(p => p.id === String(player.id));
  assert.equal(saved.positionAbilities.CM, 72);
  assert.ok(Object.keys(saved.positionAbilities).length >= 2);
  const savedStriker = engines.find(e => e.input.id === '10').input.players.find(p => p.id === String(striker.id));
  assert.equal(savedStriker.traits.primary_style, 'POACHER');
  assert.equal(savedStriker.traits.secondary_style, 'FALSE_NINE');
  assert.equal(savedStriker.role, 'FALSE_NINE'); assert.equal(roleFamiliarity(savedStriker), 90);
  const [home, away] = engines;
  const replay = simulateMatchEngine(JSON.parse(JSON.stringify({ seed: home.seed, rules: home.rules, config: home.config,
    home: home.input, away: away.input })));
  assert.equal(replay.homeScore, f.state().match.home_score); assert.equal(replay.awayScore, f.state().match.away_score);
  const report = await f.matches.getMatchById(50n);
  const json = JSON.stringify(report);
  for (const secret of ['positionAbilities', 'playerFitModel', 'executionModel', 'primary_style', 'adaptability']) assert.ok(!json.includes(secret), secret);
});
