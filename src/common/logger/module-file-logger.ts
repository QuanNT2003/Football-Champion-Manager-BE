import { ConsoleLogger, ConsoleLoggerOptions } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

export interface ModuleFileLoggerOptions extends ConsoleLoggerOptions {
  logsDir?: string;
  now?: () => Date;
  timeZone?: string;
  maxEntryLength?: number;
}

export interface FileErrorEntryParams {
  level: 'ERROR' | 'FATAL';
  context?: string;
  moduleName?: string;
  messages: unknown[];
  stack?: string;
  metadata?: Record<string, unknown>;
  sync?: boolean;
}

const DEFAULT_MAX_ENTRY_LENGTH = 32 * 1024;
const ANSI_ESCAPE_REGEX = /\x1B\[[0-9;]*[A-Za-z]/g;
const SENSITIVE_KEY_REGEX =
  /pass(word)?|token|secret|authorization|cookie|api[-_]?key|private[-_]?key|credential/i;

const CONTEXT_TO_MODULE: Record<string, string> = {
  // Academy
  AcademyService: 'academy',
  AcademyController: 'academy',

  // Auth
  AuthService: 'auth',
  GoogleAuthService: 'auth',
  GoogleTokenVerifier: 'auth',
  JwtStrategy: 'auth',
  AuthController: 'auth',

  // Clubs
  ClubsService: 'clubs',
  FacilityUpgradeScheduler: 'clubs',
  ClubsController: 'clubs',

  // Competitions
  CompetitionsService: 'competitions',
  CompetitionsController: 'competitions',
  AiClubMaintenanceService: 'competitions',
  AiMarketShoppingService: 'competitions',
  AiPlayerRecruitmentService: 'competitions',
  AiStaffLifecycleService: 'competitions',
  ContinentalCoefficientService: 'competitions',
  RetirementService: 'competitions',
  SeasonTrophiesService: 'competitions',

  // Finances
  FinancesService: 'finances',
  FinancesController: 'finances',
  SponsorshipsService: 'finances',
  WeeklyFinanceScheduler: 'finances',

  // Game World
  GameWorldService: 'game_world',
  GameWorldController: 'game_world',

  // Matches
  MatchesService: 'matches',
  MatchesController: 'matches',
  MatchesGateway: 'matches',
  MatchAutoSchedulerService: 'matches',
  MatchSimulatorService: 'matches',
  MatchLineupService: 'matches',
  MatchResultService: 'matches',

  // Players
  PlayersService: 'players',
  PlayersController: 'players',
  PlayerEditService: 'players',

  // Rankings
  ClubRankingsService: 'rankings',
  ClubRankingsController: 'rankings',

  // Scouting
  ScoutingService: 'scouting',
  ScoutingController: 'scouting',

  // Staff Licenses
  StaffLicenseService: 'staff_licenses',
  StaffLicenseController: 'staff_licenses',

  // Tactics
  TacticsService: 'tactics',
  TacticsController: 'tactics',

  // Training
  TrainingService: 'training',
  TrainingController: 'training',

  // Transfers
  TransfersService: 'transfers',
  TransfersController: 'transfers',
  AiTransferOffersService: 'transfers',
  FreeAgentTransfersService: 'transfers',

  // Prisma
  PrismaService: 'prisma',

  // NestJS / System
  Bootstrap: 'system',
  NestFactory: 'system',
  NestApplication: 'system',
  InstanceLoader: 'system',
  RoutesResolver: 'system',
  RouterExplorer: 'system',
  ExceptionsHandler: 'system',
  System: 'system',
  Process: 'system',
};

const ROUTE_SEGMENT_TO_MODULE: Record<string, string> = {
  academy: 'academy',
  auth: 'auth',
  clubs: 'clubs',
  competitions: 'competitions',
  finances: 'finances',
  'game-worlds': 'game_world',
  'game-world': 'game_world',
  matches: 'matches',
  players: 'players',
  rankings: 'rankings',
  scouting: 'scouting',
  'staff-license-courses': 'staff_licenses',
  'staff-licenses': 'staff_licenses',
  tactics: 'tactics',
  training: 'training',
  transfers: 'transfers',
  transfer: 'transfers',
};

// Only dedicated modules mounted under /clubs/:clubId/...
const CLUB_NESTED_MODULES: Record<string, string> = {
  academy: 'academy',
  'staff-license-courses': 'staff_licenses',
  'staff-licenses': 'staff_licenses',
};

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function pad3(value: number): string {
  return String(value).padStart(3, '0');
}

function getDateParts(
  date: Date,
  timeZone?: string,
): {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
  second: string;
  ms: string;
} {
  const ms = pad3(date.getMilliseconds());
  if (timeZone) {
    try {
      const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
      const parts = formatter.formatToParts(date);
      const get = (type: string) =>
        parts.find((p) => p.type === type)?.value || '00';
      const rawHour = get('hour');
      return {
        year: get('year'),
        month: get('month'),
        day: get('day'),
        hour: rawHour === '24' ? '00' : rawHour,
        minute: get('minute'),
        second: get('second'),
        ms,
      };
    } catch {
      // Fallback to local OS time if invalid IANA timezone is supplied
    }
  }

  return {
    year: String(date.getFullYear()),
    month: pad2(date.getMonth() + 1),
    day: pad2(date.getDate()),
    hour: pad2(date.getHours()),
    minute: pad2(date.getMinutes()),
    second: pad2(date.getSeconds()),
    ms,
  };
}

/**
 * Format date as YYYY_DD_MM, e.g. 2026_30_12.
 */
export function formatLogDate(
  date: Date = new Date(),
  timeZone?: string,
): string {
  const parts = getDateParts(date, timeZone);
  return `${parts.year}_${parts.day}_${parts.month}`;
}

export function formatLogTimestamp(
  date: Date = new Date(),
  timeZone?: string,
): string {
  const parts = getDateParts(date, timeZone);
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}.${parts.ms}`;
}

export function stripAnsi(value: string): string {
  return value.replace(ANSI_ESCAPE_REGEX, '');
}

export function sanitizeSingleLine(value: string): string {
  return stripAnsi(value).replace(/[\r\n]+/g, ' ').trim();
}

export function sanitizeUrlForLog(rawUrl: string): string {
  const cleaned = sanitizeSingleLine(rawUrl || '');
  if (!cleaned) {
    return '';
  }

  const queryIndex = cleaned.indexOf('?');
  if (queryIndex === -1) {
    return cleaned;
  }

  const pathname = cleaned.slice(0, queryIndex);
  const rawQuery = cleaned.slice(queryIndex + 1);
  if (!rawQuery) {
    return pathname;
  }

  try {
    const params = new URLSearchParams(rawQuery);
    const redacted = new URLSearchParams();
    for (const [key, value] of params.entries()) {
      redacted.append(key, SENSITIVE_KEY_REGEX.test(key) ? '[REDACTED]' : value);
    }
    const serialized = redacted.toString();
    return serialized ? `${pathname}?${serialized}` : pathname;
  } catch {
    return `${pathname}?[REDACTED]`;
  }
}

export function sanitizeModuleName(raw: string): string {
  const stripped = raw
    .trim()
    .replace(
      /(Service|Controller|Scheduler|Gateway|Strategy|Module|Guard|Interceptor|Pipe|Filter)$/,
      '',
    );

  const snake = stripped
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[-\s/]+/g, '_')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');

  return snake || 'system';
}

export function resolveModuleLogName(context?: string): string {
  const trimmed = (context || '').trim();
  if (!trimmed) {
    return 'system';
  }

  if (CONTEXT_TO_MODULE[trimmed]) {
    return CONTEXT_TO_MODULE[trimmed];
  }

  const lower = trimmed.toLowerCase();
  if (ROUTE_SEGMENT_TO_MODULE[lower]) {
    return ROUTE_SEGMENT_TO_MODULE[lower];
  }

  return sanitizeModuleName(trimmed);
}

export function resolveModuleFromRequest(
  controllerName?: string,
  url?: string,
): string {
  if (controllerName && CONTEXT_TO_MODULE[controllerName]) {
    return CONTEXT_TO_MODULE[controllerName];
  }

  if (url) {
    const cleanPath = url.split('?')[0].replace(/^\/+/, '');
    const withoutPrefix = cleanPath.replace(/^api\/v\d+\//i, '');
    const segments = withoutPrefix.split('/').filter(Boolean);

    // Only dedicated modules mounted under /clubs/:clubId/...
    if (segments[0] === 'clubs' && segments.length >= 3) {
      const nested = segments[2].toLowerCase();
      if (CLUB_NESTED_MODULES[nested]) {
        return CLUB_NESTED_MODULES[nested];
      }
    }

    if (segments.length > 0) {
      const first = segments[0].toLowerCase();
      if (ROUTE_SEGMENT_TO_MODULE[first]) {
        return ROUTE_SEGMENT_TO_MODULE[first];
      }
    }
  }

  if (controllerName) {
    return sanitizeModuleName(controllerName);
  }

  return 'system';
}

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(
      value,
      (key, val) => {
        if (key && SENSITIVE_KEY_REGEX.test(key)) {
          return '[REDACTED]';
        }
        if (typeof val === 'bigint') {
          return val.toString();
        }
        if (val instanceof Error) {
          const extra: Record<string, unknown> = {
            name: val.name,
            message: val.message,
            stack: val.stack,
          };
          for (const prop of Object.keys(val)) {
            extra[prop] = SENSITIVE_KEY_REGEX.test(prop)
              ? '[REDACTED]'
              : (val as any)[prop];
          }
          if ((val as any).cause !== undefined) {
            extra.cause = (val as any).cause;
          }
          return extra;
        }
        if (typeof val === 'object' && val !== null) {
          if (seen.has(val)) {
            return '[Circular]';
          }
          seen.add(val);
        }
        return val;
      },
      2,
    );
  } catch {
    return '[Unserializable Object]';
  }
}

function formatErrorValue(value: unknown): string {
  if (value instanceof Error) {
    const lines: string[] = [];
    const header = value.stack || `${value.name}: ${value.message}`;
    lines.push(header);

    const extra: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      extra[key] = SENSITIVE_KEY_REGEX.test(key)
        ? '[REDACTED]'
        : (value as any)[key];
    }
    if ((value as any).cause !== undefined) {
      extra.cause = (value as any).cause;
    }
    if (Object.keys(extra).length > 0) {
      lines.push(`Details: ${safeJsonStringify(extra)}`);
    }
    return lines.join('\n');
  }

  if (typeof value === 'string') {
    return value;
  }

  if (value === null || value === undefined) {
    return String(value);
  }

  if (typeof value === 'object') {
    return safeJsonStringify(value);
  }

  return String(value);
}

function isStackFormat(stack: unknown): stack is string {
  if (typeof stack !== 'string') {
    return false;
  }
  return /^(.)+\n\s+at .+:\d+:\d+/.test(stack);
}

function extractContextAndMessages(
  args: unknown[],
  defaultContext?: string,
): { messages: unknown[]; context?: string } {
  if (args.length <= 1) {
    return { messages: args, context: defaultContext };
  }
  const lastElement = args[args.length - 1];
  if (typeof lastElement !== 'string') {
    return { messages: args, context: defaultContext };
  }
  return {
    context: lastElement,
    messages: args.slice(0, args.length - 1),
  };
}

function extractContextStackAndMessages(
  args: unknown[],
  defaultContext?: string,
): { messages: unknown[]; context?: string; stack?: string } {
  if (args.length === 2) {
    if (isStackFormat(args[1])) {
      return { messages: [args[0]], stack: args[1], context: defaultContext };
    }
    if (typeof args[1] === 'string') {
      return { messages: [args[0]], context: args[1] };
    }
    return { messages: [args[0], args[1]], context: defaultContext };
  }
  const { messages, context } = extractContextAndMessages(args, defaultContext);
  if (messages.length <= 1) {
    return { messages, context };
  }
  const lastElement = messages[messages.length - 1];
  if (typeof lastElement !== 'string' && lastElement !== undefined) {
    return { messages, context };
  }
  return {
    stack: typeof lastElement === 'string' ? lastElement : undefined,
    messages: messages.slice(0, messages.length - 1),
    context,
  };
}

export class ModuleFileLogger extends ConsoleLogger {
  private readonly logsDir: string;
  private readonly now: () => Date;
  private readonly timeZone?: string;
  private readonly maxEntryLength: number;
  private logsDirReady = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: ModuleFileLoggerOptions = {}) {
    const { logsDir, now, timeZone, maxEntryLength, ...consoleOptions } =
      options;
    super('', consoleOptions);
    const configuredDir = (logsDir || process.env.LOG_DIR || '').trim();
    this.logsDir = configuredDir
      ? path.resolve(configuredDir)
      : path.resolve(process.cwd(), 'logs');
    this.now = now || (() => new Date());
    const configuredTz = (timeZone || process.env.LOG_TIMEZONE || '').trim();
    this.timeZone = configuredTz || undefined;
    this.maxEntryLength =
      maxEntryLength && maxEntryLength > 256
        ? maxEntryLength
        : DEFAULT_MAX_ENTRY_LENGTH;
    this.ensureLogsDirSync();
  }

  getLogsDir(): string {
    return this.logsDir;
  }

  getLogFilePath(moduleName: string, date: Date = this.now()): string {
    const safeModule = sanitizeModuleName(moduleName);
    return path.join(
      this.logsDir,
      `${safeModule}_${formatLogDate(date, this.timeZone)}.log`,
    );
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  override error(message: any, ...optionalParams: any[]): void {
    try {
      super.error(message, ...optionalParams);
    } catch {
      process.stderr.write(
        `[ModuleFileLogger] ${formatErrorValue(message)}\n`,
      );
    }

    if (!this.isLevelEnabled('error')) {
      return;
    }

    const { messages, context, stack } = extractContextStackAndMessages(
      [message, ...optionalParams],
      this.context,
    );

    this.writeErrorEntry({
      level: 'ERROR',
      context,
      messages,
      stack,
      sync: false,
    });
  }

  override fatal(message: any, ...optionalParams: any[]): void {
    try {
      super.fatal(message, ...optionalParams);
    } catch {
      process.stderr.write(
        `[ModuleFileLogger] ${formatErrorValue(message)}\n`,
      );
    }

    if (!this.isLevelEnabled('fatal')) {
      return;
    }

    const { messages, context } = extractContextAndMessages(
      [message, ...optionalParams],
      this.context,
    );

    this.writeErrorEntry({
      level: 'FATAL',
      context,
      messages,
      sync: true,
    });
  }

  logErrorToTerminalAndFile(params: FileErrorEntryParams): void {
    const levelKey = params.level === 'FATAL' ? 'fatal' : 'error';
    if (!this.isLevelEnabled(levelKey)) {
      return;
    }

    const context = sanitizeSingleLine(
      params.context || params.moduleName || 'System',
    );
    const primaryMessage =
      params.messages.length > 0 ? params.messages[0] : 'Unhandled error';
    const remainingMessages = params.messages.slice(1);

    // Print to terminal via ConsoleLogger directly (without triggering double file write)
    try {
      if (params.level === 'FATAL') {
        super.fatal(primaryMessage, ...remainingMessages, context);
        if (params.stack) {
          this.printStackTrace(params.stack);
        }
      } else if (params.stack) {
        super.error(primaryMessage, ...remainingMessages, params.stack, context);
      } else {
        super.error(primaryMessage, ...remainingMessages, context);
      }
    } catch {
      process.stderr.write(
        `[${params.level}] [${context}] ${formatErrorValue(primaryMessage)}\n`,
      );
      if (params.stack) {
        process.stderr.write(`${params.stack}\n`);
      }
    }

    this.writeErrorEntry({
      ...params,
      sync: params.sync ?? params.level === 'FATAL',
    });
  }

  writeErrorEntry(params: FileErrorEntryParams): void {
    const timestampDate = this.now();
    const moduleName = params.moduleName
      ? sanitizeModuleName(params.moduleName)
      : resolveModuleLogName(params.context);
    const filePath = this.getLogFilePath(moduleName, timestampDate);
    const payload = this.buildLogPayload(params, moduleName, timestampDate);

    if (params.sync) {
      this.appendSyncSafe(filePath, payload);
      return;
    }

    this.writeQueue = this.writeQueue
      .then(() => this.appendAsyncSafe(filePath, payload))
      .catch(() => {
        // Already handled inside appendAsyncSafe
      });
  }

  private buildLogPayload(
    params: FileErrorEntryParams,
    moduleName: string,
    timestampDate: Date,
  ): string {
    const headerContext = sanitizeSingleLine(params.context || moduleName);
    const lines: string[] = [
      `[${formatLogTimestamp(timestampDate, this.timeZone)}] [${params.level}] [${headerContext}]`,
    ];

    if (params.metadata && Object.keys(params.metadata).length > 0) {
      lines.push(`Metadata: ${safeJsonStringify(params.metadata)}`);
    }

    for (const msg of params.messages) {
      if (msg !== undefined) {
        lines.push(formatErrorValue(msg));
      }
    }

    if (params.stack && !lines.some((line) => line.includes(params.stack!))) {
      lines.push(params.stack);
    }

    let body = stripAnsi(lines.join('\n'));
    if (body.length > this.maxEntryLength) {
      body = `${body.slice(0, this.maxEntryLength)}\n...[truncated]`;
    }

    return `${body}\n${'-'.repeat(80)}\n`;
  }

  private appendSyncSafe(filePath: string, payload: string): void {
    try {
      this.ensureLogsDirSync();
      fs.appendFileSync(filePath, payload, 'utf8');
    } catch (writeErr: any) {
      if (writeErr?.code === 'ENOENT') {
        try {
          this.logsDirReady = false;
          this.ensureLogsDirSync();
          fs.appendFileSync(filePath, payload, 'utf8');
          return;
        } catch (retryErr) {
          this.reportWriteFailure(retryErr);
          return;
        }
      }
      this.reportWriteFailure(writeErr);
    }
  }

  private async appendAsyncSafe(
    filePath: string,
    payload: string,
  ): Promise<void> {
    try {
      if (!this.logsDirReady) {
        await fs.promises.mkdir(this.logsDir, { recursive: true });
        this.logsDirReady = true;
      }
      await fs.promises.appendFile(filePath, payload, 'utf8');
    } catch (writeErr: any) {
      if (writeErr?.code === 'ENOENT') {
        try {
          this.logsDirReady = false;
          await fs.promises.mkdir(this.logsDir, { recursive: true });
          this.logsDirReady = true;
          await fs.promises.appendFile(filePath, payload, 'utf8');
          return;
        } catch (retryErr) {
          this.reportWriteFailure(retryErr);
          return;
        }
      }
      this.reportWriteFailure(writeErr);
    }
  }

  private ensureLogsDirSync(): void {
    if (this.logsDirReady) {
      return;
    }
    try {
      fs.mkdirSync(this.logsDir, { recursive: true });
      this.logsDirReady = true;
    } catch (mkdirErr) {
      this.reportWriteFailure(mkdirErr);
    }
  }

  private reportWriteFailure(err: unknown): void {
    process.stderr.write(
      `[ModuleFileLogger] Failed to write error log file: ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    );
  }
}
