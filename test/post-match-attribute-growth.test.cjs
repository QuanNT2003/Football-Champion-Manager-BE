const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const {
  POST_MATCH_ATTRIBUTE_POOLS,
  planPostMatchAttributeGains,
  postMatchAttributeGainCount,
} = require('../dist/modules/matches/match-result.rules');
const { MatchResultService } = require('../dist/modules/matches/match-result.service');

function baseAttrs(val = 60) {
  return {
    pac: val, acc: val, sta: val, str: val, agi: val, bal: val, jum: val,
    fin: val, lsh: val, hea: val, dri: val, fir: val, pas: val, cro: val,
    tec: val, tac: val, mar: val, vis: val, dec: val, cmp: val, pos: val,
    otb: val, wor: val, gk_ref: val, gk_han: val, gk_aer: val, gk_ooo: val, gk_kic: val,
  };
}

test('postMatchAttributeGainCount scales 2–5 by match rating/MOTM and caps veterans (>30) at 2', () => {
  assert.equal(postMatchAttributeGainCount(7.4, false, 22), 0);
  assert.equal(postMatchAttributeGainCount(7.5, false, 22), 2);
  assert.equal(postMatchAttributeGainCount(8.0, false, 22), 3);
  assert.equal(postMatchAttributeGainCount(8.6, false, 22), 4);
  assert.equal(postMatchAttributeGainCount(8.6, true, 22), 5);
  assert.equal(postMatchAttributeGainCount(9.1, false, 22), 5);

  // Veterans (>30) capped at 2
  assert.equal(postMatchAttributeGainCount(9.2, true, 32), 2);
  assert.equal(postMatchAttributeGainCount(7.6, false, 31), 2);
});

test('planPostMatchAttributeGains respects >=30m, position pool, potential ceiling, and veteran non-physical rule', () => {
  // < 30 minutes -> 0 gains
  const shortRun = planPostMatchAttributeGains({
    rating: 8.8, minutes: 25, isMotm: true, age: 21, ovr: 60, potential: 75,
    positionCode: 'ST', attributes: baseAttrs(60), positionWeights: [], seed: 123,
  });
  assert.equal(shortRun.gains.length, 0);

  // Already at potential ceiling -> 0 gains
  const capped = planPostMatchAttributeGains({
    rating: 9.0, minutes: 90, isMotm: true, age: 24, ovr: 70, potential: 70,
    positionCode: 'ST', attributes: baseAttrs(70), positionWeights: [], seed: 123,
  });
  assert.equal(capped.gains.length, 0);

  // Excellent GK (8.6 + MOTM) -> 5 GK-pool gains (+1 each)
  const gkPlan = planPostMatchAttributeGains({
    rating: 8.6, minutes: 90, isMotm: true, age: 22, ovr: 60, potential: 80,
    positionCode: 'GK', attributes: baseAttrs(60), positionWeights: [], seed: 42,
  });
  assert.equal(gkPlan.gains.length, 5);
  for (const g of gkPlan.gains) {
    assert.ok(POST_MATCH_ATTRIBUTE_POOLS.GK.includes(g.attribute));
    assert.equal(g.from, 60);
    assert.equal(g.to, 61);
  }

  // Veteran ST (age 33) -> max 2 gains and NEVER pac/acc/sta
  const vetPlan = planPostMatchAttributeGains({
    rating: 9.2, minutes: 90, isMotm: true, age: 33, ovr: 65, potential: 75,
    positionCode: 'ST', attributes: baseAttrs(65), positionWeights: [], seed: 999,
  });
  assert.equal(vetPlan.gains.length, 2);
  for (const g of vetPlan.gains) {
    assert.ok(!['pac', 'acc', 'sta'].includes(g.attribute));
  }
});

test('MatchResultService applies post-match attribute growth and logs player_attribute_history for competitive matches', async () => {
  const updatedAttrs = [];
  const updatedPlayers = [];
  const createdHistory = [];

  const service = new MatchResultService();
  const tx = {
    players: {
      findMany: async () => [{
        id: 101n,
        age: 21,
        ovr: 60,
        potential: 75,
        player_attributes: baseAttrs(60),
        player_positions: [{
          is_preferred: true,
          positions: {
            code: 'ST',
            position_attributes: [
              { attribute_id: 8n, multiplier: 1, is_key: true, attributes: { code: 'fin' } },
              { attribute_id: 22n, multiplier: 1, is_key: true, attributes: { code: 'otb' } },
              { attribute_id: 11n, multiplier: 1, is_key: true, attributes: { code: 'dri' } },
            ],
          },
        }],
      }],
      update: async ({ where, data }) => { updatedPlayers.push({ id: where.id, ...data }); return data; },
    },
    attributes: {
      findMany: async () => Object.keys(baseAttrs(60)).map((code, idx) => ({ id: BigInt(idx + 1), code })),
    },
    player_attributes: {
      update: async ({ where, data }) => { updatedAttrs.push({ playerId: where.player_id, data }); return data; },
    },
    player_attribute_history: {
      createMany: async ({ data }) => { createdHistory.push(...data); return { count: data.length }; },
    },
  };

  await service.applyPostMatchAttributeGrowth(
    tx,
    { id: 55n, match_type: 'COMPETITIVE' },
    {},
    {
      seed: 12345,
      motmPlayerId: '101',
      home: {
        players: [
          { player: { id: '101', position: 'ST' }, finalPosition: 'ST', stats: { minutes: 90, rating: 8.6 } }, // Excellent + MOTM -> +5 attributes!
          { player: { id: '102', position: 'CM' }, finalPosition: 'CM', stats: { minutes: 90, rating: 5.1 } }, // Poor rating -> NOT penalized, 0 changes!
        ],
      },
      away: { players: [] },
    },
  );

  assert.equal(updatedAttrs.length, 1);
  assert.equal(updatedAttrs[0].playerId, 101n);
  assert.equal(Object.keys(updatedAttrs[0].data).length, 5);
  assert.equal(createdHistory.length, 5);
  assert.ok(createdHistory.every((h) => h.player_id === 101n && h.reason === 'MATCH:55:RATING:8.6'));
});
