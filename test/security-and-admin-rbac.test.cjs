const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
require('tsconfig-paths').register({ baseUrl: './dist', paths: { '@/*': ['*'] } });
const { BadRequestException, ConflictException, ForbiddenException, UnauthorizedException } = require('@nestjs/common');

const { AdminAuthGuard } = require('../dist/common/guards/admin-auth.guard');
const {
  parseBoundedInt,
  parseOptionalPositiveBigInt,
  parsePositiveBigInt,
} = require('../dist/common/pipes/parse-bigint.pipe');
const { TransfersController } = require('../dist/modules/transfers/transfers.controller');
const { PLAYER_ATTR_COL_MAP, TransfersService } = require('../dist/modules/transfers/transfers.service');
const { PlayersController } = require('../dist/modules/players/players.controller');
const { TacticsController } = require('../dist/modules/tactics/tactics.controller');
const { TacticsService } = require('../dist/modules/tactics/tactics.service');
const { isStrictFinalRoundOrStage, SeasonTrophiesService } = require('../dist/modules/competitions/season-trophies.service');
const { CompetitionsService } = require('../dist/modules/competitions/competitions.service');
const { MatchesGateway } = require('../dist/modules/matches/matches.gateway');

function mockExecContext(req) {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  };
}

// =========================================================================
// 1. AdminAuthGuard (RBAC + X-Admin-Secret)
// =========================================================================
test('AdminAuthGuard enforces ADMIN JWT role or timing-safe X-Admin-Secret', async () => {
  const prevSecret = process.env.ADMIN_API_SECRET;
  process.env.ADMIN_API_SECRET = 'super-secret-admin-key-2026';
  try {
    const guard = new AdminAuthGuard();

    // 1. Valid X-Admin-Secret header bypasses JWT check
    const secretReq = { headers: { 'x-admin-secret': 'super-secret-admin-key-2026' } };
    assert.equal(await guard.canActivate(mockExecContext(secretReq)), true);
    assert.equal(secretReq.user.role, 'ADMIN');

    // 2. Wrong X-Admin-Secret falls through to JWT check -> rejects if unauthenticated
    // Override parent JwtAuthGuard.canActivate to simulate Passport outcomes cleanly
    const origSuper = Object.getPrototypeOf(AdminAuthGuard.prototype).canActivate;
    Object.getPrototypeOf(AdminAuthGuard.prototype).canActivate = async (ctx) => {
      const req = ctx.switchToHttp().getRequest();
      if (!req.mockJwtUser) throw new UnauthorizedException();
      req.user = req.mockJwtUser;
      return true;
    };
    try {
      await assert.rejects(
        guard.canActivate(mockExecContext({ headers: { 'x-admin-secret': 'wrong-secret' } })),
        err => err instanceof UnauthorizedException,
      );

      // 3. Authenticated USER role -> 403 Forbidden
      await assert.rejects(
        guard.canActivate(mockExecContext({ headers: {}, mockJwtUser: { id: '2', role: 'USER', clubId: '10' } })),
        err => err instanceof ForbiddenException,
      );

      // 4. Authenticated ADMIN role -> allowed
      assert.equal(
        await guard.canActivate(mockExecContext({ headers: {}, mockJwtUser: { id: '1', role: 'ADMIN', clubId: null } })),
        true,
      );
    } finally {
      Object.getPrototypeOf(AdminAuthGuard.prototype).canActivate = origSuper;
    }
  } finally {
    if (prevSecret === undefined) delete process.env.ADMIN_API_SECRET;
    else process.env.ADMIN_API_SECRET = prevSecret;
  }
});

// =========================================================================
// 2. BigInt & pagination validation utilities
// =========================================================================
test('parsePositiveBigInt, parseOptionalPositiveBigInt, and parseBoundedInt enforce strict bounds', () => {
  assert.equal(parsePositiveBigInt('1', 'ID'), 1n);
  assert.equal(parsePositiveBigInt('18446744073709551615', 'ID'), 18446744073709551615n);

  for (const bad of ['', '0', '-1', 'abc', '1.5', '18446744073709551616', null, undefined]) {
    assert.throws(() => parsePositiveBigInt(bad, 'ID'), err => err instanceof BadRequestException);
  }

  assert.equal(parseOptionalPositiveBigInt(undefined, 'ID'), undefined);
  assert.equal(parseOptionalPositiveBigInt('', 'ID'), undefined);
  assert.equal(parseOptionalPositiveBigInt('42', 'ID'), 42n);
  assert.throws(() => parseOptionalPositiveBigInt('not-a-number', 'ID'), err => err instanceof BadRequestException);

  assert.equal(parseBoundedInt('5000', 20, 1, 100), 100);
  assert.equal(parseBoundedInt('-5', 20, 1, 100), 1);
  assert.equal(parseBoundedInt('abc', 20, 1, 100), 20);
  assert.equal(parseBoundedInt('35', 20, 1, 100), 35);
});

// =========================================================================
// 3. TransfersController & PlayersController IDOR / Boolean('false') fixes
// =========================================================================
test('TransfersController blocks clubless and cross-club IDOR attacks and fixes isLoan="false"', async () => {
  let capturedMarketArgs = null;
  const serviceStub = {
    getMarket: async (params, clubId) => {
      capturedMarketArgs = { params, clubId };
      return { items: [], total: 0 };
    },
    cancelOffer: async () => ({ ok: true }),
    respondOffer: async () => ({ ok: true }),
    terminatePlayerContract: async () => ({ ok: true }),
    hireStaff: async () => ({ ok: true }),
  };
  const controller = new TransfersController(serviceStub);
  const clublessUser = { id: '5', username: 'u', role: 'USER', clubId: null };
  const club10User = { id: '6', username: 'u2', role: 'USER', clubId: '10' };

  // Clubless user cannot call transfer actions
  await assert.rejects(
    controller.cancelOffer(clublessUser, '99', { club_id: '10' }),
    err => err instanceof ForbiddenException,
  );
  await assert.rejects(
    controller.terminatePlayerContract(clublessUser, '55', { club_id: '10' }),
    err => err instanceof ForbiddenException,
  );
  await assert.rejects(
    controller.hireStaff(clublessUser, { clubId: '10', staffId: '77' }),
    err => err instanceof ForbiddenException,
  );

  // Rival club ID rejected even if authenticated
  await assert.rejects(
    controller.respondOffer(club10User, '99', { club_id: '20', response: 'ACCEPTED' }),
    err => err instanceof ForbiddenException,
  );
  await assert.rejects(
    controller.getOffersForClub(club10User, '20'),
    err => err instanceof ForbiddenException,
  );

  // Query string isLoan="false" must be parsed as false, not true
  await controller.getMarket(club10User, 1, 20, 'ALL', 'false');
  assert.equal(capturedMarketArgs.params.isLoan, false);
  assert.equal(capturedMarketArgs.clubId, 10n);
});

test('PlayersController rejects clubless users on transfer-listing and squad move endpoints', async () => {
  const controller = new PlayersController({
    updateTransferListing: async () => ({ ok: true }),
    updatePlayerSquad: async () => ({ ok: true }),
  });
  const clublessUser = { id: '5', username: 'u', role: 'USER', clubId: null };

  await assert.rejects(
    controller.updateTransferListing('123', { is_transfer_listed: true }, clublessUser),
    err => err instanceof ForbiddenException,
  );
  await assert.rejects(
    controller.updateSquad('123', { squad_type: 'FIRST_TEAM' }, clublessUser),
    err => err instanceof ForbiddenException,
  );
});

// =========================================================================
// 4. TacticsController & TacticsService authorization and cross-club player guard
// =========================================================================
test('TacticsController enforces club ownership / ADMIN role and TacticsService blocks rival players', async () => {
  const tacticController = new TacticsController({
    getClubTactic: async () => ({ ok: true }),
    updateClubTactic: async () => ({ ok: true }),
  });
  const club10User = { id: '6', username: 'u', role: 'USER', clubId: '10' };
  const adminUser = { id: '1', username: 'admin', role: 'ADMIN', clubId: null };

  await assert.rejects(
    tacticController.getClubTactic(club10User, '20', 'FIRST_TEAM'),
    err => err instanceof ForbiddenException,
  );
  await assert.rejects(
    tacticController.updateClubTactic(club10User, '20', {}, 'FIRST_TEAM'),
    err => err instanceof ForbiddenException,
  );
  // Admin can inspect/edit any club
  assert.deepEqual(await tacticController.getClubTactic(adminUser, '20', 'FIRST_TEAM'), { ok: true });

  // Service blocks assigning a rival club's player into our tactic
  const prisma = {
    tactical_instructions: { findMany: async () => [] },
    $transaction: async fn => fn({
      $queryRaw: async () => [],
      players: {
        // Player 999 does NOT belong to club 10 -> returns empty array
        findMany: async () => [],
      },
    }),
  };
  const tacticsService = new TacticsService(prisma);
  await assert.rejects(
    tacticsService.updateClubTactic(10n, {
      formationId: '1',
      positions: [{ formationPositionId: '1', playerId: '999' }],
    }, 'FIRST_TEAM'),
    err => err instanceof ForbiddenException,
  );

  // Duplicate player assignment rejected
  await assert.rejects(
    tacticsService.updateClubTactic(10n, {
      formationId: '1',
      positions: [
        { formationPositionId: '1', playerId: '50' },
        { formationPositionId: '2', playerId: '50' },
      ],
    }, 'FIRST_TEAM'),
    err => err instanceof BadRequestException,
  );

  // formatPlayerData uses is_preferred (not broken is_natural)
  const formatted = tacticsService.formatPlayerData({
    id: 77n,
    first_name: 'Nguyen',
    last_name: 'A',
    age: 22,
    squad_type: 'FIRST_TEAM',
    player_positions: [
      { is_preferred: false, positions: { code: 'CM' } },
      { is_preferred: true, positions: { code: 'ST' } },
    ],
    player_status: { condition: 95, fitness: 95 },
    injuries: [],
    player_suspensions: [],
  });
  assert.equal(formatted.position, 'ST');
});

// =========================================================================
// 5. TransfersService schema column map & atomic respondOffer protection
// =========================================================================
test('PLAYER_ATTR_COL_MAP maps GK attributes to gk_* columns and excludes non-existent columns', () => {
  assert.equal(PLAYER_ATTR_COL_MAP['ref'], 'gk_ref');
  assert.equal(PLAYER_ATTR_COL_MAP['han'], 'gk_han');
  assert.equal(PLAYER_ATTR_COL_MAP['aer'], 'gk_aer');
  assert.equal(PLAYER_ATTR_COL_MAP['ooo'], 'gk_ooo');
  assert.equal(PLAYER_ATTR_COL_MAP['kic'], 'gk_kic');
  for (const invalid of ['nat', 'pwr', 'res', 'ant', 'det', 'con', 'lea', 'cmd', 'thr', 'pun', 'rus', 'com']) {
    assert.equal(PLAYER_ATTR_COL_MAP[invalid], undefined);
  }
});

test('TransfersService.respondOffer rejects concurrent double-accept atomically', async () => {
  const prisma = {
    transfer_offers: {
      findUnique: async () => ({
        id: 1n,
        player_id: 50n,
        from_club_id: 10n,
        to_club_id: 20n,
        offer_amount: 500000,
        is_loan: false,
        status: 'PENDING',
        players: { id: 50n, world_id: 1n, first_name: 'A', last_name: 'B', age: 23, current_club_id: 20n },
        clubs_transfer_offers_from_club_idToclubs: { id: 10n, name: 'Buyer', financial_accounts: [{ id: 1n, balance_cash: 1000000 }] },
        clubs_transfer_offers_to_club_idToclubs: { id: 20n, name: 'Seller', financial_accounts: [{ id: 2n, balance_cash: 1000000 }] },
      }),
    },
    server_timeline: { findUnique: async () => ({ world_id: 1n, is_transfer_window_open: true, season_id: 1n, season_number: 1, season_day: 2 }) },
    currencies: { findFirst: async () => ({ id: 1n, code: 'CASH' }) },
    $transaction: async fn => fn({
      $queryRaw: async () => [],
      transfer_offers: {
        // Simulates another request having already transitioned PENDING -> ACCEPTED
        updateMany: async () => ({ count: 0 }),
      },
    }),
  };

  const service = new TransfersService(prisma);
  await assert.rejects(
    service.respondOffer(1n, 20n, 'ACCEPTED'),
    err => err instanceof BadRequestException,
  );
});

// =========================================================================
// 6. SeasonTrophiesService strict final matching (no premature trophies)
// =========================================================================
test('isStrictFinalRoundOrStage excludes Quarter-finals/Semi-finals/legs and matches true Finals', () => {
  assert.equal(isStrictFinalRoundOrStage('Quarter-finals', 'Knockout Stage'), false);
  assert.equal(isStrictFinalRoundOrStage('Quarter-finals - 2nd Leg', 'Final Stage'), false);
  assert.equal(isStrictFinalRoundOrStage('Semi-finals', 'Knockout Stage'), false);
  assert.equal(isStrictFinalRoundOrStage('Bán kết', 'Vòng Chung Kết'), false);
  assert.equal(isStrictFinalRoundOrStage('Tứ kết', 'Knockout'), false);
  assert.equal(isStrictFinalRoundOrStage('Round of 16', 'Knockout Stage'), false);

  assert.equal(isStrictFinalRoundOrStage('Final', 'Knockout Stage'), true);
  assert.equal(isStrictFinalRoundOrStage('Continental Cup Final', 'Knockout Stage'), true);
  assert.equal(isStrictFinalRoundOrStage('Youth Cup Final', 'Knockout Stage'), true);
  assert.equal(isStrictFinalRoundOrStage('Chung kết', 'Cúp Quốc Gia'), true);
  assert.equal(isStrictFinalRoundOrStage('', 'Super Cup Final'), true);
});

test('SeasonTrophiesService.awardCupFinalTrophyImmediate refuses Quarter-final matches', async () => {
  let createdTrophies = 0;
  const prisma = {
    matches: {
      findUnique: async () => ({
        id: 100n,
        status: 'FINISHED',
        home_club_id: 1n,
        away_club_id: 2n,
        home_score: 2,
        away_score: 0,
        competition_seasons: {
          id: 10n,
          name: 'Cup',
          is_trophies_awarded: false,
          competitions: { id: 6n, name: 'National Cup', competition_type: 'DOMESTIC_CUP', participant_type: 'CLUB' },
          seasons: { id: 1n, season_number: 1 },
        },
        competition_stages: { name: 'Knockout Stage' },
        stage_rounds: { name: 'Quarter-finals' },
      }),
    },
    club_trophies: { create: async () => { createdTrophies++; } },
  };
  const service = new SeasonTrophiesService(prisma);
  const res = await service.awardCupFinalTrophyImmediate(100n);
  assert.equal(res.awarded, false);
  assert.equal(createdTrophies, 0);
});

// =========================================================================
// 7. CompetitionsService multi-group promotion/relegation & atomic transition guard
// =========================================================================
test('CompetitionsService.processPromotionsAndRelegations handles every group in multi-group Tier 2', async () => {
  const clubUpdates = [];
  const makeGroupStandings = (prefix) =>
    Array.from({ length: 16 }, (_, idx) => ({
      club_id: BigInt(prefix * 100 + idx + 1),
      position: idx + 1,
      points: 50 - idx,
      clubs: { id: BigInt(prefix * 100 + idx + 1), name: `Club ${prefix}-${idx + 1}` },
    }));

  const prisma = {
    competition_seasons: {
      findMany: async () => [
        {
          id: 2n,
          country_id: 1n,
          competitions: { tier: 2 },
          competition_stages: [
            {
              stage_groups: [
                { id: 1n, order_no: 1, stage_standings: makeGroupStandings(1) },
                { id: 2n, order_no: 2, stage_standings: makeGroupStandings(2) },
              ],
              stage_standings: [],
            },
          ],
        },
      ],
    },
    clubs: {
      update: async ({ where, data }) => {
        clubUpdates.push({ id: where.id, toComp: data.current_competition_id });
      },
    },
  };

  const service = new CompetitionsService(prisma, {}, {}, {});
  const res = await service.processPromotionsAndRelegations(1n, undefined, 1n);

  assert.equal(res.promotions.length, 2);
  assert.deepEqual(res.promotions.map(p => p.clubId), ['101', '201']);
  assert.equal(res.relegations.length, 4);
  assert.deepEqual(res.relegations.map(r => r.clubId), ['115', '116', '215', '216']);
  assert.equal(clubUpdates.length, 6);
});

test('CompetitionsService.processSeasonTransition throws 409 Conflict when season already transitioning', async () => {
  const prisma = {
    seasons: {
      findUnique: async () => ({ id: 1n, world_id: 1n, season_number: 1, status: 'ACTIVE' }),
      updateMany: async () => ({ count: 0 }),
    },
  };
  const service = new CompetitionsService(prisma, {}, {}, {});
  await assert.rejects(
    service.processSeasonTransition({ worldId: '1', completedSeasonId: '1' }),
    err => err instanceof ConflictException,
  );
});

// =========================================================================
// 8. MatchesGateway authorization & room limit
// =========================================================================
test('MatchesGateway blocks non-ADMIN live simulation and validates joinMatch inputs', async () => {
  let simCalled = false;
  const gateway = new MatchesGateway(
    { simulateMatch: async () => { simCalled = true; return { events: [] }; } },
    {},
    {},
  );

  const userSocket = { id: 's1', data: { user: { id: '2', role: 'USER' } }, rooms: new Set(['s1']), join(r) { this.rooms.add(r); } };
  const simRes = await gateway.handleStartLiveSimulation(userSocket, { matchId: '10' });
  assert.equal(simRes.event, 'error');
  assert.equal(simCalled, false);

  const badJoin = gateway.handleJoinMatch(userSocket, { matchId: '../bad' });
  assert.equal(badJoin.event, 'error');

  // Joining up to 10 match rooms succeeds, 11th is rejected
  for (let i = 1; i <= 10; i++) {
    const ok = gateway.handleJoinMatch(userSocket, { matchId: String(i) });
    assert.equal(ok.event, 'joined');
  }
  const overLimit = gateway.handleJoinMatch(userSocket, { matchId: '11' });
  assert.equal(overLimit.event, 'error');
});
