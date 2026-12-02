/** Environment configuration. See sos-relay-PRD.md §13.1. Fails fast with every problem listed. */

export interface Limits {
  sosPerUserPer24h: number;
  sosPerPhonePer24h: number;
  sosPerIpPerHour: number;
  intakeBreakerCount: number;
  intakeBreakerWindowS: number;
  statusPollMinIntervalS: number;
  requestsPerIpPerMinute: number;
  hoaxStrikesToBlock: number;
  strikeTtlDays: number;
  blockTtlDays: number;
  queueDepthWarn: number;
  oldestQueuedWarnS: number;
}

export interface Config {
  nodeEnv: string;
  host: string;
  port: number;
  adminPort: number;
  databaseUrl: string;
  runJobs: boolean;
  logLevel: string;
  clientIpHeader: string | undefined;
  /**
   * Path to the department definitions (sos-relay-PRD.md §18.2; src/departments/definitions.ts).
   * Default `departments.json`, which the image carries. Each department's Core settings live there.
   */
  departmentsFile: string;
  maxMarginM: number;
  fallbackEmergencyPhone: string;
  /** Delivery calls in flight at once per Core host, across the departments sharing it (PRD §18.6). */
  coreHostMaxInFlight: number;
  /** Path to the intakes JSON file. One of intakesFile / intakesJson is set. */
  intakesFile: string | undefined;
  /** The intakes JSON inline, for platforms without a writable file system (Railway). */
  intakesJson: string | undefined;
  phoneHashSecret: string;
  /** Sign-up, sign-in and the session. Always on: the SOS routes need the signed-in user. */
  auth: {
    /** At least 32 bytes. Signs access tokens and derives the other auth keys. */
    tokenSecret: string;
  };
  /** The Nature of every SOS call sent to Core (docs/live-sos-plan.md §3.2, D6). */
  sosNatureText: string;
  /** Voice recordings one SOS may hold (docs/live-sos-plan.md D8). Ships as 1. */
  recordingsPerSos: number;
  adminToken: string;
  alertWebhookUrl: string | undefined;
  demoDispatchAfterS: number;
  demoCloseAfterS: number;
  /** Seconds between GetAllUnitStatuses calls while a watched SOS is dispatched (plan D13). */
  unitPollIntervalS: number;
  limits: Limits;
}

export const DEFAULT_MAX_MARGIN_M = 2000;
export const DEFAULT_CORE_HOST_MAX_IN_FLIGHT = 4;
export const DEFAULT_FALLBACK_EMERGENCY_PHONE = '112';

export const DEFAULT_LIMITS: Limits = {
  sosPerUserPer24h: 3,
  sosPerPhonePer24h: 3,
  sosPerIpPerHour: 10,
  intakeBreakerCount: 30,
  intakeBreakerWindowS: 600,
  statusPollMinIntervalS: 5,
  requestsPerIpPerMinute: 120,
  hoaxStrikesToBlock: 2,
  strikeTtlDays: 30,
  blockTtlDays: 30,
  queueDepthWarn: 10,
  oldestQueuedWarnS: 300,
};

const LIMIT_ENV: Record<keyof Limits, string> = {
  sosPerUserPer24h: 'LIMIT_SOS_PER_USER_PER_24H',
  sosPerPhonePer24h: 'LIMIT_SOS_PER_PHONE_PER_24H',
  sosPerIpPerHour: 'LIMIT_SOS_PER_IP_PER_HOUR',
  intakeBreakerCount: 'LIMIT_INTAKE_BREAKER_COUNT',
  intakeBreakerWindowS: 'LIMIT_INTAKE_BREAKER_WINDOW_S',
  statusPollMinIntervalS: 'LIMIT_STATUS_POLL_MIN_INTERVAL_S',
  requestsPerIpPerMinute: 'LIMIT_REQUESTS_PER_IP_PER_MINUTE',
  hoaxStrikesToBlock: 'HOAX_STRIKES_TO_BLOCK',
  strikeTtlDays: 'STRIKE_TTL_DAYS',
  blockTtlDays: 'BLOCK_TTL_DAYS',
  queueDepthWarn: 'QUEUE_DEPTH_WARN',
  oldestQueuedWarnS: 'OLDEST_QUEUED_WARN_S',
};

/** The recording carries what happened; the dispatcher sees this until it is attached. */
export const DEFAULT_SOS_NATURE_TEXT = 'SOS – caller recording to follow';
/** Upper bound on SOS_NATURE_TEXT, in characters. */
export const MAX_SOS_NATURE_TEXT = 200;

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const problems: string[] = [];
  const get = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  };
  const req = (name: string): string => {
    const v = get(name);
    if (v === undefined) problems.push(`${name} is required`);
    return v ?? '';
  };
  const int = (name: string, def: number, min = 0): number => {
    const v = get(name);
    if (v === undefined) return def;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min) {
      problems.push(`${name} must be an integer >= ${min}`);
      return def;
    }
    return n;
  };
  const bool = (name: string, def: boolean): boolean => {
    const v = get(name);
    if (v === undefined) return def;
    if (v === 'true') return true;
    if (v === 'false') return false;
    problems.push(`${name} must be "true" or "false"`);
    return def;
  };
  const secret = (name: string): string => {
    const v = req(name);
    if (v && Buffer.byteLength(v) < 32) problems.push(`${name} must be at least 32 bytes`);
    return v;
  };

  const nodeEnv = get('NODE_ENV') ?? 'development';

  const limits = { ...DEFAULT_LIMITS };
  for (const key of Object.keys(LIMIT_ENV) as (keyof Limits)[]) {
    limits[key] = int(LIMIT_ENV[key], DEFAULT_LIMITS[key]);
  }

  const alertWebhookUrl = get('ALERT_WEBHOOK_URL');
  if (alertWebhookUrl && !/^https?:\/\//.test(alertWebhookUrl)) {
    problems.push('ALERT_WEBHOOK_URL must be an http(s) URL');
  }

  const sosNatureText = get('SOS_NATURE_TEXT') ?? DEFAULT_SOS_NATURE_TEXT;
  if ([...sosNatureText].length > MAX_SOS_NATURE_TEXT || /\p{Cc}/u.test(sosNatureText)) {
    problems.push(
      `SOS_NATURE_TEXT must be at most ${MAX_SOS_NATURE_TEXT} characters, with no control characters`,
    );
  }

  const config: Config = {
    nodeEnv,
    host: get('HOST') ?? '::',
    port: int('PORT', 3000, 1),
    adminPort: int('ADMIN_PORT', 3001, 1),
    databaseUrl: req('DATABASE_URL'),
    runJobs: bool('RUN_JOBS', true),
    logLevel: get('LOG_LEVEL') ?? 'info',
    clientIpHeader: get('CLIENT_IP_HEADER')?.toLowerCase(),
    departmentsFile: get('DEPARTMENTS_FILE') ?? 'departments.json',
    maxMarginM: int('MAX_MARGIN_M', DEFAULT_MAX_MARGIN_M),
    fallbackEmergencyPhone: get('FALLBACK_EMERGENCY_PHONE') ?? DEFAULT_FALLBACK_EMERGENCY_PHONE,
    coreHostMaxInFlight: int('CORE_HOST_MAX_IN_FLIGHT', DEFAULT_CORE_HOST_MAX_IN_FLIGHT, 1),
    intakesFile: get('INTAKES_FILE'),
    intakesJson: get('INTAKES_JSON'),
    phoneHashSecret: secret('PHONE_HASH_SECRET'),
    adminToken: secret('ADMIN_TOKEN'),
    auth: { tokenSecret: secret('AUTH_TOKEN_SECRET') },
    sosNatureText,
    recordingsPerSos: int('RECORDINGS_PER_SOS', 1, 1),
    alertWebhookUrl,
    demoDispatchAfterS: int('DEMO_DISPATCH_AFTER_S', 30, 1),
    demoCloseAfterS: int('DEMO_CLOSE_AFTER_S', 90, 1),
    unitPollIntervalS: int('UNIT_POLL_INTERVAL_S', 10, 1),
    limits,
  };
  if (!config.intakesFile && !config.intakesJson) problems.push('INTAKES_FILE or INTAKES_JSON is required');
  if (nodeEnv === 'production' && !config.clientIpHeader && !bool('ALLOW_SOCKET_IP_IN_PRODUCTION', false)) {
    problems.push(
      'CLIENT_IP_HEADER is required when NODE_ENV=production: behind a proxy every caller would otherwise share one IP and one rate limit (set ALLOW_SOCKET_IP_IN_PRODUCTION=true if the relay is reached directly)',
    );
  }
  if (config.port === config.adminPort) problems.push('PORT and ADMIN_PORT must differ');
  if (config.demoCloseAfterS <= config.demoDispatchAfterS) {
    problems.push('DEMO_CLOSE_AFTER_S must be greater than DEMO_DISPATCH_AFTER_S');
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
