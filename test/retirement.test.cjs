const test = require('node:test');
const assert = require('node:assert/strict');

const { RetirementService } = require('../dist/modules/competitions/retirement.service');
const { isPlayerRetired, isStaffRetired } = require('../dist/modules/competitions/ai-club-maintenance.rules');
const { TransfersService } = require('../dist/modules/transfers/transfers.service');
const { searchScope, scoutingRules } = require('../dist/modules/scouting/scouting.rules');

test('isPlayerRetired and isStaffRetired respect direct is_retired flag even without contracts or forced age', () => {
  assert.equal(isPlayerRetired({ is_retired: true, age: 34 }), true);
  assert.equal(isPlayerRetired({ is_retired: false, age: 34 }), false);
  assert.equal(isStaffRetired({ is_retired: true, age: 65 }), true);
  assert.equal(isStaffRetired({ is_retired: false, age: 65 }), false);
});

test('RetirementService retires players and staff across user clubs, AI clubs, and Free Agents and sets is_retired=true directly', async () => {
  const state = {
    seasons: [{ id: 5n, world_id: 1n, season_number: 5, total_days: 36, end_date: new Date('2027-05-01Z') }],
    clubs: [
      { id: 10n, world_id: 1n, name: 'User FC', owner_user_id: 99n },
      { id: 20n, world_id: 1n, name: 'AI FC', owner_user_id: null },
    ],
    players: [
      // User club 40yo veteran -> must retire + news
      {
        id: 101n, world_id: 1n, nationality_id: 3n, first_name: 'User', last_name: 'Legend',
        age: 40, ovr: 72, reputation: 4500, current_club_id: 10n, squad_number: 9, is_retired: false,
        player_mentality: { professionalism: 80, leadership: 85, determination: 80, temperament: 75, adaptability: 70 },
        player_positions: [{ is_preferred: true, positions: { code: 'CM' } }],
      },
      // AI club 40yo veteran -> must retire, no news
      {
        id: 102n, world_id: 1n, nationality_id: 3n, first_name: 'AI', last_name: 'Vet',
        age: 40, ovr: 55, reputation: 1200, current_club_id: 20n, squad_number: 4, is_retired: false,
        player_mentality: { professionalism: 30, leadership: 20, determination: 25 },
        player_positions: [{ is_preferred: true, positions: { code: 'CB' } }],
      },
      // Free Agent 40yo veteran -> must also retire with is_retired=true!
      {
        id: 103n, world_id: 1n, nationality_id: 3n, first_name: 'Free', last_name: 'Veteran',
        age: 40, ovr: 58, reputation: 1500, current_club_id: null, squad_number: null, is_retired: false,
        player_mentality: { professionalism: 35, leadership: 20, determination: 25 },
        player_positions: [{ is_preferred: true, positions: { code: 'ST' } }],
      },
      // Already retired player -> skipped by is_retired: false query
      {
        id: 104n, world_id: 1n, nationality_id: 3n, first_name: 'Already', last_name: 'Retired',
        age: 41, ovr: 50, reputation: 1000, current_club_id: null, squad_number: null, is_retired: true,
        player_mentality: {},
        player_positions: [],
      },
    ],
    player_contracts: [
      { id: 1n, player_id: 101n, club_id: 10n, status: 'ACTIVE', end_date: null },
      { id: 2n, player_id: 102n, club_id: 20n, status: 'ACTIVE', end_date: null },
    ],
    transfer_offers: [
      { id: 1n, player_id: 103n, status: 'PENDING' },
    ],
    player_status: [
      { player_id: 101n, is_transfer_listed: true, is_loan_listed: false, asking_price: 1000 },
    ],
    club_tactic_positions: [
      { id: 1n, player_id: 101n },
    ],
    staff: [
      // User club 70yo coach -> must retire + news
      { id: 201n, world_id: 1n, name: 'User Coach', age: 70, photo_url: null, is_retired: false },
      // AI club 70yo coach -> must retire, no news
      { id: 202n, world_id: 1n, name: 'AI Coach', age: 70, photo_url: null, is_retired: false },
      // Free Agent 70yo scout -> must also retire with is_retired=true!
      { id: 203n, world_id: 1n, name: 'Free Scout', age: 70, photo_url: null, is_retired: false },
    ],
    staff_contracts: [
      { id: 10n, staff_id: 201n, club_id: 10n, role: 'HEAD_COACH', status: 'ACTIVE' },
      { id: 11n, staff_id: 202n, club_id: 20n, role: 'HEAD_COACH', status: 'ACTIVE' },
    ],
    staff_offers: [
      { id: 20n, staff_id: 203n, status: 'PENDING' },
    ],
    club_news: [],
  };

  let nextStaffId = 500n;
  const prisma = {
    seasons: { findFirst: async () => state.seasons[0] },
    clubs: { findMany: async () => state.clubs },
    formations: { findMany: async () => [{ id: 1n }, { id: 2n }] },
    player_attributes: { findMany: async () => [] },
    players: {
      findMany: async ({ where }) =>
        state.players.filter(
          (p) =>
            p.world_id === where.world_id &&
            (where.is_retired === undefined || p.is_retired === where.is_retired) &&
            p.age >= (where.age?.gte ?? 0),
        ),
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const p of state.players) {
          if (where.id.in.includes(p.id)) {
            Object.assign(p, data);
            count++;
          }
        }
        return { count };
      },
    },
    player_contracts: {
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const c of state.player_contracts) {
          if (where.player_id.in.includes(c.player_id) && c.status === where.status) {
            Object.assign(c, data);
            count++;
          }
        }
        return { count };
      },
    },
    transfer_offers: {
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const o of state.transfer_offers) {
          if (where.player_id.in.includes(o.player_id) && o.status === where.status) {
            Object.assign(o, data);
            count++;
          }
        }
        return { count };
      },
    },
    player_status: {
      updateMany: async ({ where, data }) => {
        for (const s of state.player_status) {
          if (where.player_id.in.includes(s.player_id)) Object.assign(s, data);
        }
        return { count: 1 };
      },
    },
    club_tactic_positions: {
      updateMany: async ({ where, data }) => {
        for (const t of state.club_tactic_positions) {
          if (where.player_id.in.includes(t.player_id)) Object.assign(t, data);
        }
        return { count: 1 };
      },
    },
    staff: {
      findMany: async ({ where }) => {
        if (where.player_id?.in) return [];
        return state.staff
          .filter(
            (s) =>
              s.world_id === where.world_id &&
              (where.is_retired === undefined || s.is_retired === where.is_retired) &&
              s.age >= (where.age?.gte ?? 0),
          )
          .map((s) => ({
            ...s,
            staff_contracts: state.staff_contracts.filter((c) => c.staff_id === s.id && c.status === 'ACTIVE'),
          }));
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const s of state.staff) {
          if (where.id.in.includes(s.id)) {
            Object.assign(s, data);
            count++;
          }
        }
        return { count };
      },
      create: async ({ data }) => {
        const created = { id: nextStaffId++, ...data };
        state.staff.push(created);
        return created;
      },
    },
    staff_contracts: {
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const c of state.staff_contracts) {
          if (where.staff_id.in.includes(c.staff_id) && c.status === where.status) {
            Object.assign(c, data);
            count++;
          }
        }
        return { count };
      },
    },
    staff_offers: {
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const o of state.staff_offers) {
          if (where.staff_id.in.includes(o.staff_id) && o.status === where.status) {
            Object.assign(o, data);
            count++;
          }
        }
        return { count };
      },
    },
    club_news: {
      createMany: async ({ data }) => {
        state.club_news.push(...data);
        return { count: data.length };
      },
    },
  };

  const service = new RetirementService(prisma);
  const res = await service.processWorldRetirements(1n, 5n, undefined, () => 0.1);

  assert.equal(res.retiredPlayersCount, 3);
  assert.equal(res.retiredOwnedClubPlayersCount, 1);
  assert.equal(res.retiredFreeAgentPlayersCount, 1);
  assert.equal(res.retiredStaffCount, 3);
  assert.equal(res.retiredOwnedClubStaffCount, 1);
  assert.equal(res.retiredFreeAgentStaffCount, 1);

  // Direct is_retired flag persisted on ALL 3 retiring players (user, AI, free agent)
  for (const id of [101n, 102n, 103n]) {
    const p = state.players.find((row) => row.id === id);
    assert.equal(p.is_retired, true);
    assert.equal(p.current_club_id, null);
    assert.equal(p.squad_number, null);
  }
  assert.equal(state.player_contracts.find((c) => c.player_id === 101n).status, 'RETIRED');
  assert.equal(state.player_contracts.find((c) => c.player_id === 102n).status, 'RETIRED');
  assert.equal(state.transfer_offers[0].status, 'CANCELLED');
  assert.equal(state.player_status[0].is_transfer_listed, false);
  assert.equal(state.club_tactic_positions[0].player_id, null);

  // Direct is_retired flag persisted on ALL 3 retiring staff (user, AI, free agent)
  for (const id of [201n, 202n, 203n]) {
    const s = state.staff.find((row) => row.id === id);
    assert.equal(s.is_retired, true);
  }
  assert.equal(state.staff_contracts.find((c) => c.staff_id === 201n).status, 'RETIRED');
  assert.equal(state.staff_contracts.find((c) => c.staff_id === 202n).status, 'RETIRED');
  assert.equal(state.staff_offers[0].status, 'CANCELLED');

  // News emitted ONLY for user-owned club (1 player + 1 staff)
  assert.equal(state.club_news.length, 2);
  assert.ok(state.club_news.every((n) => n.club_id === 10n && n.news_type === 'RETIREMENT'));
});

test('TransfersService blocks offers/hires when is_retired=true directly on players or staff', async () => {
  const prisma = {
    players: { findUnique: async () => ({ id: 1n, world_id: 1n, age: 35, is_retired: true, current_club_id: null }) },
    staff: {
      findUnique: async () => ({ id: 2n, world_id: 1n, age: 66, is_retired: true, staff_contracts: [] }),
    },
    clubs: { findUnique: async () => ({ id: 10n, world_id: 1n }) },
  };
  const service = new TransfersService(prisma);

  await assert.rejects(
    service.makeOffer(10n, { player_id: '1', offer_amount: 0, proposed_wage: 1000 }),
    (err) => err?.getResponse?.()?.code === 'PLAYER_RETIRED',
  );
  await assert.rejects(
    service.hireStaff(10n, 2n),
    (err) => err?.getResponse?.()?.code === 'STAFF_RETIRED',
  );
  await assert.rejects(
    service.makeStaffOffer({ staff_id: '2', club_id: '10', proposed_wage: 1000, role_offered: 'HEAD_COACH' }),
    (err) => err?.getResponse?.()?.code === 'STAFF_RETIRED',
  );
});

test('TransfersService.respondOffer and respondStaffOffer reject ACCEPTED when target is_retired=true', async () => {
  const prisma = {
    transfer_offers: {
      findUnique: async () => ({
        id: 50n,
        from_club_id: 20n,
        to_club_id: 10n,
        status: 'PENDING',
        is_loan: false,
        offer_amount: 1000,
        players: { id: 1n, world_id: 1n, is_retired: true, first_name: 'Old', last_name: 'Star' },
      }),
    },
    staff_offers: {
      findUnique: async () => ({
        id: 60n,
        club_id: 20n,
        current_club_id: 10n,
        status: 'PENDING',
        staff: { id: 2n, world_id: 1n, is_retired: true, name: 'Old Coach' },
      }),
    },
  };
  const service = new TransfersService(prisma);

  await assert.rejects(
    service.respondOffer(50n, 10n, 'ACCEPTED'),
    (err) => err?.getResponse?.()?.code === 'PLAYER_RETIRED',
  );
  await assert.rejects(
    service.respondStaffOffer(60n, 10n, 'ACCEPTED'),
    (err) => err?.getResponse?.()?.code === 'STAFF_RETIRED',
  );
});

test('scouting searchScope always excludes retired players via is_retired=false', () => {
  const rules = scoutingRules({ judge_ability: 70, judge_potential: 70, scout_network: 70 }, 5);
  const where = searchScope(1n, 10n, { status: 'FREE' }, rules);
  assert.equal(where.is_retired, false);
  assert.ok(Array.isArray(where.AND));
  assert.ok(where.AND.some((c) => c.player_contracts?.none?.status === 'RETIRED'));
});
