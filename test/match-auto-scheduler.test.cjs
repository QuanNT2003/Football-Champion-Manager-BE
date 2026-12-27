const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const {
  MatchAutoSchedulerService,
  formatUtcClock,
} = require('../dist/modules/matches/match-auto-scheduler.service');

test('formatUtcClock formats UTC wall time as HH:mm:ss', () => {
  assert.equal(formatUtcClock(new Date('2026-12-27T03:05:09.123Z')), '03:05:09');
  assert.equal(formatUtcClock(new Date('2026-12-27T00:00:00.000Z')), '00:00:00');
  assert.equal(formatUtcClock(new Date('2026-12-27T23:59:59.999Z')), '23:59:59');
});

test('processDueMatches compares kickoff_time with CAST(? AS TIME) using UTC clock and season_day', async () => {
  const queries = [];
  const simulated = [];
  let call = 0;

  const prisma = {
    seasons: {
      findMany: async () => [
        { id: 1n, current_day: 3, server_timeline: [{ is_paused: false }] },
        { id: 2n, current_day: 5, server_timeline: [{ is_paused: true }] },
      ],
    },
    $queryRaw: async (sql) => {
      queries.push(sql);
      call++;
      if (call === 1) return [{ id: 101n }, { id: 102n }];
      return [];
    },
  };
  const simulator = {
    simulateMatch: async (id) => {
      simulated.push(id);
    },
  };

  const service = new MatchAutoSchedulerService(prisma, simulator);
  service.logger = { log() {}, error() {} };

  await service.processDueMatches(new Date('2026-12-27T03:55:28.000Z'));

  assert.deepEqual(simulated, [101n, 102n]);
  assert.equal(queries.length, 2);
  const firstSql = queries[0].strings.join('?');
  assert.match(firstSql, /season_day < \?/);
  assert.match(firstSql, /season_day = \? AND kickoff_time <= CAST\(\? AS TIME\)/);
  assert.ok(queries[0].values.includes('03:55:28'));
  assert.ok(queries[0].values.includes(1n));
  assert.ok(!queries[0].values.includes(2n), 'paused season must be excluded');
});

test('processDueMatches skips failed matches within the same tick and retries on next tick', async () => {
  const queries = [];
  const attempts = [];
  let failOnce = true;
  const remaining = [201n, 202n];

  const prisma = {
    seasons: {
      findMany: async () => [{ id: 1n, current_day: 3, server_timeline: [{ is_paused: false }] }],
    },
    $queryRaw: async (sql) => {
      queries.push(sql);
      const skip = new Set(sql.values.filter(v => typeof v === 'bigint' && v !== 1n));
      return remaining.filter(id => !skip.has(id)).map(id => ({ id }));
    },
  };
  const simulator = {
    simulateMatch: async (id) => {
      attempts.push(id);
      if (id === 201n && failOnce) {
        failOnce = false;
        throw new Error('temporary failure');
      }
      const idx = remaining.indexOf(id);
      if (idx >= 0) remaining.splice(idx, 1);
    },
  };

  const service = new MatchAutoSchedulerService(prisma, simulator);
  const errors = [];
  service.logger = { log() {}, error(msg) { errors.push(msg); } };

  await service.processDueMatches(new Date('2026-12-27T04:00:00.000Z'));
  assert.deepEqual(attempts, [201n, 202n]);
  assert.equal(errors.length, 1);
  assert.deepEqual(remaining, [201n]);
  assert.match(queries[1].strings.join('?'), /id NOT IN/);

  await service.processDueMatches(new Date('2026-12-27T04:01:00.000Z'));
  assert.deepEqual(attempts, [201n, 202n, 201n]);
  assert.deepEqual(remaining, []);
});

test('onApplicationBootstrap triggers processDueMatches without blocking startup', async () => {
  let resolveRun;
  const started = new Promise(resolve => { resolveRun = resolve; });
  const service = new MatchAutoSchedulerService({}, {});
  let finished = false;
  service.processDueMatches = async () => {
    await started;
    finished = true;
  };

  const ret = service.onApplicationBootstrap();
  assert.equal(ret, undefined);
  assert.equal(finished, false);
  resolveRun();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, true);
});
