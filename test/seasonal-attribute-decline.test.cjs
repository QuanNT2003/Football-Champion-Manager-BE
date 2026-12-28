const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const {
  MIN_DECLINED_ATTRIBUTE_VALUE,
  planEndOfSeasonAttributeDecline,
} = require('../dist/modules/competitions/ai-club-maintenance.rules');
const { AiClubMaintenanceService } = require('../dist/modules/competitions/ai-club-maintenance.service');

function baseAttrs(val = 70) {
  return {
    pac: val, acc: val, sta: val, str: val, agi: val, bal: val, jum: val,
    fin: val, lsh: val, hea: val, dri: val, fir: val, pas: val, cro: val,
    tec: val, tac: val, mar: val, vis: val, dec: val, cmp: val, pos: val,
    otb: val, wor: val, gk_ref: val, gk_han: val, gk_aer: val, gk_ooo: val, gk_kic: val,
  };
}

test('aging decline hits outfielders at 30+ (grace for Model Professional >=90 until 34) and GKs at 33+', () => {
  // Outfield age 32, prof 30 -> declines physical attributes
  const lowProf = planEndOfSeasonAttributeDecline({
    age: 32, ovr: 70, positionCode: 'ST', professionalism: 30, determination: 50,
    appearances: 20, averageRating: 6.8, attributes: baseAttrs(70), positionWeights: [],
  }, () => 0.5);
  assert.equal(lowProf.hadAgingDecline, true);
  assert.equal(lowProf.hadPoorSeasonDecline, false);
  assert.ok(lowProf.drops.length >= 2);

  // Model Professional (prof 92) age 32 -> spared!
  const modelPro = planEndOfSeasonAttributeDecline({
    age: 32, ovr: 70, positionCode: 'ST', professionalism: 92, determination: 85,
    appearances: 25, averageRating: 7.2, attributes: baseAttrs(70), positionWeights: [],
  }, () => 0.5);
  assert.equal(modelPro.hadAgingDecline, false);
  assert.equal(modelPro.drops.length, 0);

  // GK age 31 -> NOT declining yet; GK age 34 -> declines!
  const gk31 = planEndOfSeasonAttributeDecline({
    age: 31, ovr: 70, positionCode: 'GK', professionalism: 50, determination: 50,
    appearances: 25, averageRating: 6.9, attributes: baseAttrs(70), positionWeights: [],
  }, () => 0.5);
  assert.equal(gk31.hadAgingDecline, false);

  const gk34 = planEndOfSeasonAttributeDecline({
    age: 34, ovr: 70, positionCode: 'GK', professionalism: 50, determination: 50,
    appearances: 25, averageRating: 6.9, attributes: baseAttrs(70), positionWeights: [],
  }, () => 0.5);
  assert.equal(gk34.hadAgingDecline, true);
  assert.ok(gk34.drops.length >= 2);
});

test('poor season decline hits any-age player with >=8 appearances and rating <6.0, respects floor 20', () => {
  // Young 22yo with 16 apps & 5.3 rating -> declines!
  const poorYoung = planEndOfSeasonAttributeDecline({
    age: 22, ovr: 65, positionCode: 'CM', professionalism: 45, determination: 45,
    appearances: 16, averageRating: 5.3, attributes: baseAttrs(65), positionWeights: [],
  }, () => 0.2);
  assert.equal(poorYoung.hadAgingDecline, false);
  assert.equal(poorYoung.hadPoorSeasonDecline, true);
  assert.ok(poorYoung.drops.length >= 2);
  for (const d of poorYoung.drops) {
    assert.equal(d.reason, 'POOR_SEASON');
    assert.ok(d.to >= MIN_DECLINED_ATTRIBUTE_VALUE && d.to < d.from);
  }

  // Young 22yo with only 5 apps & 5.1 rating -> NOT penalized (below 8-match threshold)
  const fewApps = planEndOfSeasonAttributeDecline({
    age: 22, ovr: 65, positionCode: 'CM', professionalism: 45, determination: 45,
    appearances: 5, averageRating: 5.1, attributes: baseAttrs(65), positionWeights: [],
  }, () => 0.5);
  assert.equal(fewApps.drops.length, 0);

  // Attributes already at floor 20 -> never drop below 20
  const floorTest = planEndOfSeasonAttributeDecline({
    age: 35, ovr: 20, positionCode: 'ST', professionalism: 20, determination: 20,
    appearances: 20, averageRating: 5.0, attributes: baseAttrs(20), positionWeights: [],
  }, () => 0.5);
  assert.equal(floorTest.drops.length, 0);
});

test('applySeasonalAttributeDecline updates both veteran and poor-season young players and recalculates OVR', async () => {
  const attrUpdates = [];
  const ovrUpdates = [];

  const players = [
    // Veteran 33yo (good season, declines from aging)
    {
      id: 1n, age: 33, ovr: 70,
      player_attributes: baseAttrs(70),
      player_mentality: { professionalism: 40, determination: 50 },
      player_positions: [{
        is_preferred: true,
        positions: {
          code: 'ST',
          position_attributes: [
            { attribute_id: 1n, multiplier: 1, is_key: true, attributes: { code: 'pac' } },
            { attribute_id: 2n, multiplier: 1, is_key: true, attributes: { code: 'acc' } },
            { attribute_id: 3n, multiplier: 1, is_key: true, attributes: { code: 'sta' } },
            { attribute_id: 4n, multiplier: 1, is_key: true, attributes: { code: 'str' } },
            { attribute_id: 5n, multiplier: 1, is_key: true, attributes: { code: 'agi' } },
            { attribute_id: 7n, multiplier: 1, is_key: true, attributes: { code: 'jum' } },
          ],
        },
      }],
    },
    // Young 21yo (poor season: 14 apps, avg 5.4 -> declines from poor season)
    {
      id: 2n, age: 21, ovr: 65,
      player_attributes: baseAttrs(65),
      player_mentality: { professionalism: 40, determination: 40 },
      player_positions: [{
        is_preferred: true,
        positions: {
          code: 'CM',
          position_attributes: [
            { attribute_id: 13n, multiplier: 1, is_key: true, attributes: { code: 'pas' } },
            { attribute_id: 18n, multiplier: 1, is_key: true, attributes: { code: 'vis' } },
            { attribute_id: 19n, multiplier: 1, is_key: true, attributes: { code: 'dec' } },
          ],
        },
      }],
    },
  ];

  const prisma = {
    player_statistics: {
      findMany: async () => [
        { player_id: 1n, appearances: 20, average_rating: 7.1 },
        { player_id: 2n, appearances: 14, average_rating: 5.4 },
      ],
    },
    players: {
      findMany: async ({ select }) => (select?.player_attributes ? players : players.map((p) => ({ id: p.id }))),
      update: async ({ where, data }) => { ovrUpdates.push({ id: where.id, ...data }); return data; },
    },
    player_attributes: {
      update: async ({ where, data }) => { attrUpdates.push({ playerId: where.player_id, data }); return data; },
    },
  };

  const service = new AiClubMaintenanceService(prisma);
  const res = await service.applySeasonalAttributeDecline(1n, 3n, () => 0.3);

  assert.equal(res.playersChecked, 2);
  assert.equal(res.agingDeclinedCount, 1);
  assert.equal(res.poorSeasonDeclinedCount, 1);
  assert.ok(res.totalAttributeDrops >= 4);
  assert.equal(attrUpdates.length, 2);
  assert.ok(ovrUpdates.length >= 1);
  assert.ok(ovrUpdates.every((u) => u.ovr < 70));
});
