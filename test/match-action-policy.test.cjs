const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { simulateMatchEngine } = require('../dist/modules/matches/match-engine');
const { actionInput, frozenFitInputs } = require('./helpers/execution-fixture.cjs');
const { chooseCaptain, speedAdvantage, offsideProbability, chooseContextualShot, longShotProbability,
  contextualPlayerAdjustment } = require('../dist/modules/matches/match-action-policy');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('eight pre-upgrade 2.4 snapshots retain complete output hashes through the frozen replay module', () => {
  const hashes = require('./fixtures/contextual-fit-replay-hashes.json').cases;
  for (const { scenario, input } of frozenFitInputs()) {
    const result = simulateMatchEngine(input);
    assert.equal(result.version, '2.4.0');
    assert.equal(digest(result), hashes.find(c => c.scenario === scenario).hash, scenario);
  }
  assert.equal(require('../scripts/tactical-source-fingerprint.cjs')(), '9b9eaa4f2d61f6f2553d7da4ecbc6c5e7a770c1eda642ad91cdf07daa075f3e0');
});

test('2.5 replays a JSON snapshot immutably and rejects unknown/incompatible execution models', () => {
  const input = actionInput(73), saved = structuredClone(input);
  const result = simulateMatchEngine(input);
  assert.equal(result.version, '2.5.0'); assert.deepEqual(input, saved);
  assert.deepEqual(result, simulateMatchEngine(JSON.parse(JSON.stringify(input))));
  for (const config of [{ ...input.config, executionModel: 'unknown' }, { ...input.config, playerFitModel: undefined },
    { ...input.config, tacticalModel: 'contextual_v1' }]) {
    assert.throws(() => simulateMatchEngine({ ...input, config }), /Unsupported execution model/);
  }
});

test('speed has a neutral baseline, a bounded advantage and a stronger effect when chasing space', () => {
  assert.equal(speedAdvantage(60, 60, 'SPACE'), 0);
  assert.ok(speedAdvantage(90, 30, 'SPACE') > speedAdvantage(90, 30, 'CENTRE'));
  assert.equal(speedAdvantage(1000, 0, 'SPACE'), .14);
  assert.equal(speedAdvantage(0, 1000, 'SPACE'), -.14);
  assert.equal(speedAdvantage(75, 50, 'WIDE'), -speedAdvantage(50, 75, 'WIDE'));
});

test('offside evaluates the receiver, ignores back passes and cannot be fixed by a trait on the passer', () => {
  const input = actionInput(), receiver = input.home.players.find(p => p.position === 'ST');
  receiver.coordinates = { x: 50, y: 82 };
  const context = { route: 'SPACE', defensiveLine: 85, offsideTrap: true, passerDepth: 55 };
  const ordinary = offsideProbability(receiver, context);
  input.home.players[6].traits.beats_offside = 1;
  assert.equal(offsideProbability(receiver, context), ordinary);
  receiver.traits.beats_offside = 1;
  assert.ok(offsideProbability(receiver, context) < ordinary);
  assert.equal(offsideProbability(receiver, { ...context, route: 'CENTRE', passerDepth: 95 }), 0);
  assert.equal(offsideProbability(receiver, { ...context, passerDepth: 95 }), 0);
  assert.ok(ordinary > offsideProbability(receiver, { ...context, offsideTrap: false }));
});

test('long shots are preferences, preserve normal finishes and are available without a habit', () => {
  const p = actionInput().home.players[9]; p.coordinates = { x: 50, y: 84 };
  const context = { route: 'CENTRE', delivered: true, dribbled: false, setPiece: false, tempo: 50, passingStyle: 'MIXED' };
  p.traits.shoots_distance = 1;
  assert.equal(chooseContextualShot(p, context, () => .9).long, false);
  assert.equal(chooseContextualShot(p, context, () => .01).long, true);
  const box = longShotProbability(p, 'BOX');
  assert.ok(longShotProbability(p, 'DISTANCE') > box);
  p.instructions = ['WORK_BALL_INTO_BOX']; assert.ok(longShotProbability(p, 'BOX') < box);
  p.instructions = []; p.traits = {}; assert.ok(longShotProbability(p, 'EDGE') > 0);
});

test('first-time finishing needs a quick delivery and disappears after a dribble or for a long shot', () => {
  const p = actionInput().home.players[9]; p.coordinates = { x: 50, y: 84 }; p.traits.first_time_shots = 1;
  const context = { route: 'CENTRE', delivered: true, dribbled: false, setPiece: false, tempo: 70, passingStyle: 'DIRECT' };
  const rolls = () => { let n = 0; return () => n++ === 0 ? .9 : .1; };
  assert.equal(chooseContextualShot(p, context, rolls()).firstTime, true);
  for (const change of [{ dribbled: true }, { delivered: false }, { tempo: 40, passingStyle: 'SHORT' }]) {
    assert.equal(chooseContextualShot(p, { ...context, ...change }, rolls()).firstTime, false);
  }
  assert.equal(chooseContextualShot(p, context, () => .001).firstTime, false);
});

test('an early cross remains a meaningful delivery instruction and cannot produce a header after a dribble', () => {
  const p = actionInput().home.players[9]; p.coordinates = { x: 50, y: 84 };
  const context = { route: 'CENTRE', delivered: true, dribbled: false, setPiece: false, tempo: 50, passingStyle: 'MIXED' };
  assert.equal(chooseContextualShot(p, context, () => .6).header, false);
  assert.equal(chooseContextualShot(p, { ...context, earlyCross: true }, () => .6).header, true);
  assert.equal(chooseContextualShot(p, { ...context, earlyCross: true, dribbled: true }, () => .6).header, false);
});

test('coach picks a capable, familiar creator independent of list order and declines unsuitable forwards', () => {
  const bad = structuredClone(actionInput().home.players[9]); bad.id = 'bad'; bad.role = 'POACHER'; bad.traits.primary_style = 'POACHER';
  for (const key of ['pas', 'vis', 'fir', 'dec', 'cmp']) bad.attributes[key] = 10;
  const good = structuredClone(bad); good.id = 'good'; good.traits.primary_style = 'FALSE_NINE';
  for (const key of ['pas', 'vis', 'fir', 'dec', 'cmp']) good.attributes[key] = 90;
  const problem = { pressure: { total: 1 }, mitigationIds: ['M01'] };
  for (const players of [[bad, good], [good, bad]]) assert.equal(contextualPlayerAdjustment(players, problem).id, 'good');
  assert.equal(contextualPlayerAdjustment([bad], problem), null);
  good.status.fitness = 0;
  const rested = structuredClone(good); rested.id = 'rested'; rested.status.fitness = 100;
  assert.equal(contextualPlayerAdjustment([good, rested], problem).id, 'rested');
  const incompatible = structuredClone(rested); incompatible.id = 'aaa'; incompatible.traits.primary_style = 'POACHER';
  assert.equal(contextualPlayerAdjustment([incompatible, rested], problem).id, 'rested');
});

test('captain selection is deterministic and a dismissed captain is replaced by someone still playing', () => {
  const players = actionInput().home.players.filter(p => p.started);
  assert.equal(chooseCaptain(players).id, chooseCaptain([...players].reverse()).id);
  let observed = false;
  for (let seed = 1; seed <= 32 && !observed; seed++) {
    const input = actionInput(seed), captain = input.home.players[1]; input.config.cardRate = 1;
    for (const p of input.home.players) {
      p.isCaptain = p.id === captain.id; p.mentality.temperament = p.isCaptain ? 0 : 100;
      p.traits.dives_into_tackles = p.isCaptain ? 1 : 0;
    }
    for (const c of input.home.coaches) c.attributes.discipline = 0;
    const result = simulateMatchEngine(input);
    if (!result.home.players.find(p => p.player.id === captain.id).stats.redCards) continue;
    observed = true;
    const marked = result.home.players.filter(p => p.player.isCaptain);
    assert.equal(marked.length, 1); assert.notEqual(marked[0].player.id, captain.id);
    assert.ok(marked[0].stats.minutes > 0); assert.equal(marked[0].stats.leftMinute, null);
  }
  assert.ok(observed, 'exercise an actual captain dismissal');
});

test('a tired captain hands over the armband after substitution and an unused reserve cannot become captain', () => {
  const input = actionInput(73), captain = input.home.players[1];
  for (const p of input.home.players) {
    p.isCaptain = p.id === captain.id;
    if (p.started) p.status.fitness = 0;
  }
  const result = simulateMatchEngine(input);
  const outgoing = result.home.players.find(p => p.player.id === captain.id);
  assert.ok(outgoing.stats.leftMinute !== null); assert.equal(outgoing.stats.redCards, 0);
  const marked = result.home.players.filter(p => p.player.isCaptain);
  assert.equal(marked.length, 1); assert.notEqual(marked[0].player.id, captain.id);
  assert.ok(marked[0].stats.minutes > 0); assert.equal(marked[0].stats.leftMinute, null);
});

test('a captain injured without a legal replacement still hands over the armband', () => {
  let observed = false;
  for (let seed = 1; seed <= 64 && !observed; seed++) {
    const input = actionInput(seed); input.config.injuryRate = .008;
    input.home.players = input.home.players.filter(p => p.started);
    const captain = input.home.players[1];
    for (const p of input.home.players) {
      p.isCaptain = p.id === captain.id; p.mentality.injury_proneness = p.isCaptain ? 100 : 0;
    }
    const result = simulateMatchEngine(input);
    if (!result.home.players.find(p => p.player.id === captain.id).stats.injured) continue;
    observed = true;
    const marked = result.home.players.filter(p => p.player.isCaptain);
    assert.equal(marked.length, 1); assert.notEqual(marked[0].player.id, captain.id);
    assert.ok(marked[0].stats.minutes > 0); assert.equal(marked[0].stats.leftMinute, null);
  }
  assert.ok(observed, 'exercise an injury with no substitute');
});

test('a completed open-play pass names its receiver and dribbling/shooting follows that player', () => {
  const result = simulateMatchEngine(actionInput(42));
  let passes = 0, dribbles = 0, shots = 0;
  for (let i = 0; i < result.events.length; i++) {
    const event = result.events[i];
    if (event.eventType !== 'PASS_COMPLETED') continue;
    passes++; assert.ok(event.relatedPlayerId); assert.notEqual(event.playerId, event.relatedPlayerId);
    for (let j = i + 1; j < result.events.length && result.events[j].eventType !== 'PASS_COMPLETED'; j++) {
      const next = result.events[j];
      if (next.eventType === 'DRIBBLE' && next.clubId === event.clubId) {
        assert.equal(next.playerId, event.relatedPlayerId); dribbles++;
      }
      if (Object.hasOwn(next.data, 'firstTime') && next.clubId === event.clubId) {
        // Foul restarts are separate possessions and have no receiver attached.
        if (result.events.slice(i + 1, j).some(e => e.eventType === 'FOUL')) break;
        assert.equal(next.playerId, event.relatedPlayerId); shots++;
      }
      if (['INTERCEPTION', 'FOUL', 'OFFSIDE', 'PERIOD_END', 'HALF_TIME'].includes(next.eventType)) break;
    }
  }
  assert.ok(passes && dribbles && shots);
});

test('PAC changes actual dribble success over paired home/away seeds without changing other skills', t => {
  let lowWon = 0, lowAttempts = 0, highWon = 0, highAttempts = 0;
  for (let seed = 17000; seed < 17064; seed++) {
    const low = actionInput(seed), high = actionInput(seed), side = seed % 2 ? 'home' : 'away';
    for (const p of low[side].players) p.attributes.pac = 10;
    for (const p of high[side].players) p.attributes.pac = 90;
    for (const [input, fast] of [[low, false], [high, true]]) {
      const result = simulateMatchEngine(input);
      const won = result[side].players.reduce((sum, p) => sum + p.stats.dribblesWon, 0);
      const attempts = result[side].players.reduce((sum, p) => sum + p.stats.dribbles, 0);
      if (fast) { highWon += won; highAttempts += attempts; } else { lowWon += won; lowAttempts += attempts; }
    }
  }
  assert.ok(highWon / highAttempts > lowWon / lowAttempts, `${highWon}/${highAttempts} vs ${lowWon}/${lowAttempts}`);
  t.diagnostic(`PAC 10: ${lowWon}/${lowAttempts}; PAC 90: ${highWon}/${highAttempts}`);
});

test('all thirty instructions still affect action outcomes in the new execution model', () => {
  const { TACTICAL_RULEBOOK_V2: book } = require('../dist/modules/matches/tactical-rulebook-v2');
  const { setFormation } = require('./helpers/tactical-fixture.cjs');
  const { defensivePolicy } = require('../dist/modules/matches/player-decision-policy');
  const seeds = [7, 23, 41, 67, 81, 98, 123, 187];
  const setup = seed => {
    const input = actionInput(seed); input.config.cardRate = 1;
    setFormation(input.home, '433_ATT'); setFormation(input.away, '442_CLASS');
    return input;
  };
  const summary = r => digest([r.events, r.home.statistics, r.away.statistics]);
  const baseline = seeds.map(seed => summary(simulateMatchEngine(setup(seed))));
  for (const code of book.instructions) {
    let changes = 0;
    for (const [i, seed] of seeds.entries()) {
      const input = setup(seed); for (const p of input.home.players) p.instructions = [code];
      changes += summary(simulateMatchEngine(input)) !== baseline[i] ? 1 : 0;
    }
    if (['FORCE_INSIDE', 'FORCE_OUTSIDE'].includes(code)) {
      assert.ok(defensivePolicy([code], code === 'FORCE_INSIDE' ? 'WIDE' : 'CENTRE').routePenalty > 0);
    } else assert.ok(changes > 0, `${code} must still affect actions`);
  }
});

test('2.5 calibration reports preserve counters while player strength, fatigue and counterplay can overcome them', () => {
  const { TACTICAL_RULEBOOK_V2: book } = require('../dist/modules/matches/tactical-rulebook-v2');
  const fingerprint = require('../scripts/tactical-source-fingerprint.cjs');
  const read = name => {
    const [r] = require(`./fixtures/tactical-actions-${name}-validation.json`);
    assert.equal(r.engine, '2.5.0'); assert.equal(r.executionModel, 'contextual_actions_v1');
    assert.equal(r.playerFitModel, 'position_role_v1'); assert.equal(r.hash, book.hash);
    assert.equal(r.sourceHash, fingerprint('contextual_actions_v1')); assert.equal(r.guideHash, fingerprint.guideHash());
    assert.equal(r.matches, r.pairs.length * r.samples * 2);
    return r;
  };
  const guide = read('guide'), all = read('all-pairs');
  assert.ok(guide.samples >= 64 && guide.startSeed >= 19000); assert.equal(guide.pairs.length, 16);
  assert.equal(all.pairs.length, 76); assert.ok(all.samples >= 16 && all.startSeed >= 20000);
  for (const r of [guide, all]) assert.ok(r.winRate > .60 && r.winRate < .85, `${r.suite}: ${r.winRate}`);
  for (const pair of guide.pairs) assert.ok(pair.wins / (guide.samples * 2) > .60, `${pair.favored}/${pair.opponent}`);
  const baseline = read('scenario-baseline');
  for (const scenario of ['counterplay', 'stronger_opponent', 'tired_favored', 'weak_staff']) {
    const r = read(scenario);
    assert.equal(r.startSeed, baseline.startSeed); assert.equal(r.samples, baseline.samples); assert.equal(r.matches, 512);
    assert.ok(r.winRate < baseline.winRate, `${scenario}: ${r.winRate} vs baseline ${baseline.winRate}`);
    if (scenario === 'counterplay') assert.ok(r.winRate < .65);
  }
});
