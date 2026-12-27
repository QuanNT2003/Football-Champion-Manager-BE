const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { Prisma } = require('@prisma/client');
const {
  AI_BASELINE_STAFF_ROLES,
  AI_MIN_FIRST_TEAM_SIZE,
  AI_MIN_YOUTH_SIZE,
  AI_TARGET_YOUTH_SIZE,
  MAX_MARKET_PLAYER_AGE,
  MAX_MARKET_STAFF_AGE,
  PLAYER_RETIREMENT_MIN_AGE,
  STAFF_RETIREMENT_MIN_AGE,
  buildRetiredPlayerStaffData,
  chooseStaffTypeForRetiredPlayer,
  computePlayerStaffAptitudeScore,
  evaluateRetiredPlayerToStaff,
  generateAiStaffData,
  generateAiYouthPlayerData,
  planAiClubExpiringPlayerDecisions,
  planAiClubSquadActions,
  playerRetirementChance,
  playerToStaffConversionProbability,
  shouldPlayerRetire,
  shouldStaffRetire,
  staffRetirementChance,
  tierAutoRenewalOvrCeiling,
} = require('../dist/modules/competitions/ai-club-maintenance.rules');
const { AiClubMaintenanceService } = require('../dist/modules/competitions/ai-club-maintenance.service');
const { TransfersService } = require('../dist/modules/transfers/transfers.service');
const { FreeAgentTransfersService } = require('../dist/modules/transfers/free-agent-transfers.service');
const { catalog } = require('../scripts/normalize-player-play-styles.cjs').sources();

const D = (v) => new Prisma.Decimal(v);

function deterministicRandom(seedInit = 12345) {
  let seed = seedInit >>> 0;
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

// =========================================================================
// 1. PURE RULE TESTS: TIER OVR CEILING, RETIREMENT, SQUAD PLANS
// =========================================================================

test('tierAutoRenewalOvrCeiling enforces stricter OVR caps on lower tiers and modulates with mentality', () => {
  assert.equal(tierAutoRenewalOvrCeiling(1), null);
  assert.equal(tierAutoRenewalOvrCeiling(2), 68);
  assert.equal(tierAutoRenewalOvrCeiling(3), 63);
  assert.equal(tierAutoRenewalOvrCeiling(4), 57);

  // High loyalty grants +2 grace; high ambition reduces ceiling by -2
  assert.equal(tierAutoRenewalOvrCeiling(4, { loyalty: 85, ambition: 50 }), 59);
  assert.equal(tierAutoRenewalOvrCeiling(4, { loyalty: 50, ambition: 80 }), 55);
  assert.equal(tierAutoRenewalOvrCeiling(4, { loyalty: 15, ambition: 90 }), 54); // clamped -3
  assert.equal(tierAutoRenewalOvrCeiling(4, { loyalty: 95, ambition: 15 }), 60); // clamped +3
  assert.equal(tierAutoRenewalOvrCeiling(1, { loyalty: 10, ambition: 99 }), null);
});

test('high-OVR star refuses auto-renewal at Tier 4 club even when squad is thin, but renews at Tier 1/3', () => {
  const starCandidate = {
    contractId: 101n,
    playerId: 1001n,
    clubId: 50n,
    age: 23,
    ovr: 62,
    potential: 78,
    reputation: 3200,
    squadType: 'FIRST_TEAM',
    isGoalkeeper: false,
    currentSalary: 4500,
    currentEndSeasonId: 3n,
    currentEndDate: new Date('2027-04-13Z'),
    squadRole: 'KEY_PLAYER',
    mentality: { loyalty: 50, ambition: 60, greed: 50 },
  };
  const normalCandidate = {
    ...starCandidate,
    contractId: 102n,
    playerId: 1002n,
    ovr: 52,
    potential: 58,
    reputation: 1200,
    currentSalary: 2200,
  };

  // Even with only 12 retained players (below floor 20), OVR 62 exceeds Tier 4 ceiling (57) -> MUST release!
  const tier4Plan = planAiClubExpiringPlayerDecisions(
    4,
    1,
    { firstTeamCount: 12, firstTeamGkCount: 2, youthCount: 18, youthGkCount: 2 },
    [starCandidate, normalCandidate],
    () => 0.5,
  );
  assert.equal(tier4Plan.toRelease.length, 1);
  assert.equal(tier4Plan.toRelease[0].candidate.playerId, 1001n);
  assert.equal(tier4Plan.toRelease[0].reason, 'OUTGREW_TIER');

  assert.equal(tier4Plan.toRenew.length, 1);
  assert.equal(tier4Plan.toRenew[0].candidate.playerId, 1002n);
  assert.ok(tier4Plan.toRenew[0].additionalSeasons >= 2 && tier4Plan.toRenew[0].additionalSeasons <= 4);
  assert.ok(tier4Plan.toRenew[0].newSalary > 0);

  // At Tier 3 (ceiling 63) or Tier 1 (uncapped), the OVR 62 star renews smoothly!
  const tier3Plan = planAiClubExpiringPlayerDecisions(
    3,
    2,
    { firstTeamCount: 18, firstTeamGkCount: 2, youthCount: 18, youthGkCount: 2 },
    [starCandidate],
    () => 0.5,
  );
  assert.equal(tier3Plan.toRenew.length, 1);
  assert.equal(tier3Plan.toRelease.length, 0);

  const tier1Plan = planAiClubExpiringPlayerDecisions(
    1,
    5,
    { firstTeamCount: 18, firstTeamGkCount: 2, youthCount: 18, youthGkCount: 2 },
    [{ ...starCandidate, ovr: 84, potential: 88 }],
    () => 0.5,
  );
  assert.equal(tier1Plan.toRenew.length, 1);
  assert.equal(tier1Plan.toRelease.length, 0);
});

test('shouldPlayerRetire (34+) and shouldStaffRetire (65+) respect progressive curves and forced retirement ages', () => {
  assert.equal(PLAYER_RETIREMENT_MIN_AGE, 34);
  assert.equal(STAFF_RETIREMENT_MIN_AGE, 65);

  // Players: <34 never retire; 34..39 progressive; 40 forced
  assert.equal(shouldPlayerRetire(33, 50, () => 0), false);
  assert.equal(playerRetirementChance(34, { professionalism: 50 }), 0.1);
  assert.equal(shouldPlayerRetire(34, { professionalism: 50 }, () => 0.05), true);
  assert.equal(shouldPlayerRetire(34, { professionalism: 50 }, () => 0.2), false);
  assert.equal(shouldPlayerRetire(40, 99, () => 0.999), true);

  // Model professional & Goalkeepers retire later; injury-prone players retire earlier
  assert.ok(playerRetirementChance(36, { professionalism: 90 }) < playerRetirementChance(36, { professionalism: 30 }));
  assert.ok(playerRetirementChance(36, { isGoalkeeper: true }) < playerRetirementChance(36, { isGoalkeeper: false }));
  assert.ok(playerRetirementChance(35, { injuryProneness: 80 }) > playerRetirementChance(35, { injuryProneness: 40 }));

  // Staff: <65 never retire; 65..69 progressive; 70 forced
  assert.equal(shouldStaffRetire(64, () => 0), false);
  assert.equal(staffRetirementChance(65), 0.15);
  assert.equal(shouldStaffRetire(65, () => 0.1), true);
  assert.equal(shouldStaffRetire(65, () => 0.3), false);
  assert.equal(shouldStaffRetire(70, () => 0.999), true);
});

test('retired player-to-staff conversion depends on mentality and tactical IQ attributes and chooses fitting staff roles', () => {
  const basePlayer = {
    id: 701n,
    worldId: 1n,
    nationalityId: 3n,
    firstName: 'Luka',
    lastName: 'Maestro',
    age: 37,
    birthSeason: -34,
    birthSeasonDay: 12,
    ovr: 68,
    reputation: 4800,
    photoUrl: '/facepack/Croatia/CRO1.png',
    positionCode: 'CM',
  };

  // 1. Low-aptitude player -> 0% conversion probability
  const lowAptPlayer = {
    ...basePlayer,
    ovr: 46,
    reputation: 900,
    mentality: { leadership: 25, professionalism: 30, determination: 30, ambition: 30, adaptability: 30, complacency: 80, temperament: 20 },
    attributes: { dec: 35, vis: 35, pos: 35, cmp: 35 },
  };
  assert.ok(computePlayerStaffAptitudeScore(lowAptPlayer) < 52);
  assert.equal(playerToStaffConversionProbability(lowAptPlayer), 0);
  assert.equal(evaluateRetiredPlayerToStaff(lowAptPlayer, [1n, 2n], () => 0), null);

  // 2. High-leadership tactical captain -> high probability & becomes COACH
  const captainCoach = {
    ...basePlayer,
    mentality: { leadership: 88, professionalism: 86, determination: 85, ambition: 72, adaptability: 65, temperament: 78, pressure_handling: 82 },
    attributes: { dec: 84, vis: 82, pos: 80, cmp: 80, pas: 82, tec: 78, sta: 60, wor: 68 },
  };
  assert.ok(playerToStaffConversionProbability(captainCoach) >= 0.5);
  assert.equal(chooseStaffTypeForRetiredPlayer(captainCoach, () => 0.5), 'COACH');
  const coachSpec = buildRetiredPlayerStaffData(captainCoach, [1n, 2n], () => 0.5);
  assert.equal(coachSpec.playerId, 701n);
  assert.equal(coachSpec.name, 'Luka Maestro');
  assert.equal(coachSpec.age, 37);
  assert.equal(coachSpec.photoUrl, '/facepack/Croatia/CRO1.png');
  assert.ok(['D', 'C', 'B', 'A'].includes(coachSpec.coachingLicense));
  assert.equal(Object.keys(coachSpec.attributes).length, 20);

  // 3. Sharp adaptable observer with low leadership -> becomes SCOUT
  const sharpObserver = {
    ...basePlayer,
    reputation: 2200,
    mentality: { leadership: 38, professionalism: 72, determination: 70, ambition: 55, adaptability: 92 },
    attributes: { vis: 90, dec: 86, otb: 84, pos: 65, cmp: 70, sta: 50, wor: 55 },
  };
  assert.equal(chooseStaffTypeForRetiredPlayer(sharpObserver, () => 0.5), 'SCOUT');
  const scoutSpec = buildRetiredPlayerStaffData(sharpObserver, [1n], () => 0.5, 'SCOUT');
  assert.ok(scoutSpec.attributes.judge_ability >= 65 && scoutSpec.attributes.scout_network >= 65);

  // 4. Ultra-famous ambitious club icon -> becomes DIRECTOR
  const clubDirector = {
    ...basePlayer,
    reputation: 8500,
    mentality: { leadership: 94, professionalism: 88, determination: 70, ambition: 95, adaptability: 70 },
    attributes: { dec: 68, vis: 62, pos: 58, cmp: 90, sta: 50, wor: 55 },
  };
  assert.equal(chooseStaffTypeForRetiredPlayer(clubDirector, () => 0.5), 'DIRECTOR');

  // 5. Injury-hardened stamina/workhorse pro -> becomes PHYSIO
  const physioPro = {
    ...basePlayer,
    reputation: 1800,
    mentality: { leadership: 42, professionalism: 88, determination: 72, ambition: 50, adaptability: 50, injury_proneness: 85 },
    attributes: { sta: 92, wor: 90, str: 82, dec: 55, vis: 50, pos: 55, otb: 45 },
  };
  assert.equal(chooseStaffTypeForRetiredPlayer(physioPro, () => 0.5), 'PHYSIO');

  // 6. Former GK transitioning to COACH carries high gk_stopping
  const gkCoach = {
    ...captainCoach,
    positionCode: 'GK',
    attributes: { ...captainCoach.attributes, gk_ref: 85, gk_han: 84, gk_aer: 80, gk_ooo: 82, gk_kic: 78 },
  };
  const gkSpec = buildRetiredPlayerStaffData(gkCoach, [1n], () => 0.5, 'COACH');
  assert.ok(gkSpec.attributes.gk_stopping >= 75);
});

test('planAiClubSquadActions graduates age>=22 youth up to cap 28, releases overflow, and computes youth regen needs', () => {
  const firstTeam = Array.from({ length: 26 }, (_, i) => ({
    id: BigInt(i + 1),
    age: 24,
    ovr: 55,
    potential: 60,
    squadType: 'FIRST_TEAM',
    squadNumber: i + 1,
    isGoalkeeper: i < 2,
    positionCategory: i < 2 ? 'GK' : 'CM',
  }));
  // 3 over-age U21 (age 22) + 12 eligible youth (including only 1 GK) => 2 promote (to reach 28), 1 overflow released, youth drops to 12 (<17) => needs 8 regens (including 1 GK)!
  const youthTeam = [
    { id: 101n, age: 22, ovr: 61, potential: 70, squadType: 'YOUTH_U21', squadNumber: 1, isGoalkeeper: false, positionCategory: 'ATT' },
    { id: 102n, age: 22, ovr: 58, potential: 66, squadType: 'YOUTH_U21', squadNumber: 2, isGoalkeeper: false, positionCategory: 'MID' },
    { id: 103n, age: 22, ovr: 50, potential: 55, squadType: 'YOUTH_U21', squadNumber: 3, isGoalkeeper: false, positionCategory: 'DEF' },
    ...Array.from({ length: 12 }, (_, i) => ({
      id: BigInt(200 + i),
      age: 18,
      ovr: 40,
      potential: 65,
      squadType: 'YOUTH_U21',
      squadNumber: i + 4,
      isGoalkeeper: i === 0,
      positionCategory: i === 0 ? 'GK' : i % 3 === 0 ? 'DEF' : i % 3 === 1 ? 'MID' : 'ATT',
    })),
  ];

  const plan = planAiClubSquadActions(1, [...firstTeam, ...youthTeam]);
  // Top 2 over-age youth promoted, weakest 3rd released as overflow
  assert.deepEqual(plan.promoteToFirstTeamIds, [101n, 102n]);
  assert.deepEqual(plan.releaseOverflowYouthIds, [103n]);
  assert.equal(plan.firstTeamSignNeeded, 0);
  // Youth has 12 remaining (limit 21, target 20) => needs 8 new youth regens, including 1 GK!
  assert.equal(plan.youthRegenNeeded, AI_TARGET_YOUTH_SIZE - 12);
  assert.equal(plan.youthRegenGkNeeded, 1);
});

test('generated AI youth players and replacement coaches produce complete valid profiles', () => {
  const rng = deterministicRandom(777);
  const youth = generateAiYouthPlayerData(4, 1, 3n, 2, { id: 1n, code: 'GK' }, catalog, rng);
  assert.ok(youth.age >= 14 && youth.age <= 16);
  assert.ok(youth.ovr <= youth.potential);
  assert.equal(Object.keys(youth.attributes).length, 28);
  assert.equal(Object.keys(youth.mentality).length, 11);
  assert.ok(youth.tactics.primary_style_id > 0);
  assert.ok(youth.weeklyWage >= 200);

  const coach = generateAiStaffData(2, 'FITNESS_COACH', 3n, 2, [1n, 2n, 3n], rng);
  assert.ok(coach.age >= 35 && coach.age <= 48);
  assert.equal(Object.keys(coach.attributes).length, 20);
  assert.ok(coach.attributes.fitness >= coach.ovr);
  assert.ok(['A', 'B', 'C'].includes(coach.coachingLicense));
  assert.ok(coach.preferredFormationId !== null);
  assert.ok(coach.weeklyWage >= 500);
});

// =========================================================================
// 2. SERVICE INTEGRATION TESTS: CONTRACTS, RETIREMENTS & AI MAINTENANCE
// =========================================================================

function createMaintenanceFixture() {
  const state = {
    season: { id: 3n, world_id: 1n, season_number: 3, total_days: 36, end_date: new Date('2027-04-13Z') },
    clubs: [
      // Owned club (human manager)
      { id: 10n, world_id: 1n, owner_user_id: 999n, country_id: 3n, name: 'Human FC', reputation: 4000, competitions: { tier: 2 } },
      // Unowned Tier 4 club (AI)
      { id: 20n, world_id: 1n, owner_user_id: null, country_id: 3n, name: 'AI Tier 4 FC', reputation: 1500, competitions: { tier: 4 } },
    ],
    facilities: [
      { club_id: 10n, facility_types: { code: 'YOUTH_ACADEMY' }, facility_levels: { level: 3 } },
      { club_id: 20n, facility_types: { code: 'YOUTH_ACADEMY' }, facility_levels: { level: 1 } },
      { club_id: 20n, facility_types: { code: 'COMMERCIAL_OFFICE' }, facility_levels: { level: 1 } },
    ],
    players: [
      // Owned club expiring player
      {
        id: 1n, world_id: 1n, nationality_id: 3n, first_name: 'Human', last_name: 'Expiring', photo_url: null,
        age: 26, ovr: 55, potential: 60, reputation: 2000, current_club_id: 10n, squad_type: 'FIRST_TEAM', squad_number: 9,
        player_mentality: { professionalism: 60, loyalty: 50, ambition: 50, greed: 50 },
        player_positions: [{ is_preferred: true, positions: { code: 'ST' } }],
      },
      // Owned club retiring 40yo legend with high leadership/IQ -> converts into Free Agent Staff!
      {
        id: 2n, world_id: 1n, nationality_id: 3n, first_name: 'Human', last_name: 'Legend', photo_url: '/facepack/ENG2.png',
        birth_season: -37, birth_season_day: 5,
        age: 40, ovr: 68, potential: 68, reputation: 5000, current_club_id: 10n, squad_type: 'FIRST_TEAM', squad_number: 10,
        player_mentality: { professionalism: 90, leadership: 90, determination: 85, ambition: 75, adaptability: 70, loyalty: 90, temperament: 80, pressure_handling: 85, complacency: 20, injury_proneness: 40, greed: 40 },
        player_attributes: { dec: 85, vis: 84, pos: 80, cmp: 82, pas: 80, tec: 78 },
        player_positions: [{ is_preferred: true, positions: { code: 'CM' } }],
      },
      // AI Tier 4 club overqualified star (OVR 63 > 57) -> MUST refuse renewal & enter Free Agency!
      {
        id: 3n, world_id: 1n, nationality_id: 3n, first_name: 'AI', last_name: 'Superstar', photo_url: null,
        age: 22, ovr: 63, potential: 82, reputation: 3500, current_club_id: 20n, squad_type: 'FIRST_TEAM', squad_number: 7,
        player_mentality: { professionalism: 70, loyalty: 45, ambition: 80, greed: 60 },
        player_positions: [{ is_preferred: true, positions: { code: 'RW' } }],
      },
      // AI Tier 4 club tier-fitting player (OVR 50 <= 57) -> MUST auto-renew!
      {
        id: 4n, world_id: 1n, nationality_id: 3n, first_name: 'AI', last_name: 'Regular', photo_url: null,
        age: 24, ovr: 50, potential: 54, reputation: 1100, current_club_id: 20n, squad_type: 'FIRST_TEAM', squad_number: 4,
        player_mentality: { professionalism: 60, loyalty: 65, ambition: 45, greed: 45 },
        player_positions: [{ is_preferred: true, positions: { code: 'CB' } }],
      },
      // AI Tier 4 club retiring 40yo veteran with low aptitude -> retires, does NOT convert to staff
      {
        id: 5n, world_id: 1n, nationality_id: 3n, first_name: 'AI', last_name: 'Veteran', photo_url: null,
        birth_season: -37, birth_season_day: 1,
        age: 40, ovr: 45, potential: 45, reputation: 900, current_club_id: 20n, squad_type: 'FIRST_TEAM', squad_number: 1,
        player_mentality: { professionalism: 30, leadership: 25, determination: 30, ambition: 25, adaptability: 30, loyalty: 70, complacency: 80, temperament: 20, greed: 40 },
        player_attributes: { dec: 35, vis: 35, pos: 35, cmp: 35 },
        player_positions: [{ is_preferred: true, positions: { code: 'GK' } }],
      },
    ],
    player_contracts: [
      { id: 11n, player_id: 1n, club_id: 10n, status: 'ACTIVE', is_loan_contract: false, squad_role: 'ROTATION', end_season_id: 3n, end_date: new Date('2027-04-13Z'), salary: D(3500) },
      { id: 12n, player_id: 2n, club_id: 10n, status: 'ACTIVE', is_loan_contract: false, squad_role: 'KEY_PLAYER', end_season_id: 5n, end_date: new Date('2027-07-01Z'), salary: D(5000) },
      { id: 13n, player_id: 3n, club_id: 20n, status: 'ACTIVE', is_loan_contract: false, squad_role: 'KEY_PLAYER', end_season_id: 3n, end_date: new Date('2027-04-13Z'), salary: D(4000) },
      { id: 14n, player_id: 4n, club_id: 20n, status: 'ACTIVE', is_loan_contract: false, squad_role: 'ROTATION', end_season_id: 3n, end_date: new Date('2027-04-13Z'), salary: D(2000) },
      { id: 15n, player_id: 5n, club_id: 20n, status: 'ACTIVE', is_loan_contract: false, squad_role: 'ROTATION', end_season_id: 3n, end_date: new Date('2027-04-13Z'), salary: D(1800) },
    ],
    staff: [
      { id: 51n, world_id: 1n, nationality_id: 3n, name: 'Human Coach', age: 48, ovr: 62, potential: 70, reputation: 3500, staff_type: 'COACH', coaching_license: 'A', photo_url: null },
      { id: 52n, world_id: 1n, nationality_id: 3n, name: 'AI Coach Active', age: 44, ovr: 52, potential: 60, reputation: 1800, staff_type: 'COACH', coaching_license: 'C', photo_url: null },
      { id: 53n, world_id: 1n, nationality_id: 3n, name: 'AI Coach Retiring', age: 70, ovr: 55, potential: 55, reputation: 2200, staff_type: 'COACH', coaching_license: 'B', photo_url: null },
    ],
    staff_contracts: [
      { id: 61n, staff_id: 51n, club_id: 10n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', status: 'ACTIVE', end_season_id: 3n, end_date: new Date('2027-04-13Z'), salary: D(7000) },
      { id: 62n, staff_id: 52n, club_id: 20n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', status: 'ACTIVE', end_season_id: 3n, end_date: new Date('2027-04-13Z'), salary: D(3500) },
      { id: 63n, staff_id: 53n, club_id: 20n, role: 'ASSISTANT_COACH', squad_type: 'FIRST_TEAM', status: 'ACTIVE', end_season_id: 3n, end_date: new Date('2027-04-13Z'), salary: D(2500) },
    ],
    transfer_offers: [
      { id: 71n, player_id: 5n, status: 'PENDING' },
    ],
    staff_offers: [
      { id: 81n, staff_id: 53n, status: 'PENDING' },
    ],
    club_news: [],
  };

  const prisma = {
    seasons: {
      findFirst: async () => state.season,
    },
    clubs: {
      findMany: async () => state.clubs,
    },
    facilities: {
      findMany: async () => state.facilities,
    },
    players: {
      findMany: async ({ where }) => {
        return state.players.filter((p) => {
          if (where.age?.gte != null && p.age < where.age.gte) return false;
          if (where.current_club_id?.not === null && p.current_club_id === null) return false;
          if (where.current_club_id?.in && !where.current_club_id.in.includes(p.current_club_id)) return false;
          return true;
        });
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const p of state.players) {
          if (where.id?.in?.includes(p.id)) {
            Object.assign(p, data);
            count++;
          }
        }
        return { count };
      },
    },
    player_contracts: {
      findMany: async ({ where }) => {
        if (where.is_loan_contract === true) return [];
        return state.player_contracts
          .filter((c) => c.status === 'ACTIVE' && !c.is_loan_contract && Number(c.end_season_id) <= 3)
          .map((c) => ({ ...c, players: state.players.find((p) => p.id === c.player_id) }));
      },
      update: async ({ where, data }) => {
        const c = state.player_contracts.find((row) => row.id === where.id);
        Object.assign(c, data);
        return c;
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const c of state.player_contracts) {
          const matchId = !where.id?.in || where.id.in.includes(c.id);
          const matchPlayer = !where.player_id?.in || where.player_id.in.includes(c.player_id);
          const matchStatus = !where.status || c.status === where.status;
          if (matchId && matchPlayer && matchStatus) {
            Object.assign(c, data);
            count++;
          }
        }
        return { count };
      },
    },
    formations: {
      findMany: async () => [{ id: 1n }, { id: 2n }],
    },
    staff: {
      findMany: async ({ where }) => {
        if (where?.player_id?.in) {
          return state.staff.filter((s) => s.player_id && where.player_id.in.includes(s.player_id));
        }
        return state.staff;
      },
      create: async ({ data }) => {
        const created = { id: BigInt(500 + state.staff.length), ...data };
        state.staff.push(created);
        return created;
      },
    },
    staff_contracts: {
      findMany: async ({ where }) => {
        return state.staff_contracts
          .filter((sc) => {
            if (sc.status !== 'ACTIVE') return false;
            const st = state.staff.find((s) => s.id === sc.staff_id);
            if (where.staff?.age?.gte != null && (!st || st.age < where.staff.age.gte)) return false;
            if (where.end_season_id?.lte != null && Number(sc.end_season_id) > Number(where.end_season_id.lte)) return false;
            return true;
          })
          .map((sc) => ({ ...sc, staff: state.staff.find((s) => s.id === sc.staff_id) }));
      },
      update: async ({ where, data }) => {
        const sc = state.staff_contracts.find((row) => row.id === where.id);
        Object.assign(sc, data);
        return sc;
      },
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const sc of state.staff_contracts) {
          const matchId = !where.id?.in || where.id.in.includes(sc.id);
          const matchStaff = !where.staff_id?.in || where.staff_id.in.includes(sc.staff_id);
          const matchStatus = !where.status || sc.status === where.status;
          if (matchId && matchStaff && matchStatus) {
            Object.assign(sc, data);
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
          if (where.player_id?.in?.includes(o.player_id) && o.status === where.status) {
            Object.assign(o, data);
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
          if (where.staff_id?.in?.includes(o.staff_id) && o.status === where.status) {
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

  return { state, service: new AiClubMaintenanceService(prisma) };
}

test('processContractsAndRetirements splits owned vs unowned, enforces Tier ceiling, auto-renews AI staff, and emits news ONLY for owned clubs', async () => {
  const { state, service } = createMaintenanceFixture();
  const res = await service.processContractsAndRetirements(1n, 3n, undefined, () => 0.5);

  // Owned club: 1 expiring player + 1 expiring staff + 1 retiring player
  assert.equal(res.ownedExpiredPlayerContracts, 1);
  assert.equal(res.ownedExpiredStaffContracts, 1);
  assert.equal(state.players.find((p) => p.id === 1n).current_club_id, null);
  assert.equal(state.player_contracts.find((c) => c.id === 11n).status, 'EXPIRED');
  assert.equal(state.staff_contracts.find((c) => c.id === 61n).status, 'EXPIRED');

  // Owned club retiring 40yo veteran: RETIRED contract + removed from club
  assert.equal(state.players.find((p) => p.id === 2n).current_club_id, null);
  assert.equal(state.player_contracts.find((c) => c.id === 12n).status, 'RETIRED');

  // Unowned Tier 4 club:
  // - OVR 63 superstar refused renewal -> EXPIRED & Free Agent!
  assert.equal(res.aiReleasedOutgrownPlayers, 1);
  assert.equal(state.players.find((p) => p.id === 3n).current_club_id, null);
  assert.equal(state.player_contracts.find((c) => c.id === 13n).status, 'EXPIRED');

  // - OVR 50 regular auto-renewed with staggered end_season_id > 3!
  assert.equal(res.aiRenewedPlayerContracts, 1);
  assert.equal(state.players.find((p) => p.id === 4n).current_club_id, 20n);
  const renewedPlayerContract = state.player_contracts.find((c) => c.id === 14n);
  assert.equal(renewedPlayerContract.status, 'ACTIVE');
  assert.ok(Number(renewedPlayerContract.end_season_id) >= 5 && Number(renewedPlayerContract.end_season_id) <= 7);

  // - 40yo AI veteran retired cleanly (RETIRED) and pending transfer offer cancelled
  assert.equal(res.retiredPlayersCount, 2);
  assert.equal(res.retiredPlayersConvertedToStaffCount, 1);
  assert.equal(state.player_contracts.find((c) => c.id === 15n).status, 'RETIRED');
  assert.equal(state.transfer_offers[0].status, 'CANCELLED');

  // - High-IQ retiring legend (player 2n) converted into a Free Agent Staff linked via player_id!
  const convertedStaff = state.staff.find((s) => s.player_id === 2n);
  assert.ok(convertedStaff, 'Expected retiring legend 2n to convert into staff');
  assert.equal(convertedStaff.name, 'Human Legend');
  assert.equal(convertedStaff.age, 40);
  assert.equal(convertedStaff.photo_url, '/facepack/ENG2.png');
  assert.ok(convertedStaff.staff_attributes?.create);
  assert.equal(state.staff.some((s) => s.player_id === 5n), false, 'Low-aptitude player 5n must not convert');

  // - Owned club retirement news announces the new staff career!
  const legendNews = state.club_news.find((n) => n.news_type === 'RETIREMENT');
  assert.ok(legendNews && legendNews.title.includes('chuyển sang làm'));

  // - AI active coach auto-renewed; 70yo AI coach retired cleanly and pending staff offer cancelled
  assert.equal(res.aiRenewedStaffContracts, 1);
  assert.equal(res.retiredStaffCount, 1);
  const renewedStaffContract = state.staff_contracts.find((c) => c.id === 62n);
  assert.equal(renewedStaffContract.status, 'ACTIVE');
  assert.ok(Number(renewedStaffContract.end_season_id) >= 5);
  assert.equal(state.staff_contracts.find((c) => c.id === 63n).status, 'RETIRED');
  assert.equal(state.staff_offers[0].status, 'CANCELLED');

  // CRITICAL: ZERO club_news spam for unowned club 20n; ALL news belong to owned club 10n!
  assert.ok(state.club_news.length === 3); // 1 player expiry + 1 staff expiry + 1 player retirement
  assert.ok(state.club_news.every((n) => n.club_id === 10n));
});

test('maintainUnownedClubsForNewSeason graduates U21, signs tier-appropriate Free Agents, auto-generates youth regens, refills 5 staff roles, and tops up sponsorships & solvency', async () => {
  const rng = deterministicRandom(2026);
  let nextPlayerId = 5000n;
  let nextStaffId = 9000n;

  const state = {
    clubs: [
      { id: 20n, world_id: 1n, owner_user_id: null, country_id: 3n, reputation: 1500, competitions: { tier: 4 } },
    ],
    facilities: [
      { club_id: 20n, facility_types: { code: 'YOUTH_ACADEMY' }, facility_levels: { level: 2 } },
      { club_id: 20n, facility_types: { code: 'COMMERCIAL_OFFICE' }, facility_levels: { level: 1 } },
    ],
    positions: [
      { id: 1n, code: 'GK' },
      { id: 2n, code: 'CB' },
      { id: 3n, code: 'CM' },
      { id: 4n, code: 'ST' },
    ],
    formations: [{ id: 1n }, { id: 2n }],
    sponsors: [
      { id: 1n, reputation: 1500 },
      { id: 2n, reputation: 2500 },
      { id: 3n, reputation: 4000 },
    ],
    // Club 20 starts short: 18 First Team (1 GK) + 13 Youth (incl. 1 age-22 graduating youth, 1 GK)
    players: [
      ...Array.from({ length: 18 }, (_, i) => ({
        id: BigInt(100 + i),
        world_id: 1n,
        nationality_id: 3n,
        current_club_id: 20n,
        age: 25,
        ovr: 48,
        potential: 52,
        reputation: 1000,
        squad_type: 'FIRST_TEAM',
        squad_number: i + 1,
        player_mentality: { greed: 50 },
        player_positions: [{ is_preferred: true, positions: { code: i === 0 ? 'GK' : 'CM' } }],
      })),
      // 1 over-age U21 (age 22) -> should graduate to FIRST_TEAM
      {
        id: 200n, world_id: 1n, nationality_id: 3n, current_club_id: 20n,
        age: 22, ovr: 51, potential: 62, reputation: 1100, squad_type: 'YOUTH_U21', squad_number: 1,
        player_mentality: { greed: 50 },
        player_positions: [{ is_preferred: true, positions: { code: 'ST' } }],
      },
      // 12 eligible youth (age 17, only 1 GK) -> below AI_MIN_YOUTH_SIZE (17), MUST generate 8 youth regens (incl. 1 GK) to reach 20!
      ...Array.from({ length: 12 }, (_, i) => ({
        id: BigInt(201 + i),
        world_id: 1n,
        nationality_id: 3n,
        current_club_id: 20n,
        age: 17,
        ovr: 38,
        potential: 65,
        reputation: 600,
        squad_type: 'YOUTH_U21',
        squad_number: i + 2,
        player_mentality: { greed: 50 },
        player_positions: [{ is_preferred: true, positions: { code: i === 0 ? 'GK' : 'CB' } }],
      })),
      // Free Agent pool:
      // - Tier 1 OVR 70 star (TOO HIGH for Tier 4 club! must NOT be signed!)
      {
        id: 300n, world_id: 1n, nationality_id: 3n, current_club_id: null,
        age: 26, ovr: 70, potential: 74, reputation: 5000, squad_type: 'FIRST_TEAM', squad_number: null,
        player_mentality: { greed: 50 },
        player_positions: [{ is_preferred: true, positions: { code: 'ST' } }],
      },
      // - Tier 4 fitting Free Agent GK (OVR 50) -> SHOULD be signed for missing 2nd GK!
      {
        id: 301n, world_id: 1n, nationality_id: 3n, current_club_id: null,
        age: 24, ovr: 50, potential: 55, reputation: 1200, squad_type: 'FIRST_TEAM', squad_number: null,
        player_mentality: { greed: 50 },
        player_positions: [{ is_preferred: true, positions: { code: 'GK' } }],
      },
      // - Tier 4 fitting Free Agent outfielder (OVR 49) -> SHOULD be signed!
      {
        id: 302n, world_id: 1n, nationality_id: 3n, current_club_id: null,
        age: 23, ovr: 49, potential: 54, reputation: 1100, squad_type: 'FIRST_TEAM', squad_number: null,
        player_mentality: { greed: 50 },
        player_positions: [{ is_preferred: true, positions: { code: 'CB' } }],
      },
    ],
    player_contracts: [
      { id: 1n, player_id: 200n, club_id: 20n, squad_role: 'ACADEMY', status: 'ACTIVE' },
    ],
    player_statistics: [],
    staff: [
      // Free agent coach matching Tier 4
      { id: 400n, world_id: 1n, staff_type: 'COACH', age: 45, ovr: 50, potential: 58, reputation: 1800, nationality_id: 3n, coaching_license: 'C' },
    ],
    // Club 20 only has HEAD_COACH active -> missing 4 baseline roles!
    staff_contracts: [
      { id: 1n, staff_id: 401n, club_id: 20n, role: 'HEAD_COACH', squad_type: 'FIRST_TEAM', status: 'ACTIVE' },
    ],
    club_sponsorships: [],
    financial_accounts: [
      { id: 1n, club_id: 20n, balance_cash: -5000000 }, // deeply negative before maintenance!
    ],
  };

  const prisma = {
    clubs: { findMany: async () => state.clubs },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    positions: { findMany: async () => state.positions },
    play_styles: { findMany: async () => catalog },
    formations: { findMany: async () => state.formations },
    sponsors: { findMany: async () => state.sponsors },
    facilities: { findMany: async () => state.facilities },
    players: {
      findMany: async ({ where }) => {
        if (where.current_club_id === null) {
          return state.players.filter((p) => p.current_club_id === null && p.age <= (where.age?.lte ?? 99));
        }
        if (where.current_club_id?.in) {
          return state.players.filter((p) => where.current_club_id.in.includes(p.current_club_id));
        }
        return state.players;
      },
      update: async ({ where, data }) => {
        const p = state.players.find((row) => row.id === where.id);
        Object.assign(p, data);
        return p;
      },
      updateMany: async () => ({ count: 0 }),
      create: async ({ data }) => {
        const created = { id: nextPlayerId++, ...data };
        state.players.push(created);
        return created;
      },
    },
    player_status: { updateMany: async () => ({ count: 0 }) },
    player_contracts: {
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const c of state.player_contracts) {
          if (where.player_id?.in?.includes(c.player_id) && (!where.squad_role || c.squad_role === where.squad_role)) {
            Object.assign(c, data);
            count++;
          }
        }
        return { count };
      },
      createMany: async ({ data }) => {
        state.player_contracts.push(...data);
        return { count: data.length };
      },
    },
    player_statistics: {
      createMany: async ({ data }) => {
        state.player_statistics.push(...data);
        return { count: data.length };
      },
    },
    staff: {
      findMany: async () => state.staff,
      create: async ({ data }) => {
        const created = { id: nextStaffId++, ...data };
        state.staff.push(created);
        if (data.staff_contracts?.create) {
          state.staff_contracts.push({ staff_id: created.id, ...data.staff_contracts.create });
        }
        return created;
      },
    },
    staff_contracts: {
      findMany: async ({ where }) => state.staff_contracts.filter((sc) => where.club_id.in.includes(sc.club_id) && sc.status === 'ACTIVE'),
      createMany: async ({ data }) => {
        state.staff_contracts.push(...data);
        return { count: data.length };
      },
    },
    club_sponsorships: {
      findMany: async () => state.club_sponsorships,
      createMany: async ({ data }) => {
        state.club_sponsorships.push(...data);
        return { count: data.length };
      },
    },
    financial_accounts: {
      findMany: async () => state.financial_accounts,
      update: async ({ where, data }) => {
        const acc = state.financial_accounts.find((a) => a.id === where.id);
        acc.balance_cash += Number(data.balance_cash.increment);
        return acc;
      },
    },
  };

  const service = new AiClubMaintenanceService(prisma);
  const res = await service.maintainUnownedClubsForNewSeason(
    1n,
    { id: 4n, season_number: 4, start_date: new Date('2027-04-14Z'), total_days: 36 },
    undefined,
    rng,
  );

  assert.equal(res.clubsProcessed, 1);
  // 1. Over-age U21 player 200n graduated to FIRST_TEAM and role switched ACADEMY -> ROTATION
  assert.equal(res.aiPromotedYouthCount, 1);
  assert.equal(state.players.find((p) => p.id === 200n).squad_type, 'FIRST_TEAM');
  assert.equal(state.player_contracts.find((c) => c.player_id === 200n).squad_role, 'ROTATION');

  // 2. First Team refilled from 19 -> 23: signed 2 tier-fitting Free Agents (301n GK, 302n CB) + 2 fallback senior players, NEVER poached OVR 70 star (300n)!
  assert.equal(state.players.find((p) => p.id === 300n).current_club_id, null);
  assert.equal(state.players.find((p) => p.id === 301n).current_club_id, 20n);
  assert.equal(state.players.find((p) => p.id === 302n).current_club_id, 20n);
  assert.equal(res.aiSignedFreeAgentPlayersCount, 2);
  assert.equal(res.aiGeneratedSeniorPlayersCount, 2);

  // 3. Youth squad auto-regenerated 8 fresh 14-16yo academy players to reach 20 (with full child objects)
  assert.equal(res.aiGeneratedYouthRegensCount, 8);
  const generatedYouth = state.players.filter((p) => p.id >= 5000n && p.squad_type === 'YOUTH_U21');
  assert.equal(generatedYouth.length, 8);
  for (const gy of generatedYouth) {
    assert.ok(gy.age >= 14 && gy.age <= 16);
    assert.equal(gy.trained_club_id, 20n);
    assert.ok(gy.player_attributes?.create);
    assert.ok(gy.player_mentality?.create);
    assert.ok(gy.player_tactics?.create?.primary_style_id > 0);
    assert.equal(gy.player_contracts?.create?.squad_role, 'ACADEMY');
    assert.equal(gy.player_contracts?.create?.status, 'ACTIVE');
  }
  // At least 1 generated youth is GK so Youth GK count >= 2
  assert.ok(generatedYouth.some((gy) => gy.player_positions?.create?.position_id === 1n));

  // 4. All 5 baseline coach roles filled (1 existing + 1 FA coach hired + 3 freshly generated)
  assert.equal(res.aiHiredFreeAgentStaffCount, 1);
  assert.equal(res.aiGeneratedStaffCount, 3);
  const clubRoles = new Set(state.staff_contracts.filter((c) => c.club_id === 20n && c.status === 'ACTIVE').map((c) => c.role));
  for (const roleSpec of AI_BASELINE_STAFF_ROLES) {
    assert.ok(clubRoles.has(roleSpec.role), `Missing baseline role ${roleSpec.role}`);
  }

  // 5. Sponsorships created (2 ACTIVE) and solvency floor restored balance_cash >= 800,000
  assert.equal(res.aiSponsorshipsCreatedCount, 2);
  assert.equal(state.club_sponsorships.length, 2);
  assert.ok(state.financial_accounts[0].balance_cash >= 800_000);
});

// =========================================================================
// 3. RETIRED PLAYER & STAFF MARKET EXCLUSION TESTS
// =========================================================================

test('TransfersService excludes retired players and staff from market queries and rejects offers to them', async () => {
  let capturedPlayerWhere = null;
  let capturedStaffWhere = null;

  const prisma = {
    clubs: { findUnique: async () => ({ world_id: 1n }) },
    players: {
      count: async ({ where }) => { capturedPlayerWhere = where; return 0; },
      findMany: async () => [],
      findUnique: async ({ where }) => {
        if (where.id === 901n) return { id: 901n, world_id: 1n, age: MAX_MARKET_PLAYER_AGE + 1, current_club_id: null };
        if (where.id === 902n) return { id: 902n, world_id: 1n, age: 38, current_club_id: null };
        return null;
      },
    },
    player_contracts: {
      findFirst: async ({ where }) => {
        if (where.player_id === 902n && where.status === 'RETIRED') return { id: 1n, status: 'RETIRED' };
        return null;
      },
    },
    staff: {
      count: async ({ where }) => { capturedStaffWhere = where; return 0; },
      findMany: async () => [],
      findUnique: async ({ where }) => {
        if (where.id === 801n) return { id: 801n, world_id: 1n, age: MAX_MARKET_STAFF_AGE + 1, staff_type: 'COACH', staff_contracts: [] };
        if (where.id === 802n) return { id: 802n, world_id: 1n, age: 68, staff_type: 'COACH', staff_contracts: [] };
        return null;
      },
    },
    staff_contracts: {
      findFirst: async ({ where }) => {
        if (where.staff_id === 802n && where.status === 'RETIRED') return { id: 1n, status: 'RETIRED' };
        return null;
      },
    },
  };

  const service = new TransfersService(prisma);
  await service.getMarket({ status: 'FREE' }, 10n);
  assert.ok(capturedPlayerWhere.AND.some((c) => c.age?.lte === MAX_MARKET_PLAYER_AGE));
  assert.ok(capturedPlayerWhere.AND.some((c) => c.player_contracts?.none?.status === 'RETIRED'));

  await service.getStaffMarket({ page: 1, limit: 20 });
  assert.ok(capturedStaffWhere.AND.some((c) => c.age?.lte === MAX_MARKET_STAFF_AGE));
  assert.ok(capturedStaffWhere.AND.some((c) => c.staff_contracts?.none?.status?.in?.includes('RETIRED')));

  await assert.rejects(
    service.makeOffer(10n, { player_id: '901', proposed_wage: 2000 }),
    (err) => err.getResponse().code === 'PLAYER_RETIRED',
  );
  await assert.rejects(
    service.makeOffer(10n, { player_id: '902', proposed_wage: 2000 }),
    (err) => err.getResponse().code === 'PLAYER_RETIRED',
  );
  await assert.rejects(
    service.makeStaffOffer({ staff_id: '801', club_id: '10', role_offered: 'HEAD_COACH', proposed_wage: 5000 }),
    (err) => err.getResponse().code === 'STAFF_RETIRED',
  );
  await assert.rejects(
    service.makeStaffOffer({ staff_id: '802', club_id: '10', role_offered: 'HEAD_COACH', proposed_wage: 5000 }),
    (err) => err.getResponse().code === 'STAFF_RETIRED',
  );
});

test('FreeAgentTransfersService rejects pending offers for retired free agents and retired staff', async () => {
  const state = {
    transferOffers: [{ id: 1n, player_id: 901n, status: 'PENDING', to_club_id: null, is_loan: false }],
    staffOffers: [{ id: 2n, staff_id: 801n, status: 'PENDING', current_club_id: null }],
    createdPlayerContracts: 0,
    createdStaffContracts: 0,
  };
  const tx = {
    $queryRaw: async () => [],
    server_timeline: { findUnique: async () => ({ world_id: 1n, season_id: 1n, season_number: 1, season_day: 2, real_date: new Date('2027-01-01Z'), is_paused: false, is_transfer_window_open: true }) },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    players: {
      findMany: async () => [{ id: 901n }],
      findUnique: async () => ({ id: 901n, current_club_id: null, age: 41 }),
    },
    player_contracts: {
      findFirst: async () => null,
      create: async () => { state.createdPlayerContracts++; },
    },
    transfer_offers: {
      updateMany: async ({ where, data }) => {
        for (const o of state.transferOffers) if (o.player_id === where.player_id) Object.assign(o, data);
        return { count: 1 };
      },
    },
    staff: {
      findMany: async () => [{ id: 801n }],
      findUnique: async () => ({ id: 801n, age: 71 }),
    },
    staff_contracts: {
      findFirst: async () => null,
      create: async () => { state.createdStaffContracts++; },
    },
    staff_offers: {
      updateMany: async ({ where, data }) => {
        for (const o of state.staffOffers) if (o.staff_id === where.staff_id) Object.assign(o, data);
        return { count: 1 };
      },
    },
  };
  const freeAgentService = new FreeAgentTransfersService(new TransfersService(tx));
  await freeAgentService.settleDay(tx, 1n);

  assert.equal(state.createdPlayerContracts, 0);
  assert.equal(state.createdStaffContracts, 0);
  assert.equal(state.transferOffers[0].status, 'REJECTED');
  assert.equal(state.staffOffers[0].status, 'REJECTED');
});

test('ageWorldStaff increments ages under 75 via Prisma fallback', async () => {
  let receivedWhere = null;
  let receivedData = null;
  const service = new AiClubMaintenanceService({
    staff: {
      updateMany: async ({ where, data }) => {
        receivedWhere = where;
        receivedData = data;
        return { count: 42 };
      },
    },
  });
  const count = await service.ageWorldStaff(1n);
  assert.equal(count, 42);
  assert.equal(receivedWhere.world_id, 1n);
  assert.equal(receivedWhere.age.lt, 75);
  assert.equal(receivedData.age.increment, 1);
});

test('maintainUnownedClubsForNewSeason excludes Free Agents with pending human offers, deduplicates player_statistics, and supports skipStaffCoverage', async () => {
  let capturedFreeAgentWhere = null;
  let staffQueryCalled = false;
  const createdStats = [];

  const prisma = {
    clubs: {
      findMany: async () => [{ id: 20n, country_id: 3n, reputation: 1200, competitions: { tier: 4 } }],
    },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH', is_active: true }) },
    positions: { findMany: async () => [{ id: 1n, code: 'GK' }, { id: 2n, code: 'CB' }, { id: 3n, code: 'CM' }, { id: 4n, code: 'ST' }] },
    play_styles: { findMany: async () => catalog },
    formations: { findMany: async () => [{ id: 1n }] },
    sponsors: { findMany: async () => [] },
    facilities: { findMany: async () => [] },
    players: {
      findMany: async ({ where }) => {
        if (where.current_club_id === null) {
          capturedFreeAgentWhere = where;
          return [
            { id: 301n, age: 23, ovr: 50, potential: 55, reputation: 1100, nationality_id: 3n, player_mentality: { greed: 50 }, player_positions: [{ is_preferred: true, positions: { code: 'GK' } }] },
          ];
        }
        // 19 first-team players (1 GK) + 18 youth players (2 GK) -> needs to sign 301n GK + fallback seniors, no youth regens
        return [
          ...Array.from({ length: 19 }, (_, idx) => ({
            id: BigInt(100 + idx), current_club_id: 20n, age: 24, ovr: 49, potential: 54,
            squad_type: 'FIRST_TEAM', squad_number: idx + 1,
            player_positions: [{ is_preferred: true, positions: { code: idx === 0 ? 'GK' : 'CM' } }],
          })),
          ...Array.from({ length: 18 }, (_, idx) => ({
            id: BigInt(200 + idx), current_club_id: 20n, age: 18, ovr: 42, potential: 60,
            squad_type: 'YOUTH_U21', squad_number: idx + 1,
            player_positions: [{ is_preferred: true, positions: { code: idx < 2 ? 'GK' : 'CB' } }],
          })),
        ];
      },
      update: async () => ({}),
      create: async ({ data }) => ({ id: 9000n, ...data }),
    },
    player_status: { updateMany: async () => ({ count: 0 }) },
    player_contracts: { createMany: async ({ data }) => ({ count: data.length }) },
    transfer_offers: { updateMany: async () => ({ count: 0 }) },
    player_statistics: {
      // Simulate player 301n already having a season 4 statistics row for club 20n!
      findMany: async () => [{ player_id: 301n, club_id: 20n }],
      createMany: async ({ data }) => {
        createdStats.push(...data);
        return { count: data.length };
      },
    },
    staff: {
      findMany: async () => { staffQueryCalled = true; return []; },
    },
    staff_contracts: { findMany: async () => [] },
    club_sponsorships: { findMany: async () => [] },
    financial_accounts: { findMany: async () => [{ id: 1n, club_id: 20n, balance_cash: 2_000_000 }] },
  };

  const service = new AiClubMaintenanceService(prisma);
  const res = await service.maintainUnownedClubsForNewSeason(
    1n,
    { id: 4n, season_number: 4, start_date: new Date('2027-04-14Z'), total_days: 36 },
    undefined,
    deterministicRandom(99),
    { skipStaffCoverage: true },
  );

  // 1. Free Agent query excludes players with PENDING transfer_offers from human-owned clubs
  assert.equal(capturedFreeAgentWhere.transfer_offers.none.status, 'PENDING');
  assert.deepEqual(
    capturedFreeAgentWhere.transfer_offers.none.clubs_transfer_offers_from_club_idToclubs.owner_user_id,
    { not: null },
  );
  // 2. Duplicate player_statistics row for player 301n was skipped
  assert.equal(res.aiSignedFreeAgentPlayersCount, 1);
  assert.equal(createdStats.length, 0);
  // 3. skipStaffCoverage: true avoided redundant staff pool loading & Step B execution
  assert.equal(staffQueryCalled, false);
  assert.equal(res.aiStaffOffersSentCount, 0);
  assert.equal(res.aiGeneratedStaffCount, 0);
});
