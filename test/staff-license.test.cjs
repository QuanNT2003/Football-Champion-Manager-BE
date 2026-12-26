const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { LICENSES, nextCourse, applyLicenseGains, defaultWeights } = require('../dist/modules/staff-licenses/staff-license.rules');
const { StaffLicenseService } = require('../dist/modules/staff-licenses/staff-license.service');

test('each next license takes longer and gives a larger gain', () => {
  const steps = LICENSES.slice(0, -1).map(nextCourse);
  assert.deepEqual(steps.map(step => step.target), ['D', 'C', 'B', 'A', 'PRO']);
  assert.deepEqual(steps.map(step => step.days), [2, 3, 5, 8, 12]);
  assert.deepEqual(steps.map(step => step.gain), [4, 5, 6, 7, 8]);
  assert.deepEqual(steps.map(step => step.cost), [50000, 100000, 200000, 400000, 800000]);
  assert.equal(nextCourse('PRO'), null);
  assert.equal(nextCourse('UNKNOWN'), null);
});

test('gains respect both attribute and OVR potential without lowering existing values', () => {
  const weights = [
    { key: 'attacking', weight: 2, keyAttribute: true },
    { key: 'defending', weight: 1, keyAttribute: false },
    { key: 'tactical', weight: 1, keyAttribute: true },
  ];
  const result = applyLicenseGains(63, 65, { attacking: 64, defending: 62, tactical: 70 }, 6, weights);
  assert.deepEqual(result.changes, { attacking: 1, defending: 2 });
  assert.deepEqual(result.updates, { attacking: 65, defending: 64 });
  assert.equal(result.ovrAfter, 64);
  assert.deepEqual(applyLicenseGains(65, 65, { attacking: 64 }, 6, weights).updates, {});
  assert.equal(applyLicenseGains(70, 65, { attacking: 64 }, 6, weights).ovrAfter, 70);
  assert.equal(applyLicenseGains(60, 0, {}, 6, weights).ovrAfter, 60);
});

function fixture() {
  const state = {
    club: { id: 10n, world_id: 9n, owner_user_id: 100n },
    timeline: { world_id: 9n, world_day: 35 },
    person: { id: 1n, world_id: 9n, staff_type: 'COACH', coaching_license: 'B', ovr: 60, potential: 68,
      staff_attributes: { attacking: 60, defending: 60 } },
    contract: { id: 2n, club_id: 10n, staff_id: 1n, status: 'ACTIVE' }, courses: [],
    account: { id: 3n, balance_cash: 1000000 }, transactions: [],
  };
  const tx = {
    $queryRaw: async () => [],
    clubs: { findUnique: async () => state.club },
    server_timeline: { findUnique: async () => state.timeline },
    staff: {
      findUnique: async () => state.person,
      update: async ({ data }) => Object.assign(state.person, data),
    },
    staff_contracts: {
      findFirst: async ({ where }) => state.contract && Object.entries(where).every(([key, value]) => state.contract[key] === value)
        ? { ...state.contract, staff: state.person } : null,
      findMany: async () => state.contract ? [{ staff: state.person }] : [],
    },
    staff_attributes: { upsert: async ({ update }) => Object.assign(state.person.staff_attributes, update) },
    staff_role_attributes: { findMany: async () => [] },
    financial_accounts: {
      findFirst: async () => state.account,
      updateMany: async ({ where, data }) => {
        if (state.account.balance_cash < where.balance_cash.gte) return { count: 0 };
        state.account.balance_cash -= data.balance_cash.decrement;
        return { count: 1 };
      },
    },
    financial_transactions: { create: async ({ data }) => { state.transactions.push(data); } },
    staff_license_courses: {
      findFirst: async ({ where }) => state.courses.find(row => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null,
      findMany: async ({ where, distinct }) => distinct ? [...state.courses].reverse() : state.courses.filter(row =>
        row.status === where.status && row.end_world_day <= where.end_world_day.lte),
      create: async ({ data }) => {
        const row = { id: BigInt(state.courses.length + 1), status: 'IN_PROGRESS', results: null, completed_world_day: null, ...data };
        state.courses.push(row);
        return row;
      },
      update: async ({ where, data }) => Object.assign(state.courses.find(row => row.id === where.id), data),
    },
  };
  let tail = Promise.resolve();
  const prisma = { ...tx, $transaction: work => {
    const result = tail.then(() => work(tx));
    tail = result.catch(() => {});
    return result;
  } };
  return { state, service: new StaffLicenseService(prisma) };
}

test('training completes once after the required world days, even across seasons', async () => {
  const { state, service } = fixture();
  const started = await service.start(100n, 10n, 1n);
  assert.deepEqual(started, { id: '1', to: 'A', endDay: 43, cost: 400000 });
  assert.equal(state.account.balance_cash, 600000);
  assert.equal(state.transactions.length, 1);
  assert.equal(state.transactions[0].amount, 400000);
  assert.equal(state.transactions[0].type, 'STAFF_LICENSE_COURSE');
  await assert.rejects(service.start(100n, 10n, 1n), /đang tham gia/);
  state.timeline.world_day = 42;
  await service.processDue(9n);
  assert.equal(state.person.coaching_license, 'B');
  state.timeline.world_day = 43;
  await service.processDue(9n);
  assert.equal(state.person.coaching_license, 'A');
  assert.equal(state.person.ovr, 66);
  assert.equal(state.courses[0].status, 'COMPLETED');
  assert.equal(state.courses[0].results.gains.attacking, 7);
  await service.processDue(9n);
  assert.equal(state.person.ovr, 66);
  assert.equal((await service.getCourses(100n, 10n)).staff[0].next.target, 'PRO');
});

test('courses require club ownership and an active contract, and cancel after departure', async () => {
  const { state, service } = fixture();
  await assert.rejects(service.start(101n, 10n, 1n), /không quản lý/);
  await assert.rejects(service.start(100n, 10n, 3n), /không thuộc/);
  await service.start(100n, 10n, 1n);
  state.contract = null;
  state.timeline.world_day = 43;
  await service.processDue(9n);
  assert.equal(state.courses[0].status, 'CANCELLED');
  assert.equal(state.person.coaching_license, 'B');
});

test('a staff member at potential can earn the next license without gaining attributes', async () => {
  const { state, service } = fixture();
  state.person.potential = state.person.ovr;
  await service.start(100n, 10n, 1n);
  state.timeline.world_day = 43;
  await service.processDue(9n);
  assert.equal(state.person.coaching_license, 'A');
  assert.equal(state.person.ovr, 60);
  assert.deepEqual(state.courses[0].results.gains, {});
  assert.ok(defaultWeights('PHYSIO').find(row => row.key === 'physiotherapy').keyAttribute);
});

test('concurrent requests create one course and PRO cannot start another', async () => {
  const { state, service } = fixture();
  const results = await Promise.allSettled([service.start(100n, 10n, 1n), service.start(100n, 10n, 1n)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(state.courses.length, 1);
  assert.equal(state.account.balance_cash, 600000);
  assert.equal(state.transactions.length, 1);
  state.person.coaching_license = 'PRO';
  await assert.rejects(service.start(100n, 10n, 1n), /bằng cao nhất/);
});

test('insufficient cash does not start a course or charge the account', async () => {
  const { state, service } = fixture();
  state.account.balance_cash = 399999;
  await assert.rejects(service.start(100n, 10n, 1n), /không đủ CASH/);
  assert.equal(state.account.balance_cash, 399999);
  assert.equal(state.courses.length, 0);
  assert.equal(state.transactions.length, 0);
});
