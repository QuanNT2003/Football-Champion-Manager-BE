const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('reflect-metadata');

const { BadRequestException, InternalServerErrorException, Logger } = require('@nestjs/common');
const { WsException } = require('@nestjs/websockets');
const {
  ModuleFileLogger,
  formatLogDate,
  resolveModuleLogName,
  resolveModuleFromRequest,
  sanitizeModuleName,
  sanitizeUrlForLog,
} = require('../dist/common/logger/module-file-logger');
const { AllExceptionsFilter } = require('../dist/common/filters/all-exceptions.filter');

function createTempLogsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fc-be-logs-'));
}

test('formatLogDate formats date as YYYY_DD_MM and supports explicit timeZone', () => {
  const sampleDate = new Date(2026, 11, 30, 11, 25, 0);
  assert.equal(formatLogDate(sampleDate), '2026_30_12');

  // 2026-12-30T18:30:00Z -> 2026-12-31 01:30 in Asia/Ho_Chi_Minh (+07:00)
  const utcDate = new Date('2026-12-30T18:30:00.000Z');
  assert.equal(formatLogDate(utcDate, 'UTC'), '2026_30_12');
  assert.equal(formatLogDate(utcDate, 'Asia/Ho_Chi_Minh'), '2026_31_12');
});

test('sanitizeModuleName prevents path traversal and normalizes names', () => {
  assert.equal(sanitizeModuleName('../../etc/passwd'), 'etc_passwd');
  assert.equal(sanitizeModuleName('..\\..\\windows\\system32'), 'windowssystem32');
  assert.equal(sanitizeModuleName('///'), 'system');
  assert.equal(sanitizeModuleName('NotificationService'), 'notification');
  assert.equal(sanitizeModuleName('PaymentGateway'), 'payment');
});

test('resolveModuleLogName maps services and controllers to module log names', () => {
  assert.equal(resolveModuleLogName('TransfersService'), 'transfers');
  assert.equal(resolveModuleLogName('AiTransferOffersService'), 'transfers');
  assert.equal(resolveModuleLogName('FreeAgentTransfersService'), 'transfers');
  assert.equal(resolveModuleLogName('MatchSimulatorService'), 'matches');
  assert.equal(resolveModuleLogName('MatchAutoSchedulerService'), 'matches');
  assert.equal(resolveModuleLogName('AiMarketShoppingService'), 'competitions');
  assert.equal(resolveModuleLogName('FacilityUpgradeScheduler'), 'clubs');
  assert.equal(resolveModuleLogName('WeeklyFinanceScheduler'), 'finances');
  assert.equal(resolveModuleLogName('GameWorldService'), 'game_world');
  assert.equal(resolveModuleLogName('StaffLicenseService'), 'staff_licenses');
  assert.equal(resolveModuleLogName('PrismaService'), 'prisma');
  assert.equal(resolveModuleLogName('Bootstrap'), 'system');
});

test('resolveModuleFromRequest maps API routes accurately including ClubsController sub-routes', () => {
  assert.equal(resolveModuleFromRequest(undefined, '/api/v1/transfers/offers?page=1'), 'transfers');
  assert.equal(resolveModuleFromRequest(undefined, '/api/v1/matches/123/simulate'), 'matches');
  assert.equal(resolveModuleFromRequest(undefined, '/api/v1/clubs/5/academy/promote'), 'academy');
  assert.equal(
    resolveModuleFromRequest(undefined, '/api/v1/clubs/5/staff-license-courses'),
    'staff_licenses',
  );
  // ClubsController owns :id/matches and :id/transfers
  assert.equal(resolveModuleFromRequest(undefined, '/api/v1/clubs/5/matches'), 'clubs');
  assert.equal(resolveModuleFromRequest(undefined, '/api/v1/clubs/5/transfers'), 'clubs');
  assert.equal(resolveModuleFromRequest(undefined, '/api/v1/clubs/5'), 'clubs');
  assert.equal(resolveModuleFromRequest(undefined, '/api/v1/game-worlds/1'), 'game_world');
  assert.equal(resolveModuleFromRequest(undefined, '/unknown/path'), 'system');
});

test('sanitizeUrlForLog redacts sensitive query params and strips CRLF/ANSI', () => {
  const dirty = '/api/v1/auth/callback?code=ok&access_token=secret123&password=abc\r\nFAKE';
  const safe = sanitizeUrlForLog(dirty);
  assert.ok(!safe.includes('secret123'));
  assert.ok(!safe.includes('abc'));
  assert.ok(!safe.includes('\r'));
  assert.ok(!safe.includes('\n'));
  assert.match(safe, /code=ok/);
  assert.match(safe, /access_token=%5BREDACTED%5D/);
});

test('ModuleFileLogger writes error/fatal logs, redacts secrets, handles circular/throwing objects, and truncates huge entries', async () => {
  const tempDir = createTempLogsDir();
  try {
    const fixedDate = new Date(2026, 11, 30, 14, 5, 9, 123);
    const fileLogger = new ModuleFileLogger({
      logsDir: tempDir,
      now: () => fixedDate,
      maxEntryLength: 1024,
    });
    Logger.overrideLogger(fileLogger);

    const transfersLogger = new Logger('TransfersService');
    const matchesLogger = new Logger('MatchSimulatorService');

    transfersLogger.log('Normal info log should not create error file');
    transfersLogger.warn('Warning log should not create error file');
    await fileLogger.flush();
    assert.equal(fs.readdirSync(tempDir).length, 0);

    const sampleErr = new Error('Transfer offer transaction failed');
    sampleErr.code = 'P2028';
    sampleErr.authorization = 'Bearer super-secret-jwt';
    const circular = { label: 'loop', apiKey: 'my-api-key' };
    circular.self = circular;
    sampleErr.cause = circular;

    transfersLogger.error('\x1B[31mKhông thể xử lý offer AI\x1B[0m', sampleErr);
    matchesLogger.error('Match 99 timeout', 'Error: timeout\n    at sim.ts:10:5');
    transfersLogger.fatal('Critical transfer lock failure');

    // Unserializable object with throwing toJSON
    const badObj = {
      toJSON() {
        throw new Error('boom toJSON');
      },
    };
    matchesLogger.error('Bad metadata object', badObj);

    // Oversized message should be truncated
    matchesLogger.error('X'.repeat(2500));

    await fileLogger.flush();

    const files = fs.readdirSync(tempDir).sort();
    assert.deepEqual(files, [
      'matches_2026_30_12.log',
      'transfers_2026_30_12.log',
    ]);

    const transferContent = fs.readFileSync(
      path.join(tempDir, 'transfers_2026_30_12.log'),
      'utf8',
    );
    assert.match(transferContent, /\[2026-12-30 14:05:09\.123\] \[ERROR\] \[TransfersService\]/);
    assert.match(transferContent, /Không thể xử lý offer AI/);
    assert.ok(!transferContent.includes('\x1B[31m'));
    assert.match(transferContent, /"code": "P2028"/);
    assert.ok(!transferContent.includes('super-secret-jwt'));
    assert.ok(!transferContent.includes('my-api-key'));
    assert.match(transferContent, /\[REDACTED\]/);
    assert.match(transferContent, /\[Circular\]/);
    assert.match(transferContent, /\[FATAL\] \[TransfersService\]/);

    const matchContent = fs.readFileSync(
      path.join(tempDir, 'matches_2026_30_12.log'),
      'utf8',
    );
    assert.match(matchContent, /Match 99 timeout/);
    assert.match(matchContent, /at sim\.ts:10:5/);
    assert.match(matchContent, /\[Unserializable Object\]/);
    assert.match(matchContent, /\.\.\.\[truncated\]/);
  } finally {
    Logger.overrideLogger(true);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('AllExceptionsFilter preserves http-errors 4xx, guards isHeadersSent, logs 5xx, and handles WebSocket exceptions', async () => {
  const tempDir = createTempLogsDir();
  try {
    const fixedDate = new Date(2026, 11, 30, 15, 0, 0, 0);
    const fileLogger = new ModuleFileLogger({
      logsDir: tempDir,
      now: () => fixedDate,
    });

    const replies = [];
    const ended = [];
    let headersSent = false;
    const httpAdapterHost = {
      httpAdapter: {
        isHeadersSent: () => headersSent,
        reply: (_res, body, status) => {
          replies.push({ body, status });
        },
        end: (res) => {
          ended.push(res);
        },
      },
    };
    const filter = new AllExceptionsFilter(httpAdapterHost, fileLogger);

    const makeHttpHost = (method, url) => ({
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => ({ method, originalUrl: url, user: { id: 42n } }),
        getResponse: () => ({ id: 'res' }),
      }),
    });

    // 1. 400 HttpException -> returns 400, does NOT write to error log
    filter.catch(
      new BadRequestException('Invalid transfer price'),
      makeHttpHost('POST', '/api/v1/transfers/offers'),
    );
    assert.equal(replies[0].status, 400);

    // 2. Express body-parser SyntaxError (http-errors 400) -> returns 400, does NOT write to error log
    const malformedJsonErr = new SyntaxError('Unexpected token } in JSON');
    malformedJsonErr.statusCode = 400;
    filter.catch(malformedJsonErr, makeHttpHost('POST', '/api/v1/auth/login'));
    assert.equal(replies[1].status, 400);
    assert.equal(replies[1].body.statusCode, 400);

    // 3. Payload too large (http-errors 413) -> returns 413, does NOT write to error log
    const payloadErr = new Error('request entity too large');
    payloadErr.statusCode = 413;
    filter.catch(payloadErr, makeHttpHost('POST', '/api/v1/transfers/offers'));
    assert.equal(replies[2].status, 413);

    await fileLogger.flush();
    assert.equal(fs.readdirSync(tempDir).length, 0);

    // 4. Unhandled Error -> returns 500, writes to transfers_2026_30_12.log with redacted query token
    filter.catch(
      new Error('Unexpected database disconnect'),
      makeHttpHost('POST', '/api/v1/transfers/offers?token=secret_xyz&page=1'),
    );
    assert.equal(replies[3].status, 500);
    assert.deepEqual(replies[3].body, {
      statusCode: 500,
      message: 'Internal server error',
    });

    // 5. 500 HttpException with headers already sent -> calls end() instead of reply()
    headersSent = true;
    filter.catch(
      new InternalServerErrorException('Academy promotion crashed'),
      makeHttpHost('POST', '/api/v1/clubs/7/academy/promote'),
    );
    assert.equal(ended.length, 1);
    assert.equal(replies.length, 4);
    headersSent = false;

    // 6. WebSocket WsException -> emits error to client, does NOT write to error log
    const wsEvents = [];
    const makeWsHost = () => ({
      getType: () => 'ws',
      switchToWs: () => ({
        getClient: () => ({
          emit: (event, payload) => wsEvents.push({ event, payload }),
        }),
      }),
    });

    filter.catch(new WsException('Invalid match room'), makeWsHost());
    assert.deepEqual(wsEvents[0], {
      event: 'exception',
      payload: { status: 'error', message: 'Invalid match room' },
    });

    // 7. WebSocket unexpected Error -> emits Internal server error AND writes to matches_2026_30_12.log
    filter.catch(new Error('Socket room crash'), makeWsHost());
    assert.deepEqual(wsEvents[1], {
      event: 'exception',
      payload: { status: 'error', message: 'Internal server error' },
    });

    await fileLogger.flush();

    const files = fs.readdirSync(tempDir).sort();
    assert.deepEqual(files, [
      'academy_2026_30_12.log',
      'matches_2026_30_12.log',
      'transfers_2026_30_12.log',
    ]);

    const transferLog = fs.readFileSync(
      path.join(tempDir, 'transfers_2026_30_12.log'),
      'utf8',
    );
    assert.match(transferLog, /Unhandled HTTP 500 POST \/api\/v1\/transfers\/offers/);
    assert.ok(!transferLog.includes('secret_xyz'));
    assert.match(transferLog, /"userId": "42"/);

    const matchesLog = fs.readFileSync(
      path.join(tempDir, 'matches_2026_30_12.log'),
      'utf8',
    );
    assert.match(matchesLog, /Unhandled WebSocket exception/);
    assert.match(matchesLog, /Socket room crash/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
