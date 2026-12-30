const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { Prisma } = require('@prisma/client');
const {
  AI_COACH_CRISIS_LOSS_STREAK,
  AI_COACH_MIDSEASON_DAY,
  AI_STAFF_MAINTENANCE_CRON,
  buildAiStaffOfferTerms,
  buildExpectedRankMap,
  computeConsecutiveLeagueLosses,
  evaluateDailyCrisisSacking,
  evaluateEndOfSeasonSacking,
  evaluateMidseasonSacking,
  isCoachInGracePeriod,
  selectFreeAgentCoachForOffer,
  shouldPromoteYouthCoachToHead,
} = require('../dist/modules/competitions/ai-staff-lifecycle.rules');
const { AiStaffLifecycleService } = require('../dist/modules/competitions/ai-staff-lifecycle.service');
const { FreeAgentTransfersService } = require('../dist/modules/transfers/free-agent-transfers.service');
const { TransfersService } = require('../dist/modules/transfers/transfers.service');

const D = (v) => new Prisma.Decimal(v);

// =========================================================================
// 1. PURE RULE TESTS
// =========================================================================

test('computeConsecutiveLeagueLosses counts losing streak only after current coach took charge', () => {
  const clubId = 20n;
  const matchesNewestFirst = [
    { seasonDay: 14, homeClubId: 20n, awayClubId: 21n, homeScore: 0, awayScore: 2 },
    { seasonDay: 13, homeClubId: 22n, awayClubId: 20n, homeScore: 3, awayScore: 1 },
    { seasonDay: 12, homeClubId: 20n, awayClubId: 23n, homeScore: 1, awayScore: 2 },
    { seasonDay: 11, homeClubId: 24n, awayClubId: 20n, homeScore: 1, awayScore: 0 },
    { seasonDay: 10, homeClubId: 20n, awayClubId: 25n, homeScore: 0, awayScore: 1 },
    { seasonDay: 9, homeClubId: 26n, awayClubId: 20n, homeScore: 1, awayScore: 1 }, // Draw breaks streak
    { seasonDay: 8, homeClubId: 20n, awayClubId: 27n, homeScore: 0, awayScore: 3 },
  ];

  // Coach started Season 1 Day 1 -> full 5-game losing streak
  assert.equal(computeConsecutiveLeagueLosses(matchesNewestFirst, clubId, 1, 1, 1), 5);
  // Coach started Season 1 Day 12 -> only 3 losses under this coach!
  assert.equal(computeConsecutiveLeagueLosses(matchesNewestFirst, clubId, 1, 1, 12), 3);
  // Coach started Season 1 Day 15 -> 0 losses under this coach!
  assert.equal(computeConsecutiveLeagueLosses(matchesNewestFirst, clubId, 1, 1, 15), 0);
});

test('evaluateDailyCrisisSacking requires bottom league position, >=5 losses, and outside grace period', () => {
  const oldTenure = { startSeasonNumber: 1, startSeasonDay: 1, currentSeasonNumber: 1, currentSeasonDay: 15, seasonDays: 36 };
  const newTenure = { startSeasonNumber: 1, startSeasonDay: 10, currentSeasonNumber: 1, currentSeasonDay: 15, seasonDays: 36 };

  assert.equal(isCoachInGracePeriod(oldTenure), false);
  assert.equal(isCoachInGracePeriod(newTenure), true);

  // Bottom #16 + 5 losses + experienced tenure -> SACK
  const sack16 = evaluateDailyCrisisSacking({ position: 16, teamCount: 16, consecutiveLosses: 5, tenure: oldTenure });
  assert.equal(sack16.sack, true);
  assert.equal(sack16.reason, 'DAILY_BOTTOM_LOSING_STREAK');

  // Bottom #15 + 5 losses -> SACK
  assert.equal(evaluateDailyCrisisSacking({ position: 15, teamCount: 16, consecutiveLosses: 5, tenure: oldTenure }).sack, true);

  // Safe #14 + 5 losses -> NO SACK
  assert.equal(evaluateDailyCrisisSacking({ position: 14, teamCount: 16, consecutiveLosses: 5, tenure: oldTenure }).sack, false);

  // Bottom #16 + only 4 losses -> NO SACK
  assert.equal(evaluateDailyCrisisSacking({ position: 16, teamCount: 16, consecutiveLosses: 4, tenure: oldTenure }).sack, false);

  // New coach in grace period -> NO SACK
  assert.equal(evaluateDailyCrisisSacking({ position: 16, teamCount: 16, consecutiveLosses: 6, tenure: newTenure }).sack, false);
});

test('evaluateMidseasonSacking and evaluateEndOfSeasonSacking compare actual rank vs expected rank', () => {
  const expectedMap = buildExpectedRankMap([
    { clubId: 1n, reputation: 7000 },
    { clubId: 2n, reputation: 4000 },
    { clubId: 3n, reputation: 1200 },
  ]);
  assert.equal(expectedMap.get(1n), 1);
  assert.equal(expectedMap.get(2n), 2);
  assert.equal(expectedMap.get(3n), 3);

  const tenure = { startSeasonNumber: 1, startSeasonDay: 1, currentSeasonNumber: 1, currentSeasonDay: AI_COACH_MIDSEASON_DAY, seasonDays: 36 };

  // Day 18: relegated & far below expectations -> SACK
  assert.equal(
    evaluateMidseasonSacking({ position: 16, teamCount: 16, expectedRank: 5, played: 15, points: 9, tenure }, () => 0.1).reason,
    'MIDSEASON_RELEGATION',
  );
  // Day 18: expected Top 4 sitting at #12 -> SACK
  assert.equal(
    evaluateMidseasonSacking({ position: 12, teamCount: 16, expectedRank: 2, played: 15, points: 17, tenure }, () => 0.1).reason,
    'MIDSEASON_UNDERPERFORM',
  );
  // Day 18: weak underdog sitting at #14 -> SAFE
  assert.equal(
    evaluateMidseasonSacking({ position: 14, teamCount: 16, expectedRank: 16, played: 15, points: 14, tenure }, () => 0.1).sack,
    false,
  );

  // End of season: relegated club -> SACK
  const endTenure = { ...tenure, currentSeasonDay: 36 };
  assert.equal(
    evaluateEndOfSeasonSacking({ position: 15, teamCount: 16, expectedRank: 8, played: 30, points: 24, tenure: endTenure }, () => 0.2).reason,
    'END_SEASON_RELEGATION',
  );
});

test('selectFreeAgentCoachForOffer excludes sacked coach, prefers new tactical style & role fit, and spreads bids', () => {
  const pool = [
    { id: 100n, age: 45, ovr: 58, potential: 64, reputation: 2500, nationalityId: 3n, coachingLicense: 'B', tacticalStyle: 'PARK_THE_BUS', attributes: { tactical: 62, man_management: 60, motivating: 60 } },
    { id: 101n, age: 42, ovr: 57, potential: 66, reputation: 2400, nationalityId: 3n, coachingLicense: 'B', tacticalStyle: 'GEGENPRESSING', attributes: { tactical: 64, man_management: 62, motivating: 60 } },
    { id: 102n, age: 40, ovr: 72, potential: 78, reputation: 6000, nationalityId: 3n, coachingLicense: 'PRO', tacticalStyle: 'TIKI_TAKA', attributes: { tactical: 76, man_management: 74, motivating: 72 } },
  ];

  // Tier 3 (coachOvrMin=48..coachOvrMax=60 -> band 42..64): skips OVR 72 coach (too strong), skips excluded 100n, picks 101n!
  const picked = selectFreeAgentCoachForOffer({
    pool,
    clubTier: 3,
    clubCountryId: 3n,
    role: 'HEAD_COACH',
    excludedStaffIds: new Set([100n]),
    avoidTacticalStyle: 'PARK_THE_BUS',
  });
  assert.equal(picked.id, 101n);

  // Bid congestion cap: if 101n already has 3 bids and 100n is excluded -> returns null
  const congested = selectFreeAgentCoachForOffer({
    pool,
    clubTier: 3,
    clubCountryId: 3n,
    role: 'HEAD_COACH',
    excludedStaffIds: new Set([100n]),
    bidCountByStaffId: new Map([[101n, 3]]),
  });
  assert.equal(congested, null);

  // Offer terms produce realistic wage & contract length
  const terms = buildAiStaffOfferTerms(picked, 3, 'HEAD_COACH', () => 0.5);
  assert.ok(terms.proposedWage >= 500);
  assert.ok(terms.contractYears >= 2 && terms.contractYears <= 4);

  // Youth coach promotion check
  assert.equal(shouldPromoteYouthCoachToHead({ age: 42, ovr: 50 }, 3, () => 0.1), true);
  assert.equal(shouldPromoteYouthCoachToHead({ age: 66, ovr: 60 }, 3, () => 0.0), false);
  assert.equal(shouldPromoteYouthCoachToHead({ age: 40, ovr: 30 }, 1, () => 0.0), false);
  assert.equal(AI_STAFF_MAINTENANCE_CRON, '0 20 0 * * *');
  assert.equal(AI_COACH_CRISIS_LOSS_STREAK, 5);
});

// =========================================================================
// 2. SERVICE INTEGRATION TESTS: DAILY CRISIS SACKING + YOUTH PROMO + STAFF OFFERS
// =========================================================================

test('runDailyMaintenanceForWorld sacks crisis AI clubs, promotes qualified youth coach, sends staff_offers (Option 2), skips pending, and falls back after 2 rejections', async () => {
  let nextStaffId = 900n;
  const state = {
    season: { id: 1n, world_id: 1n, season_number: 1, current_day: 15, total_days: 36, status: 'ACTIVE' },
    timeline: { world_id: 1n, season_day: 15, is_paused: false, real_date: new Date('2027-01-10Z') },
    clubs: [
      // Club 20: AI Tier 3, bottom #16 with 5 losses, has qualified HEAD_COACH_YOUTH (will promote -> leaves HEAD_COACH_YOUTH vacant -> sends offer!)
      { id: 20n, world_id: 1n, owner_user_id: null, country_id: 3n, reputation: 2200, competitions: { tier: 3 } },
      // Club 21: AI Tier 3, bottom #15 with 5 losses, no qualified youth coach -> sacks HEAD_COACH & sends market offer for HEAD_COACH!
      { id: 21n, world_id: 1n, owner_user_id: null, country_id: 3n, reputation: 2000, competitions: { tier: 3 } },
      // Club 22: AI Tier 3, missing FITNESS_COACH but already has a PENDING offer -> must NOT send duplicate!
      { id: 22n, world_id: 1n, owner_user_id: null, country_id: 3n, reputation: 1900, competitions: { tier: 3 } },
      // Club 23: AI Tier 3, missing FITNESS_COACH with 2 REJECTED offers this season -> must fallback generate coach!
      { id: 23n, world_id: 1n, owner_user_id: null, country_id: 3n, reputation: 1800, competitions: { tier: 3 } },
    ],
    stage_standings: [
      { club_id: 20n, position: 16, played: 12, clubs: { id: 20n, competitions: { tier: 3 } }, competition_stages: { competition_seasons: { id: 50n, competitions: { tier: 3, total_teams: 16 } } } },
      { club_id: 21n, position: 15, played: 12, clubs: { id: 21n, competitions: { tier: 3 } }, competition_stages: { competition_seasons: { id: 50n, competitions: { tier: 3, total_teams: 16 } } } },
    ],
    matches: [
      // 5 consecutive losses for Club 20 (days 10..14)
      ...[14, 13, 12, 11, 10].map((d, i) => ({
        id: BigInt(100 + i), competition_season_id: 50n, season_day: d,
        home_club_id: 20n, away_club_id: 99n, home_score: 0, away_score: 2, status: 'FINISHED',
      })),
      // 5 consecutive losses for Club 21 (days 10..14)
      ...[14, 13, 12, 11, 10].map((d, i) => ({
        id: BigInt(200 + i), competition_season_id: 50n, season_day: d,
        home_club_id: 99n, away_club_id: 21n, home_score: 3, away_score: 0, status: 'FINISHED',
      })),
    ],
    staff: [
      { id: 500n, world_id: 1n, staff_type: 'COACH', age: 44, ovr: 55, potential: 64, reputation: 2200, nationality_id: 3n, coaching_license: 'B', tactical_style: 'GEGENPRESSING', staff_attributes: { tactical: 60, man_management: 58, motivating: 57, youth_dev: 55 } },
      { id: 501n, world_id: 1n, staff_type: 'COACH', age: 40, ovr: 53, potential: 62, reputation: 1900, nationality_id: 3n, coaching_license: 'C', tactical_style: 'CONTROL_POSSESSION', staff_attributes: { tactical: 54, youth_dev: 62, judge_potential: 60 } },
    ],
    staff_contracts: [
      // Club 20: all 7 baseline roles (HEAD_COACH 301n will be sacked; HEAD_COACH_YOUTH 302n OVR 54 will be promoted!)
      { id: 1n, club_id: 20n, staff_id: 301n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE', staff: { tactical_style: 'PARK_THE_BUS' } },
      { id: 2n, club_id: 20n, staff_id: 302n, role: 'HEAD_COACH_YOUTH', squad_type: 'YOUTH_U21', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE', staff: { age: 41, ovr: 54, potential: 65, reputation: 1900, coaching_license: 'C' } },
      { id: 3n, club_id: 20n, staff_id: 303n, role: 'ASSISTANT_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 4n, club_id: 20n, staff_id: 304n, role: 'FITNESS_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 5n, club_id: 20n, staff_id: 305n, role: 'ASSISTANT_COACH_YOUTH', squad_type: 'YOUTH_U21', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 6n, club_id: 20n, staff_id: 306n, role: 'GOALKEEPING_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 7n, club_id: 20n, staff_id: 307n, role: 'PHYSIO', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },

      // Club 21: all 7 baseline roles (HEAD_COACH 311n will be sacked; HEAD_COACH_YOUTH 312n OVR 35 too weak to promote -> market offer for HEAD_COACH!)
      { id: 11n, club_id: 21n, staff_id: 311n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE', staff: { tactical_style: 'PARK_THE_BUS' } },
      { id: 12n, club_id: 21n, staff_id: 312n, role: 'HEAD_COACH_YOUTH', squad_type: 'YOUTH_U21', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE', staff: { age: 40, ovr: 35, potential: 45, reputation: 1000, coaching_license: 'D' } },
      { id: 13n, club_id: 21n, staff_id: 313n, role: 'ASSISTANT_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 14n, club_id: 21n, staff_id: 314n, role: 'FITNESS_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 15n, club_id: 21n, staff_id: 315n, role: 'ASSISTANT_COACH_YOUTH', squad_type: 'YOUTH_U21', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 16n, club_id: 21n, staff_id: 316n, role: 'GOALKEEPING_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 17n, club_id: 21n, staff_id: 317n, role: 'PHYSIO', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },

      // Club 22: missing FITNESS_COACH (already has PENDING offer)
      { id: 21n, club_id: 22n, staff_id: 321n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 22n, club_id: 22n, staff_id: 322n, role: 'ASSISTANT_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 23n, club_id: 22n, staff_id: 323n, role: 'HEAD_COACH_YOUTH', squad_type: 'YOUTH_U21', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 24n, club_id: 22n, staff_id: 324n, role: 'ASSISTANT_COACH_YOUTH', squad_type: 'YOUTH_U21', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 25n, club_id: 22n, staff_id: 325n, role: 'GOALKEEPING_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 26n, club_id: 22n, staff_id: 326n, role: 'PHYSIO', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },

      // Club 23: missing FITNESS_COACH (already 2 REJECTED offers -> fallback generate!)
      { id: 31n, club_id: 23n, staff_id: 331n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 32n, club_id: 23n, staff_id: 332n, role: 'ASSISTANT_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 33n, club_id: 23n, staff_id: 333n, role: 'HEAD_COACH_YOUTH', squad_type: 'YOUTH_U21', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 34n, club_id: 23n, staff_id: 334n, role: 'ASSISTANT_COACH_YOUTH', squad_type: 'YOUTH_U21', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 35n, club_id: 23n, staff_id: 335n, role: 'GOALKEEPING_COACH', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
      { id: 36n, club_id: 23n, staff_id: 336n, role: 'PHYSIO', squad_type: 'FIRST_TEAM', start_season_id: 1n, start_season_day: 1, salary_currency_id: 1n, status: 'ACTIVE' },
    ],
    staff_offers: [
      { id: 1n, club_id: 22n, staff_id: 500n, role_offered: 'FITNESS_COACH', status: 'PENDING', season_number: 1 },
      { id: 2n, club_id: 23n, staff_id: 500n, role_offered: 'FITNESS_COACH', status: 'REJECTED', season_number: 1 },
      { id: 3n, club_id: 23n, staff_id: 501n, role_offered: 'FITNESS_COACH', status: 'REJECTED', season_number: 1 },
    ],
    deletedTacticsClubIds: [],
  };

  const prisma = {
    seasons: { findFirst: async () => state.season },
    server_timeline: { findUnique: async () => state.timeline },
    stage_standings: { findMany: async () => state.stage_standings },
    matches: { findMany: async () => state.matches },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    formations: { findMany: async () => [{ id: 1n }, { id: 2n }] },
    clubs: {
      findMany: async ({ where }) => {
        if (where?.id?.in) return state.clubs.filter((c) => where.id.in.includes(c.id));
        return state.clubs;
      },
    },
    club_tactics: {
      deleteMany: async ({ where }) => {
        state.deletedTacticsClubIds.push(...(where.club_id?.in || []));
        return { count: where.club_id?.in?.length || 0 };
      },
    },
    staff: {
      findMany: async () => state.staff,
      create: async ({ data }) => {
        const created = { id: nextStaffId++, ...data };
        state.staff.push(created);
        if (data.staff_contracts?.create) {
          state.staff_contracts.push({
            id: BigInt(1000 + state.staff_contracts.length),
            staff_id: created.id,
            ...data.staff_contracts.create,
          });
        }
        return created;
      },
    },
    staff_contracts: {
      findMany: async ({ where }) => {
        return state.staff_contracts.filter((sc) => {
          if (where.club_id?.in && !where.club_id.in.includes(sc.club_id)) return false;
          if (where.status && sc.status !== where.status) return false;
          if (where.role) {
            if (typeof where.role === 'string' && sc.role !== where.role) return false;
            if (where.role.in && !where.role.in.includes(sc.role)) return false;
          }
          if (where.departure_season_number != null && sc.departure_season_number !== where.departure_season_number) return false;
          return true;
        });
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const sc of state.staff_contracts) {
          if (where.id?.in?.includes(sc.id) && (!where.status || sc.status === where.status)) {
            Object.assign(sc, data);
            count++;
          }
        }
        return { count };
      },
      createMany: async ({ data }) => {
        for (const row of data) {
          state.staff_contracts.push({ id: BigInt(2000 + state.staff_contracts.length), ...row });
        }
        return { count: data.length };
      },
    },
    staff_offers: {
      findMany: async ({ where }) =>
        state.staff_offers.filter(
          (o) =>
            (!where.club_id?.in || where.club_id.in.includes(o.club_id)) &&
            (!where.status?.in || where.status.in.includes(o.status)),
        ),
      createMany: async ({ data }) => {
        for (const row of data) {
          state.staff_offers.push({ id: BigInt(3000 + state.staff_offers.length), ...row });
        }
        return { count: data.length };
      },
    },
  };

  const service = new AiStaffLifecycleService(prisma);
  const res = await service.runDailyMaintenanceForWorld(1n, { random: () => 0.1 });

  // 1. Both Club 20 and Club 21 were sacked on daily 5-loss crisis check; tactics cleared!
  assert.equal(res.crisisSackedCount, 2);
  assert.equal(state.staff_contracts.find((c) => c.id === 1n).status, 'TERMINATED');
  assert.equal(state.staff_contracts.find((c) => c.id === 11n).status, 'TERMINATED');
  assert.deepEqual(state.deletedTacticsClubIds.sort((a, b) => Number(a - b)), [20n, 21n]);

  // 2. Club 20 promoted its HEAD_COACH_YOUTH (302n) -> HEAD_COACH, leaving HEAD_COACH_YOUTH vacant!
  assert.equal(res.promotedYouthCoachesCount, 1);
  assert.equal(state.staff_contracts.find((c) => c.id === 2n).status, 'TERMINATED');
  assert.ok(state.staff_contracts.some((c) => c.club_id === 20n && c.staff_id === 302n && c.role === 'HEAD_COACH' && c.status === 'ACTIVE'));

  // 3. Option 2: Club 20 sent PENDING `staff_offers` for HEAD_COACH_YOUTH + cleared ASSISTANT_COACH;
  //    Club 21 sent PENDING `staff_offers` for HEAD_COACH (never re-offering sacked 311n) + cleared ASSISTANT_COACH!
  assert.equal(res.coverage.offersCreatedCount, 4);
  const club20Offer = state.staff_offers.find((o) => o.club_id === 20n && o.role_offered === 'HEAD_COACH_YOUTH' && o.status === 'PENDING');
  const club21Offer = state.staff_offers.find((o) => o.club_id === 21n && o.role_offered === 'HEAD_COACH' && o.status === 'PENDING');
  assert.ok(club20Offer && club20Offer.current_club_id === null && Number(club20Offer.proposed_wage) > 0);
  assert.ok(club21Offer && club21Offer.staff_id !== 311n && Number(club21Offer.proposed_wage) > 0);

  // 4. Club 22 already had a PENDING offer -> skipped, zero duplicate!
  assert.equal(res.coverage.skippedPendingOffersCount, 1);
  assert.equal(state.staff_offers.filter((o) => o.club_id === 22n && o.role_offered === 'FITNESS_COACH' && o.status === 'PENDING').length, 1);

  // 5. Club 23 already had 2 REJECTED offers -> fallback generated & signed a fresh FITNESS_COACH directly!
  assert.equal(res.coverage.fallbackGeneratedStaffCount, 1);
  assert.ok(state.staff_contracts.some((c) => c.club_id === 23n && c.role === 'FITNESS_COACH' && c.status === 'ACTIVE'));
});

test('human club outbids AI club staff_offers cleanly in FreeAgentTransfersService.settleDay', async () => {
  const aiTerms = buildAiStaffOfferTerms(
    { id: 500n, age: 44, ovr: 55, potential: 62, reputation: 2200, nationalityId: 3n, coachingLicense: 'B', tacticalStyle: 'BALANCED' },
    3,
    'HEAD_COACH',
    () => 0.5,
  );
  const humanBidWage = aiTerms.proposedWage + 1500;
  const state = {
    timeline: { world_id: 1n, season_id: 1n, season_number: 1, season_day: 15, real_date: new Date('2027-01-10Z'), is_paused: false, is_transfer_window_open: false },
    clubs: [
      { id: 10n, world_id: 1n, reputation: 2000 }, // Human club
      { id: 20n, world_id: 1n, reputation: 2500 }, // AI club
    ],
    staff: [{ id: 500n, world_id: 1n, age: 44, ovr: 55, potential: 62, reputation: 2200, staff_type: 'COACH', coaching_license: 'B' }],
    staff_contracts: [],
    staff_offers: [
      // AI offer built by buildAiStaffOfferTerms
      { id: 1n, staff_id: 500n, club_id: 20n, current_club_id: null, role_offered: 'HEAD_COACH', proposed_wage: D(aiTerms.proposedWage), contract_years: aiTerms.contractYears, signing_bonus: D(0), status: 'PENDING', created_at: new Date('2027-01-10T00:20:00Z') },
      // Human club outbids AI
      { id: 2n, staff_id: 500n, club_id: 10n, current_club_id: null, role_offered: 'HEAD_COACH', proposed_wage: D(humanBidWage), contract_years: 3, signing_bonus: D(0), status: 'PENDING', created_at: new Date('2027-01-10T14:00:00Z') },
    ],
    financial_accounts: [
      { id: 1n, club_id: 10n, balance_cash: D(500000) },
      { id: 2n, club_id: 20n, balance_cash: D(500000) },
    ],
  };

  const tx = {
    $queryRaw: async () => [],
    server_timeline: { findUnique: async () => state.timeline },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    players: { findMany: async () => [] },
    staff: {
      findMany: async () => [{ id: 500n }],
      findUnique: async () => state.staff[0],
    },
    staff_contracts: {
      findFirst: async () => null,
      updateMany: async () => ({ count: 0 }),
      create: async ({ data }) => { state.staff_contracts.push(data); return data; },
    },
    staff_offers: {
      findMany: async () => [...state.staff_offers].sort((a, b) => Number(b.proposed_wage) - Number(a.proposed_wage)),
      updateMany: async ({ where, data }) => {
        if (where.staff) {
          // Stale-offer sweep: only match offers whose target staff is already employed or overage
          let count = 0;
          for (const o of state.staff_offers) {
            if (o.status !== where.status || o.current_club_id !== null) continue;
            const s = state.staff.find((x) => x.id === o.staff_id);
            const hasActiveOrRetired = state.staff_contracts.some(
              (c) => c.staff_id === o.staff_id && ['ACTIVE', 'RETIRED'].includes(c.status),
            );
            if (!s || s.age > 70 || hasActiveOrRetired) {
              Object.assign(o, data);
              count++;
            }
          }
          return { count };
        }
        let count = 0;
        for (const o of state.staff_offers) {
          const matchId = where.id ? (typeof where.id === 'object' ? o.id !== where.id.not : o.id === where.id) : true;
          if (matchId && o.status === where.status) {
            Object.assign(o, data);
            count++;
          }
        }
        return { count };
      },
    },
    financial_accounts: { findFirst: async ({ where }) => state.financial_accounts.find((a) => a.club_id === where.club_id) },
  };

  const freeAgentService = new FreeAgentTransfersService(new TransfersService(tx));
  await freeAgentService.settleDay(tx, 1n);

  // Human club 10n won the bidding war; AI club 20n offer became REJECTED (and next daily cron will bid on another coach!)
  assert.equal(state.staff_contracts.length, 1);
  assert.equal(state.staff_contracts[0].club_id, 10n);
  assert.equal(state.staff_offers.find((o) => o.id === 2n).status, 'ACCEPTED');
  assert.equal(state.staff_offers.find((o) => o.id === 1n).status, 'REJECTED');
});

test('processEndOfSeasonCoachSackings sacks relegated AI club but never touches relegated human-owned club', async () => {
  const terminatedIds = [];
  const prisma = {
    staff_contracts: {
      findMany: async ({ where }) => {
        if (where.role === 'HEAD_COACH') {
          return [{ id: 88n, club_id: 20n, staff_id: 401n, start_season_id: 1n, start_season_day: 1, staff: { tactical_style: 'BALANCED' } }];
        }
        return [];
      },
      updateMany: async ({ where }) => {
        terminatedIds.push(...(where.id?.in || []));
        return { count: where.id?.in?.length || 0 };
      },
    },
    club_tactics: { deleteMany: async () => ({ count: 1 }) },
  };

  const domesticCompSeasons = [
    {
      competitions: { tier: 1 },
      competition_stages: [
        {
          stage_groups: [],
          stage_standings: Array.from({ length: 16 }, (_, idx) => ({
            club_id: idx === 14 ? 10n : idx === 15 ? 20n : BigInt(100 + idx),
            played: 30,
            points: 50 - idx * 2,
            clubs: {
              id: idx === 14 ? 10n : idx === 15 ? 20n : BigInt(100 + idx),
              world_id: 1n,
              // #15 (10n) is human-owned; #16 (20n) is AI-owned
              owner_user_id: idx === 14 ? 999n : null,
              reputation: 3000,
            },
          })),
        },
      ],
    },
  ];

  const service = new AiStaffLifecycleService(prisma);
  const res = await service.processEndOfSeasonCoachSackings(
    1n,
    { id: 1n, season_number: 1, total_days: 36, end_date: new Date('2027-01-31Z') },
    domesticCompSeasons,
    () => 0.1,
  );

  assert.equal(res.clubsSackedCount, 1);
  assert.deepEqual(terminatedIds, [88n]);
  assert.equal(res.reasons.END_SEASON_RELEGATION, 1);
});

// =========================================================================
// 3. REGRESSION TESTS FOR CRITICAL AUDIT BUG FIXES
// =========================================================================

test('executeCoachSackings detaches historical match_lineups BEFORE deleting club_tactics and cancels PENDING HEAD_COACH offers on youth promotion + sets Day 36 end_season_id properly', async () => {
  const opOrder = [];
  const detachedTacticIds = [];
  const deletedTacticIds = [];
  const createdContracts = [];
  const cancelledOfferQueries = [];

  const prisma = {
    club_tactics: {
      findMany: async ({ where }) => {
        assert.equal(where.squad_type, 'FIRST_TEAM');
        return [{ id: 701n }, { id: 702n }];
      },
      deleteMany: async ({ where }) => {
        opOrder.push('club_tactics.deleteMany');
        deletedTacticIds.push(...(where.id?.in || []));
        return { count: where.id?.in?.length || 0 };
      },
    },
    match_lineups: {
      updateMany: async ({ where, data }) => {
        opOrder.push('match_lineups.updateMany');
        assert.equal(data.club_tactic_id, null);
        detachedTacticIds.push(...(where.club_tactic_id?.in || []));
        return { count: 2 };
      },
    },
    staff_contracts: {
      findMany: async ({ where }) => {
        if (where.role === 'HEAD_COACH') {
          return [{ id: 88n, club_id: 20n, staff_id: 401n, start_season_id: 1n, start_season_day: 1, staff: { tactical_style: 'PARK_THE_BUS' } }];
        }
        if (where.role === 'HEAD_COACH_YOUTH') {
          // 64yo youth coach -> pickStaggeredStaffRenewalSeasons returns years=1 -> on Day 36 MUST get end_season_id=2n (not 1n!)
          return [{
            id: 89n, club_id: 20n, staff_id: 402n, salary_currency_id: 1n,
            staff: { age: 64, ovr: 62, potential: 65, reputation: 3500, coaching_license: 'A' },
          }];
        }
        return [];
      },
      updateMany: async () => ({ count: 1 }),
      createMany: async ({ data }) => {
        createdContracts.push(...data);
        return { count: data.length };
      },
    },
    staff_offers: {
      updateMany: async ({ where, data }) => {
        cancelledOfferQueries.push({ where, data });
        return { count: 1 };
      },
    },
  };

  const domesticCompSeasons = [
    {
      competitions: { tier: 1 },
      competition_stages: [
        {
          stage_groups: [],
          stage_standings: Array.from({ length: 16 }, (_, idx) => ({
            club_id: idx === 15 ? 20n : BigInt(100 + idx),
            played: 30,
            points: 50 - idx * 2,
            clubs: { id: idx === 15 ? 20n : BigInt(100 + idx), world_id: 1n, owner_user_id: null, reputation: 3000 },
          })),
        },
      ],
    },
  ];

  const service = new AiStaffLifecycleService(prisma);
  const res = await service.processEndOfSeasonCoachSackings(
    1n,
    { id: 1n, season_number: 1, total_days: 36, end_date: new Date('2027-01-31Z') },
    domesticCompSeasons,
    () => 0.1,
  );

  assert.equal(res.clubsSackedCount, 1);
  assert.equal(res.promotedYouthCoachesCount, 1);
  // 1. match_lineups MUST be detached BEFORE deleting club_tactics (prevents FK CASCADE deletion of past matches!)
  assert.deepEqual(opOrder, ['match_lineups.updateMany', 'club_tactics.deleteMany']);
  assert.deepEqual(detachedTacticIds, [701n, 702n]);
  assert.deepEqual(deletedTacticIds, [701n, 702n]);
  // 2. Day-36 promotion with years=1 gets end_season_id = 2n (never colliding with Season 1 contract expiry!)
  assert.equal(createdContracts.length, 1);
  assert.equal(createdContracts[0].end_season_id, 2n);
  // 3. Stale PENDING HEAD_COACH offers for promoted club 20n were cancelled!
  assert.equal(cancelledOfferQueries.length, 1);
  assert.deepEqual(cancelledOfferQueries[0].where.club_id.in, [20n]);
  assert.equal(cancelledOfferQueries[0].where.role_offered, 'HEAD_COACH');
  assert.equal(cancelledOfferQueries[0].data.status, 'CANCELLED');
});

test('ensureAiClubsStaffCoverage auto-rejects stale PENDING offers (already hired/retired coach) so AI clubs never deadlock', async () => {
  const rejectedStaleIds = [];
  const createdOffers = [];

  const prisma = {
    clubs: {
      findMany: async () => [{ id: 20n, country_id: 3n, competitions: { tier: 3 } }],
    },
    currencies: { findFirst: async () => ({ id: 1n }) },
    formations: { findMany: async () => [{ id: 1n }] },
    staff: {
      findMany: async () => [
        { id: 601n, age: 44, ovr: 56, potential: 64, reputation: 2200, nationality_id: 3n, coaching_license: 'B', tactical_style: 'GEGENPRESSING', staff_attributes: { tactical: 60 } },
      ],
    },
    staff_contracts: {
      findMany: async ({ where }) => {
        if (where.status === 'ACTIVE') {
          return [
            { club_id: 20n, role: 'ASSISTANT_COACH' },
            { club_id: 20n, role: 'FITNESS_COACH' },
            { club_id: 20n, role: 'HEAD_COACH_YOUTH' },
            { club_id: 20n, role: 'ASSISTANT_COACH_YOUTH' },
          ];
        }
        return [];
      },
    },
    staff_offers: {
      findMany: async () => [
        // Stale PENDING offer targeting staff 555n who ALREADY signed ACTIVE contract elsewhere!
        {
          id: 901n,
          club_id: 20n,
          staff_id: 555n,
          current_club_id: null,
          role_offered: 'HEAD_COACH',
          status: 'PENDING',
          season_number: 1,
          season_day: 10,
          staff: { age: 45, staff_contracts: [{ id: 777n }] },
        },
      ],
      updateMany: async ({ where, data }) => {
        if (data.status === 'REJECTED') rejectedStaleIds.push(...(where.id?.in || []));
        return { count: where.id?.in?.length || 0 };
      },
      createMany: async ({ data }) => {
        createdOffers.push(...data);
        return { count: data.length };
      },
    },
  };

  const service = new AiStaffLifecycleService(prisma);
  const res = await service.ensureAiClubsStaffCoverage(
    1n,
    { seasonNumber: 1, seasonDay: 12, totalDays: 36, referenceDate: new Date('2027-01-10Z') },
    { random: () => 0.5 },
  );

  assert.deepEqual(rejectedStaleIds, [901n]);
  assert.equal(res.skippedPendingOffersCount, 0);
  assert.equal(res.offersCreatedCount, 1);
  assert.equal(createdOffers[0].staff_id, 601n);
  assert.equal(createdOffers[0].role_offered, 'HEAD_COACH');
});

test('processDailyCrisisCoachSackings adapts dynamically to non-16-team league groups via groupBy', async () => {
  const sackedContractIds = [];
  const prisma = {
    stage_standings: {
      groupBy: async () => [{ stage_id: 5n, group_id: 10n, _count: { _all: 12 } }],
      findMany: async ({ where }) => {
        // Dynamically lowered from hardcoded 15 to 11 (12 - 1)!
        assert.equal(where.position.gte, 11);
        return [{
          club_id: 20n, position: 11, played: 10, stage_id: 5n, group_id: 10n,
          clubs: { id: 20n, competitions: { tier: 4 } },
          competition_stages: { competition_seasons: { id: 50n, competitions: { tier: 4, total_teams: 12 } } },
        }];
      },
    },
    matches: {
      findMany: async () => [14, 13, 12, 11, 10].map((d, i) => ({
        id: BigInt(100 + i), competition_season_id: 50n, season_day: d,
        home_club_id: 20n, away_club_id: 99n, home_score: 0, away_score: 1, status: 'FINISHED',
      })),
    },
    staff_contracts: {
      findMany: async ({ where }) => {
        if (where.role === 'HEAD_COACH') {
          return [{ id: 55n, club_id: 20n, staff_id: 301n, start_season_id: 1n, start_season_day: 1, staff: { tactical_style: 'BALANCED' } }];
        }
        return [];
      },
      updateMany: async ({ where }) => {
        sackedContractIds.push(...(where.id?.in || []));
        return { count: 1 };
      },
    },
    club_tactics: { findMany: async () => [], deleteMany: async () => ({ count: 0 }) },
  };

  const service = new AiStaffLifecycleService(prisma);
  const res = await service.processDailyCrisisCoachSackings(
    1n,
    { id: 1n, season_number: 1, current_day: 15, total_days: 36, real_date: new Date('2027-01-10Z') },
    new Set(),
    undefined,
    () => 0.9,
  );
  assert.equal(res.clubsSackedCount, 1);
  assert.deepEqual(sackedContractIds, [55n]);
});

test('FreeAgentTransfersService rejects redundant AI bid when role already filled and safely clears caretaker tactics when AI signs new HEAD_COACH', async () => {
  const aiTerms = buildAiStaffOfferTerms(
    { id: 500n, age: 44, ovr: 55, potential: 62, reputation: 2200, nationalityId: 3n, coachingLicense: 'B', tacticalStyle: 'GEGENPRESSING' },
    3,
    'HEAD_COACH',
    () => 0.5,
  );
  const opOrder = [];
  const state = {
    timeline: { world_id: 1n, season_id: 1n, season_number: 1, season_day: 16, real_date: new Date('2027-01-11Z'), is_paused: false, is_transfer_window_open: false },
    clubs: [
      { id: 20n, world_id: 1n, owner_user_id: null, reputation: 2600 }, // AI club already filled HEAD_COACH -> must reject & yield!
      { id: 21n, world_id: 1n, owner_user_id: null, reputation: 2200 }, // AI club still vacant -> wins coach & clears caretaker tactics!
    ],
    staff: [{ id: 500n, world_id: 1n, age: 44, ovr: 55, potential: 62, reputation: 2200, staff_type: 'COACH', coaching_license: 'B' }],
    staff_contracts: [
      { id: 10n, club_id: 20n, staff_id: 302n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', status: 'ACTIVE' },
    ],
    staff_offers: [
      { id: 1n, staff_id: 500n, club_id: 20n, current_club_id: null, role_offered: 'HEAD_COACH', proposed_wage: D(aiTerms.proposedWage + 1000), contract_years: 3, signing_bonus: D(0), status: 'PENDING', created_at: new Date('2027-01-10T00:20:00Z') },
      { id: 2n, staff_id: 500n, club_id: 21n, current_club_id: null, role_offered: 'HEAD_COACH', proposed_wage: D(aiTerms.proposedWage), contract_years: 3, signing_bonus: D(0), status: 'PENDING', created_at: new Date('2027-01-10T00:20:00Z') },
    ],
    financial_accounts: [
      { id: 1n, club_id: 20n, balance_cash: D(500000) },
      { id: 2n, club_id: 21n, balance_cash: D(500000) },
    ],
  };

  const tx = {
    $queryRaw: async () => [],
    server_timeline: { findUnique: async () => state.timeline },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    clubs: { findUnique: async ({ where }) => state.clubs.find((c) => c.id === where.id) || null },
    players: { findMany: async () => [] },
    staff: {
      findMany: async () => [{ id: 500n }],
      findUnique: async () => state.staff[0],
    },
    staff_contracts: {
      findFirst: async ({ where }) => state.staff_contracts.find((c) =>
        (!where.staff_id || c.staff_id === where.staff_id) &&
        (!where.club_id || c.club_id === where.club_id) &&
        (!where.role || c.role === where.role) &&
        (!where.status || c.status === where.status)
      ) || null,
      updateMany: async () => ({ count: 0 }),
      create: async ({ data }) => { state.staff_contracts.push({ id: 99n, ...data }); return data; },
    },
    staff_offers: {
      findMany: async () => [...state.staff_offers].sort((a, b) => Number(b.proposed_wage) - Number(a.proposed_wage)),
      updateMany: async ({ where, data }) => {
        if (where.staff) return { count: 0 };
        let count = 0;
        for (const o of state.staff_offers) {
          const matchId = where.id ? (typeof where.id === 'object' ? o.id !== where.id.not : o.id === where.id) : true;
          if (matchId && o.status === where.status) {
            Object.assign(o, data);
            count++;
          }
        }
        return { count };
      },
    },
    club_tactics: {
      findMany: async ({ where }) => (where.club_id === 21n && where.squad_type === 'FIRST_TEAM' ? [{ id: 801n }] : []),
      deleteMany: async ({ where }) => {
        opOrder.push(`delete:${where.id.in.join(',')}`);
        return { count: 1 };
      },
    },
    match_lineups: {
      updateMany: async ({ where, data }) => {
        assert.equal(data.club_tactic_id, null);
        opOrder.push(`detach:${where.club_tactic_id.in.join(',')}`);
        return { count: 1 };
      },
    },
    financial_accounts: { findFirst: async ({ where }) => state.financial_accounts.find((a) => a.club_id === where.club_id) },
  };

  const freeAgentService = new FreeAgentTransfersService(new TransfersService(tx));
  await freeAgentService.settleDay(tx, 1n);

  // Club 20's redundant bid was rejected without firing its active coach (302n); Club 21 signed 500n and cleanly reset caretaker tactics!
  assert.equal(state.staff_offers.find((o) => o.id === 1n).status, 'REJECTED');
  assert.equal(state.staff_offers.find((o) => o.id === 2n).status, 'ACCEPTED');
  assert.ok(state.staff_contracts.some((c) => c.club_id === 20n && c.staff_id === 302n && c.status === 'ACTIVE'));
  assert.ok(state.staff_contracts.some((c) => c.club_id === 21n && c.staff_id === 500n && c.status === 'ACTIVE'));
  assert.deepEqual(opOrder, ['detach:801', 'delete:801']);
});
