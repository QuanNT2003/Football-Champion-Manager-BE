/** Read-only audit of current TypeScript sources. No services, Prisma or game data. */
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const samples = Number(process.argv.find(arg => arg.startsWith('--samples='))?.split('=')[1] || 8);
const focus = process.argv.find(arg => arg.startsWith('--focus='))?.split('=')[1] || 'all';
const executionModel = process.argv.includes('--previous') ? '' : 'contextual_actions_v1';
if (!Number.isInteger(samples) || samples < 1 || samples > 64) throw new Error('samples must be an integer from 1 to 64');
if (!['all', 'conditional'].includes(focus)) throw new Error('focus must be all or conditional');
const cache = new Map();
function load(file) {
  file = path.resolve(file);
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} }; cache.set(file, module);
  const source = fs.readFileSync(file, 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021 } }).outputText;
  new Function('require', 'module', 'exports', js)(name => name.startsWith('.')
    ? load(path.resolve(path.dirname(file), `${name}.ts`)) : require(name), module, module.exports);
  return module.exports;
}
const engine = load(path.join(root, 'src/modules/matches/match-engine.ts'));
const { playerRole, ROLE_BEHAVIOURS } = load(path.join(root, 'src/modules/matches/tactic-normalizer.ts'));
const { ROLE_FAMILIES } = load(path.join(root, 'src/modules/matches/player-suitability.ts'));
const playerAdjustment = executionModel
  ? load(path.join(root, 'src/modules/matches/match-action-policy.ts')).contextualPlayerAdjustment
  : load(path.join(root, 'src/modules/matches/coaching-adaptation.ts')).playerAdjustment;
const baseline = require('../test/fixtures/legacy-engine-baseline.json').cases.find(c => c.scenario === 'regular').input;
function input(seed = 15000) {
  const value = structuredClone(baseline); value.seed = seed;
  value.config = { tacticalModel: 'contextual_v2', playerFitModel: 'position_role_v1', injuryRate: 0,
    userAttributeBonus: 0, homeAdvantage: 1, cardRate: 2 / 3 };
  if (executionModel) value.config.executionModel = executionModel;
  for (const team of [value.home, value.away]) for (const p of team.players) p.positionAbilities = { [p.position]: p.positionAbility };
  return value;
}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Deliberately exclude input metadata: a changed snapshot alone is not a changed football outcome.
const outcomes = result => ({ events: result.events, home: result.home.statistics, away: result.away.statistics,
  players: [result.home, result.away].map(team => team.players.map(p => ({ id: p.player.id, stats: p.stats, position: p.finalPosition }))) });
const simulate = value => engine.simulateMatchEngine(value);
const report = { engine: executionModel ? engine.MATCH_ENGINE_VERSION : '2.4.0', executionModel: executionModel || null,
  sourceHash: require('./tactical-source-fingerprint.cjs')(executionModel), samples, focus,
  method: 'Paired same-seed contrasts, one attribute at a time, all home players 10 vs 90; observed changes are not balance/monotonicity proof.',
  attributes: {}, probes: {} };
for (const [index, key] of (focus === 'conditional' ? [] : engine.ATTRIBUTE_KEYS).entries()) {
  let changed = 0;
  for (let n = 0; n < samples; n++) {
    const low = input(15000 + n), high = input(15000 + n);
    for (const p of low.home.players) p.attributes[key] = 10;
    for (const p of high.home.players) p.attributes[key] = 90;
    changed += hash(outcomes(simulate(low))) !== hash(outcomes(simulate(high))) ? 1 : 0;
  }
  report.attributes[key] = { changed, samples };
  if ((index + 1) % 7 === 0) process.stderr.write(`Audited ${index + 1}/${engine.ATTRIBUTE_KEYS.length} attributes\n`);
}
const unsupported = Object.keys(ROLE_FAMILIES).filter(code => !ROLE_BEHAVIOURS[code]);
const neutral = playerRole({ ...input().home.players[0], role: 'STANDARD', traits: {} });
report.probes.styleProfiles = { naturalStyles: Object.keys(ROLE_FAMILIES).length,
  explicitProfiles: Object.keys(ROLE_BEHAVIOURS).length, withoutOwnProfile: unsupported,
  neutralFallback: unsupported.filter(code => hash(playerRole({ ...input().home.players[0], role: 'STANDARD', traits: { primary_style: code } })) === hash(neutral)) };
const normal = input(42), longShots = input(42);
for (const p of longShots.home.players) p.traits.shoots_distance = 1;
const shotTypes = result => result.events.filter(e => e.clubId === result.home.id && e.data.shotType &&
  !['PENALTY', 'SHOOTOUT'].includes(e.data.shotType)).map(e => e.data.shotType);
report.probes.shootsDistance = { baseline: shotTypes(simulate(normal)), traitEnabled: shotTypes(simulate(longShots)) };
const shortStriker = { ...structuredClone(normal.home.players.find(p => p.position === 'ST')), id: 'poor-creator',
  role: 'POACHER', duty: 'SUPPORT', traits: { primary_style: 'POACHER' } };
shortStriker.attributes.pas = 10; shortStriker.attributes.vis = 10;
const creator = structuredClone(shortStriker); creator.id = 'good-creator'; creator.traits.primary_style = 'FALSE_NINE';
creator.attributes.pas = 90; creator.attributes.vis = 90;
const problem = { pressure: { total: 1 }, mitigationIds: ['M01'] };
report.probes.coachRoleChoice = { poorFirst: playerAdjustment([shortStriker, creator], problem),
  goodFirst: playerAdjustment([creator, shortStriker], problem) };
const ignoredA = input(42), ignoredB = input(42);
for (const p of ignoredA.home.players) Object.assign(p, { preferredFoot: 'LEFT', height: 150, weight: 50, experience: 0 });
for (const p of ignoredB.home.players) Object.assign(p, { preferredFoot: 'RIGHT', height: 210, weight: 100, experience: 1000 });
report.probes.unsnapshottedProperties = { sameOutcomes: hash(outcomes(simulate(ignoredA))) === hash(outcomes(simulate(ignoredB))) };
const greedA = input(42), greedB = input(42);
for (const p of greedA.home.players) p.mentality.greed = 0;
for (const p of greedB.home.players) p.mentality.greed = 100;
report.probes.greed = { sameOutcomes: hash(outcomes(simulate(greedA))) === hash(outcomes(simulate(greedB))),
  interpretation: 'Expected: a financial personality trait should not directly increase match skill.' };
function conditionalContrast(key, setup, individual = false) {
  let changed = 0;
  for (let n = 0; n < samples; n++) {
    const low = input(16000 + n), high = input(16000 + n);
    for (const value of [low, high]) setup(value);
    for (const [value, rating] of [[low, 10], [high, 90]]) {
      const selected = individual ? [value.home.players.find(p => p.position === 'ST')] : value.home.players;
      for (const p of selected) p.attributes[key] = rating;
    }
    changed += hash(outcomes(simulate(low))) !== hash(outcomes(simulate(high))) ? 1 : 0;
  }
  return { changed, samples };
}
report.probes.conditionalAttributes = {
  lshWhenLongShotsEnabled: conditionalContrast('lsh', value => {
    for (const p of value.home.players) p.traits.shoots_distance = 1;
  }),
  gkHanWhenOpponentPlaysWide: conditionalContrast('gk_han', value => {
    value.away.instructions = ['WING_PLAY', 'HIT_EARLY_CROSSES'];
    for (const p of value.away.players) p.traits.hugs_touchline = 1;
  }),
  gkAerWhenOpponentPlaysWide: conditionalContrast('gk_aer', value => {
    value.away.instructions = ['WING_PLAY', 'HIT_EARLY_CROSSES'];
    for (const p of value.away.players) p.traits.hugs_touchline = 1;
  }),
  pacOnOneStriker: conditionalContrast('pac', () => {}, true),
};
for (let seed = 1; seed <= 64; seed++) {
  const value = input(seed); value.config.cardRate = 1;
  const captain = value.home.players.find(p => p.started && p.position !== 'GK');
  for (const p of value.home.players) {
    p.isCaptain = p.id === captain.id;
    p.mentality.temperament = p.isCaptain ? 0 : 100;
    p.traits.dives_into_tackles = p.isCaptain ? 1 : 0;
  }
  for (const coach of value.home.coaches) coach.attributes.discipline = 0;
  const result = simulate(value);
  const dismissal = result.events.find(e => e.playerId === captain.id && ['RED_CARD', 'SECOND_YELLOW_RED'].includes(e.eventType));
  if (!dismissal) continue;
  report.probes.dismissedCaptain = { seed, captainId: captain.id, dismissalType: dismissal.eventType,
    elapsed: dismissal.elapsed, duration: result.duration,
    activeCaptainIdsAtEnd: result.home.players.filter(p => p.player.isCaptain && p.stats.minutes > 0 && p.stats.leftMinute === null).map(p => p.player.id) };
  break;
}
console.log(JSON.stringify(report, null, 2));
