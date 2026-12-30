const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });

const {
  assessIncomingAiStaffPoachOffer,
  computeStaffBuyoutCompensation,
  evaluateEndOfSeasonSpecialistSackings,
  selectEmployedStaffForPoaching,
  shouldClearOutAssistantWithHeadCoach,
} = require('../dist/modules/competitions/ai-staff-lifecycle.rules');
const { AiStaffLifecycleService } = require('../dist/modules/competitions/ai-staff-lifecycle.service');

test('selectEmployedStaffForPoaching selects qualified staff from lower-tier/reputation clubs including USER clubs', () => {
  const pool = [
    {
      id: 101n,
      age: 42,
      ovr: 72,
      potential: 78,
      reputation: 5000,
      nationalityId: 1n,
      staffType: 'COACH',
      coachingLicense: 'PRO',
      tacticalStyle: 'GEGENPRESSING',
      attributes: { tactical: 76, man_management: 74, motivating: 72 },
      currentClubId: 50n,
      currentClubName: 'User FC',
      currentClubOwnerUserId: 7n, // Human-owned club!
      currentClubTier: 2,
      currentClubReputation: 3200,
      currentRole: 'HEAD_COACH',
      currentSalary: 15_000,
      remainingSeasons: 2,
    },
    {
      id: 102n,
      age: 45,
      ovr: 75,
      potential: 75,
      reputation: 6000,
      nationalityId: 1n,
      staffType: 'COACH',
      coachingLicense: 'PRO',
      tacticalStyle: 'TIKI_TAKA',
      attributes: { tactical: 78, man_management: 75, motivating: 75 },
      currentClubId: 60n,
      currentClubName: 'Rival Elite FC',
      currentClubOwnerUserId: null,
      currentClubTier: 1,
      currentClubReputation: 6500, // Higher reputation than buyer (6000) -> NOT a step up
      currentRole: 'HEAD_COACH',
      currentSalary: 40_000,
      remainingSeasons: 3,
    },
  ];

  const pick = selectEmployedStaffForPoaching({
    pool,
    buyingClubId: 10n,
    buyingClubTier: 1,
    buyingClubReputation: 6000,
    buyingClubCountryId: 1n,
    role: 'HEAD_COACH',
    spendableBudget: 5_000_000,
  });

  assert.ok(pick);
  assert.equal(pick.candidate.id, 101n);
  assert.equal(pick.candidate.currentClubOwnerUserId, 7n);
  assert.ok(pick.compensationFee >= 200_000);
});

test('assessIncomingAiStaffPoachOffer accepts buyout meeting threshold and rejects lowball', () => {
  const base = {
    currentSalary: 20_000,
    remainingSeasons: 2,
    staffOvr: 70,
    staffRole: 'SCOUT_DIRECTOR',
    sellerTier: 1,
    sellerAiProfile: 'SELLING_CLUB',
    sellerBalanceCash: 20_000_000,
  };
  const buyout = computeStaffBuyoutCompensation({
    currentSalary: base.currentSalary,
    remainingSeasons: base.remainingSeasons,
    ovr: base.staffOvr,
    role: base.staffRole,
    sellerTier: base.sellerTier,
  });

  const ok = assessIncomingAiStaffPoachOffer({ ...base, compensationFee: buyout });
  assert.equal(ok.accept, true);
  assert.equal(ok.reason, 'BUYOUT_MET');

  const low = assessIncomingAiStaffPoachOffer({ ...base, compensationFee: Math.floor(buyout * 0.4) });
  assert.equal(low.accept, false);
  assert.equal(low.reason, 'BUYOUT_BELOW_MINIMUM');
});

test('shouldClearOutAssistantWithHeadCoach triggers at 65% probability', () => {
  assert.equal(shouldClearOutAssistantWithHeadCoach(() => 0.1), true);
  assert.equal(shouldClearOutAssistantWithHeadCoach(() => 0.64), true);
  assert.equal(shouldClearOutAssistantWithHeadCoach(() => 0.65), false);
  assert.equal(shouldClearOutAssistantWithHeadCoach(() => 0.99), false);
});

test('evaluateEndOfSeasonSpecialistSackings enforces Injury KPI, Youth KPI, Quality Upgrade, and grace period', () => {
  const experienced = { startSeasonNumber: 1, startSeasonDay: 1, currentSeasonNumber: 1, currentSeasonDay: 36, seasonDays: 36 };
  const newlyHired = { startSeasonNumber: 1, startSeasonDay: 33, currentSeasonNumber: 1, currentSeasonDay: 36, seasonDays: 36 };

  const decisions = evaluateEndOfSeasonSpecialistSackings({
    clubTier: 1,
    aiProfile: 'ELITE',
    seasonInjuries: 15, // >= 11 ELITE threshold -> Injury crisis!
    seasonInjuryDays: 140,
    youthMatchesPlayed: 6,
    youthWins: 1, // 16.7% < 35% -> Failed Youth KPI!
    contracts: [
      {
        contractId: 1n,
        staffId: 11n,
        role: 'PHYSIO',
        ovr: 52,
        tenure: experienced,
        attributes: { physiotherapy: 50, injury_prevent: 50, rehabilitation: 50 },
      },
      {
        contractId: 2n,
        staffId: 12n,
        role: 'HEAD_COACH_YOUTH',
        ovr: 54,
        tenure: experienced,
        attributes: { youth_dev: 50, tactical: 52, motivating: 52 },
      },
      {
        contractId: 3n,
        staffId: 13n,
        role: 'SCOUT_DIRECTOR',
        ovr: 45,
        tenure: experienced,
        attributes: { judge_ability: 45, judge_potential: 45, scout_network: 45 },
      },
      {
        contractId: 4n,
        staffId: 14n,
        role: 'FITNESS_COACH',
        ovr: 48,
        tenure: newlyHired, // In grace period -> MUST NOT be sacked
        attributes: { fitness: 48, sports_science: 48 },
      },
    ],
  });

  const byId = new Map(decisions.map((d) => [d.contractId, d.reason]));
  assert.equal(byId.get(1n), 'INJURY_KPI_FAILURE');
  assert.equal(byId.get(2n), 'YOUTH_KPI_FAILURE');
  assert.equal(byId.get(3n), 'QUALITY_UPGRADE_TURNOVER');
  assert.equal(byId.has(4n), false);
});

test('processIncomingAiStaffOffers auto-evaluates AI clubs and NEVER touches user-owned clubs', async () => {
  const responded = [];
  const prisma = {
    staff_offers: {
      findMany: async () => [
        {
          id: 901n,
          current_club_id: 20n,
          role_offered: 'HEAD_COACH',
          compensation_fee: 3_000_000,
          staff: {
            id: 501n,
            ovr: 65,
            staff_contracts: [{ club_id: 20n, role: 'HEAD_COACH', salary: 10_000, end_season_id: 2n }],
          },
          clubs_staff_offers_current_club_idToclubs: {
            id: 20n,
            owner_user_id: null, // AI club -> evaluated!
            ai_profile: 'STANDARD',
            competitions: { tier: 2 },
            financial_accounts: [{ balance_cash: 2_000_000 }],
          },
        },
        {
          id: 902n,
          current_club_id: 30n,
          role_offered: 'HEAD_COACH',
          compensation_fee: 5_000_000,
          staff: {
            id: 502n,
            ovr: 70,
            staff_contracts: [{ club_id: 30n, role: 'HEAD_COACH', salary: 15_000, end_season_id: 2n }],
          },
          clubs_staff_offers_current_club_idToclubs: {
            id: 30n,
            owner_user_id: 99n, // User club -> MUST BE IGNORED!
            ai_profile: 'STANDARD',
            competitions: { tier: 1 },
            financial_accounts: [{ balance_cash: 40_000_000 }],
          },
        },
      ],
    },
  };
  const transfersService = {
    respondStaffOffer: async (offerId, sellerClubId, decision) => {
      responded.push({ offerId, sellerClubId, decision });
    },
  };

  const svc = new AiStaffLifecycleService(prisma, transfersService);
  const res = await svc.processIncomingAiStaffOffers(1n, 1);

  assert.equal(res.evaluated, 1);
  assert.equal(res.accepted, 1);
  assert.equal(responded.length, 1);
  assert.deepEqual(responded[0], { offerId: 901n, sellerClubId: 20n, decision: 'ACCEPTED' });
});

test('processEndOfSeasonSpecialistSackings terminates failing AI specialists using injuries and youth matches', async () => {
  const terminatedIds = [];
  const prisma = {
    clubs: {
      findMany: async () => [{ id: 100n, ai_profile: 'ELITE', competitions: { tier: 1 } }],
    },
    staff_contracts: {
      findMany: async () => [
        {
          id: 701n,
          club_id: 100n,
          staff_id: 801n,
          role: 'PHYSIO',
          start_season_id: 1n,
          start_season_day: 1,
          staff: { ovr: 50, staff_attributes: { physiotherapy: 48, injury_prevent: 48, rehabilitation: 48 } },
        },
      ],
      updateMany: async ({ where }) => {
        terminatedIds.push(...where.id.in);
        return { count: where.id.in.length };
      },
    },
    injuries: {
      findMany: async () =>
        Array.from({ length: 12 }, () => ({
          days_injured: 10,
          players: { current_club_id: 100n },
        })),
    },
    matches: {
      findMany: async () => [],
    },
  };

  const svc = new AiStaffLifecycleService(prisma);
  const res = await svc.processEndOfSeasonSpecialistSackings(1n, { id: 1n, season_number: 1, total_days: 36 });

  assert.equal(res.clubsChecked, 1);
  assert.equal(res.contractsTerminated, 1);
  assert.deepEqual(terminatedIds, [701n]);
});

test('Director roleAttributeFitScore protects high-skill PHYSIO_DIRECTOR/SCOUT_DIRECTOR from false KPI sacking', () => {
  const experienced = { startSeasonNumber: 1, startSeasonDay: 1, currentSeasonNumber: 1, currentSeasonDay: 36, seasonDays: 36 };
  const decisions = evaluateEndOfSeasonSpecialistSackings({
    clubTier: 1,
    aiProfile: 'ELITE',
    seasonInjuries: 15,
    seasonInjuryDays: 140,
    youthMatchesPlayed: 6,
    youthWins: 4,
    contracts: [
      {
        contractId: 10n,
        staffId: 110n,
        role: 'PHYSIO_DIRECTOR',
        ovr: 75,
        tenure: experienced,
        // Low tactical, but elite medical attributes -> must NOT be sacked!
        attributes: { tactical: 20, technical: 20, discipline: 20, physiotherapy: 80, injury_prevent: 82, rehabilitation: 80 },
      },
      {
        contractId: 11n,
        staffId: 111n,
        role: 'SCOUT_DIRECTOR',
        ovr: 75,
        tenure: experienced,
        // Low tactical, but elite scouting attributes -> must NOT be sacked!
        attributes: { tactical: 20, technical: 20, discipline: 20, judge_ability: 82, judge_potential: 84, scout_network: 80, tac_knowledge: 75 },
      },
    ],
  });
  assert.equal(decisions.length, 0);
});

test('processIncomingAiStaffOffers auto-rejects unrecoverable 400 BadRequestException to prevent PENDING deadlock', async () => {
  const rejectedOfferIds = [];
  const prisma = {
    staff_offers: {
      findMany: async () => [
        {
          id: 950n,
          current_club_id: 20n,
          role_offered: 'HEAD_COACH',
          compensation_fee: 3_000_000,
          staff: {
            id: 550n,
            ovr: 65,
            staff_contracts: [{ club_id: 20n, role: 'HEAD_COACH', salary: 10_000, end_season_id: 2n }],
          },
          clubs_staff_offers_current_club_idToclubs: {
            id: 20n,
            owner_user_id: null,
            ai_profile: 'STANDARD',
            competitions: { tier: 2 },
            financial_accounts: [{ balance_cash: 2_000_000 }],
          },
        },
      ],
      updateMany: async ({ where, data }) => {
        if (data.status === 'REJECTED') rejectedOfferIds.push(where.id);
        return { count: 1 };
      },
    },
  };
  const transfersService = {
    respondStaffOffer: async () => {
      const err = new Error('STAFF_INSUFFICIENT_BUDGET');
      err.status = 400;
      throw err;
    },
  };
  const svc = new AiStaffLifecycleService(prisma, transfersService);
  const res = await svc.processIncomingAiStaffOffers(1n, 1);
  assert.equal(res.evaluated, 1);
  assert.equal(res.rejected, 1);
  assert.deepEqual(rejectedOfferIds, [950n]);
});
