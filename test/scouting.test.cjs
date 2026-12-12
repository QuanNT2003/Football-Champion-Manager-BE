const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { scoutingRules, scoutQuality, normalizeFilters, searchScope, preferenceScope, recruitmentNeeds, REPORT_ACCESS_MS } = require('../dist/modules/scouting/scouting.rules');
const { ScoutingService } = require('../dist/modules/scouting/scouting.service');
const { PlayersService } = require('../dist/modules/players/players.service');
const { PlayersController } = require('../dist/modules/players/players.controller');

test('centre progression spans five to two real days with increasing reach and capacity', () => {
  assert.equal(scoutingRules(1).durationHours, 120);
  assert.equal(scoutingRules(10).durationHours, 48);
  for (let level = 2; level <= 10; level++) {
    const previous = scoutingRules(level - 1), current = scoutingRules(level);
    assert.ok(current.durationHours < previous.durationHours);
    assert.ok(current.maxOvr >= previous.maxOvr && current.maxWage > previous.maxWage && current.playerCount > previous.playerCount);
  }
  assert.equal(scoutingRules(999).level, 10);
  assert.equal(REPORT_ACCESS_MS, 3 * 86400000);
});
test('scout attributes improve suitability without guaranteeing every report', () => {
  const attrs = value => ({ judge_ability: value, judge_potential: value, tac_knowledge: value, scout_network: value });
  assert.equal(scoutQuality(attrs(100)).suitabilityChance, 95);
  assert.ok(scoutQuality(attrs(80)).suitabilityChance > scoutQuality(attrs(20)).suitabilityChance);
});
test('filter validation rejects malformed JSON, IDs, inverted bounds and unsafe skill fields', () => {
  for (const value of [null, [], { minAge: 30, maxAge: 20 }, { minPrice: -1 }, { nationalityId: 'abc' }, { maxWage: Infinity }, { attributes: { unknown: 90 } }, { attributes: [90] }, { attributes: { pac: 101 } }]) assert.throws(() => normalizeFilters(value));
  assert.deepEqual(normalizeFilters({ attributes: { '1': 70 }, maxAge: 24 }), { attributes: { pac: 70 }, maxAge: 24 });
});
test('default scope searches unlisted and listed players in the same world, excluding own and parent-loaned players', () => {
  const scope = searchScope(7n, 3n, normalizeFilters({}), scoutingRules(1));
  assert.equal(scope.world_id, 7n);
  assert.deepEqual(scope.AND[0], { OR: [{ current_club_id: null }, { current_club_id: { not: 3n } }] });
  assert.equal(JSON.stringify(scope.AND.slice(1), (_, v) => typeof v === 'bigint' ? String(v) : v).includes('is_transfer_listed'), false);
  assert.equal(scope.AND[2].player_contracts.none.salary.gt, 10000);
  assert.equal(scope.AND[3].player_contracts.none.parent_club_id, 3n);
});
test('failed reports keep nationality, position, listing and centre ceilings while relaxing preferences', () => {
  const filters = normalizeFilters({ status: 'UNLISTED', position: 'DEF', nationalityId: '6', maxAge: 23, maxPrice: 10000, minOvr: 60, attributes: { pac: 70 } });
  const scope = searchScope(1n, 2n, filters, scoutingRules(2));
  assert.equal(scope.nationality_id, 6n);
  assert.ok(scope.AND.some(row => row.player_positions?.some.positions.code.in.includes('CB')));
  assert.deepEqual(preferenceScope(filters).age, { gte: undefined, lte: 23 });
  assert.equal(preferenceScope(filters).player_attributes.pac.gte, 70);
});
test('coach depth accounts for formation slot counts and never double-counts a versatile player', () => {
  const slots = ['GK', 'CB', 'CB', 'ST'].map(code => ({ positions: { code } }));
  const roster = [{ ovr: 70, player_positions: ['CB', 'ST'].map(code => ({ positions: { code }, is_preferred: code === 'CB' })) }];
  const needs = recruitmentNeeds(slots, roster);
  assert.equal(needs.reduce((sum, row) => sum + row.available, 0), 1);
  assert.equal(needs.find(row => row.position === 'CB').required, 4);
  assert.equal(needs.find(row => row.position === 'ST').minOvr, 70);
});

function completionFixture({ suitable = true, count = 3, late = 0, empty = false } = {}) {
  const deadline = new Date('2026-12-10T00:00:00Z');
  const job = { id: 1n, club_id: 3n, filters: { maxAge: 23, attributes: {} }, level_snapshot: 2, player_count: count, suitability_chance: suitable ? 100 : 0, end_date: deadline, status: 'IN_PROGRESS', clubs: { world_id: 7n } };
  const reports = [], queried = [];
  const pool = [1n, 2n, 3n].map(id => ({ id, ovr: 60, potential: 80, market_value: 1000 }));
  const candidates = where => pool.filter(p => !where.AND[1].id.notIn.includes(p.id));
  const tx = {
    scouting_assignments: {
      findMany: async () => job.status === 'IN_PROGRESS' ? [job] : [],
      update: async ({ data }) => Object.assign(job, data),
    },
    players: {
      count: async ({ where }) => { queried.push(where); return empty ? 0 : candidates(where).length; },
      findFirst: async ({ where, skip }) => candidates(where)[skip],
    },
    scouting_reports: { create: async ({ data }) => { reports.push(data); } },
  };
  const service = new ScoutingService({});
  return { service, tx, job, reports, queried, now: new Date(deadline.getTime() + late) };
}
test('completion saves distinct reports exactly once and starts access at the scheduled deadline', async () => {
  const f = completionFixture({ late: 2 * 86400000 });
  await f.service.completeDue(f.tx, 3n, f.now);
  await f.service.completeDue(f.tx, 3n, f.now);
  assert.equal(f.reports.length, 3);
  assert.equal(new Set(f.reports.map(r => r.player_id)).size, 3);
  assert.ok(f.reports.every(r => r.is_suitable && r.created_at === f.job.end_date));
  assert.equal(f.reports[0].expires_at.getTime(), f.job.end_date.getTime() + REPORT_ACCESS_MS);
  assert.equal(f.job.status, 'COMPLETED');
});
test('low-quality searches can return explicitly unmatched older or expensive players', async () => {
  const f = completionFixture({ suitable: false });
  await f.service.completeDue(f.tx, 3n, f.now);
  assert.ok(f.reports.every(r => !r.is_suitable && r.report === 'PREFERENCES_NOT_MET'));
  assert.deepEqual(f.queried[0].AND[2], { NOT: { age: { gte: undefined, lte: 23 } } });
});
test('an empty player pool completes with zero reports and retries cannot invent players', async () => {
  const f = completionFixture({ empty: true });
  await f.service.completeDue(f.tx, 3n, f.now);
  assert.equal(f.reports.length, 0);
  assert.equal(f.job.status, 'COMPLETED');
});
test('legacy jobs without criteria never fabricate new reports', async () => {
  const f = completionFixture(); f.job.filters = null;
  await f.service.completeDue(f.tx, 3n, f.now);
  assert.equal(f.reports.length, 0);
});

function startFixture({ owner = 9n, active = false, scout = true } = {}) {
  let created;
  const tx = { $queryRaw: async () => [],
    clubs: { findUnique: async () => ({ id: 3n, world_id: 7n, owner_user_id: owner, facilities: [{ facility_levels: { level: 10 } }] }) },
    scouting_assignments: { findMany: async () => [], findFirst: async () => active ? { id: 99n } : null, create: async ({ data }) => { created = { ...data, id: 1n }; return created; } },
    staff_contracts: { findMany: async () => scout ? [{ staff_id: 4n, role: 'SCOUT', staff: { name: 'Scout', staff_attributes: null } }] : [] },
  };
  return { service: new ScoutingService({ $transaction: work => work(tx) }), created: () => created };
}
test('start checks actual club owner, active assignment and contracted scout', async () => {
  for (const opts of [{ owner: 8n }, { active: true }, { scout: false }]) {
    const f = startFixture(opts);
    await assert.rejects(f.service.start(9n, 3n, { staffId: '4', filters: {} }));
    assert.equal(f.created(), undefined);
  }
});
test('start snapshots level and scout quality so later upgrades cannot reroll a job', async () => {
  const f = startFixture(); await f.service.start(9n, 3n, { staffId: '4', filters: { maxAge: 23 } });
  const job = f.created();
  assert.equal(job.level_snapshot, 10); assert.equal(job.player_count, 12); assert.equal(job.suitability_chance, 46);
  assert.equal(job.end_date - job.start_date, 48 * 3600000);
});

function profileFixture(expiresAt, allowedClub = 3n) {
  const contract = { id: 1n, club_id: 10n, salary: 2000 };
  const player = { id: 7n, current_club_id: 10n, world_id: 1n, age: 22, player_positions: [], ovr: 70,
    player_status: { fatigue: 20, match_sharpness: 70 }, player_statistics: [], match_players: [], transfers: [], player_attribute_history: [], player_contracts: [contract] };
  const db = {
    players: { findUnique: async () => player }, player_contracts: { findFirst: async () => null },
    scouting_reports: { findFirst: async ({ where }) => expiresAt && expiresAt > where.expires_at.gt && where.scouting_assignments.club_id === allowedClub ? { expires_at: expiresAt } : null },
    server_timeline: { findUnique: async () => null }, attributes: { findMany: async () => [] }, seasons: { findMany: async () => [] }, injuries: { findMany: async () => [] }, match_players: { findMany: async () => [] },
  };
  return new PlayersService(db);
}
test('a current scouting report unlocks confidential fields without granting ownership', async () => {
  const profile = await profileFixture(new Date(Date.now() + 60000)).getPlayerById(7n, 3n);
  assert.equal(profile.is_own_club, false); assert.equal(profile.can_view_confidential, true);
  assert.equal(profile.contract.salary, 2000); assert.equal(profile.status.fatigue, 20);
});
test('expired, foreign-club and anonymous reports never unlock a profile', async () => {
  for (const [expiry, viewer] of [[new Date(Date.now() - 1), 3n], [new Date(Date.now() + 60000), 4n], [new Date(Date.now() + 60000), undefined]]) {
    const profile = await profileFixture(expiry).getPlayerById(7n, viewer);
    assert.equal(profile.can_view_confidential, false); assert.equal(profile.contract, null); assert.equal(profile.status.fatigue, undefined);
  }
});
test('player endpoint ignores forged viewerClubId and uses only verified authentication', async () => {
  const calls = [];
  const controller = new PlayersController({ getPlayerById: (...args) => { calls.push(args); } }, {});
  await controller.getPlayerById('7', '3');
  await controller.getPlayerById('7', '3', { id: '9', clubId: '4' });
  assert.deepEqual(calls, [[7n, undefined], [7n, 4n]]);
});
