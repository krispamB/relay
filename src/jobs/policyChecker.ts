/**
 * Startup and hourly checks, and the same checks at activation, each for one department against its
 * own Core. sos-relay-PRD.md §6.4, §11.2, §13.2, §13.3, §18.6; integration.md §6, §7.
 *
 * A check reads the call types, the priorities and the new-call field policy, compares the key's
 * expiry date with today, and records the outcome with recordCheck: `ok`, or `unhealthy` with a
 * detail, which makes that department unavailable. When Core cannot be reached nothing is recorded,
 * so the department stays available only while its last good check is under 24 hours old, and the
 * check is retried with backoff. An unhealthy active department raises a critical alert, and a
 * 401 / 403 pauses it. A paused department is not checked.
 *
 * An inactive department is checked too, so the operator can see its state, but raises no critical
 * alert and is never paused: a refused key is recorded and tried again an hour later.
 *
 * One job per department, so a slow Core delays only its own department. A job never throws and
 * never stops the process, at boot or later: a crash loop with a bad key could trip Core's lockout
 * (integration.md §2.4). Only the department sync can refuse to boot (departments/sync.ts).
 */

import { ALERT_CODES } from '../alerts.js';
import { DAY, HOUR, MINUTE, SECOND } from '../clock.js';
import type { AppContext } from '../context.js';
import type { CoreResult } from '../core/types.js';
import type { Department } from '../departments/registry.js';
import { type CheckResult, getDepartmentState, isPaused, recordCheck } from '../departments/state.js';
import { safeError } from '../errors.js';
import { pauseForAuth, safely } from './coreRead.js';
import type { Job } from './runner.js';

/** How often the job wakes to see whether a check is due. */
export const POLICY_TICK_MS = 30 * SECOND;
export const CHECK_INTERVAL_MS = HOUR;
/** Retry after Core could not be reached: 1, 2, 4, 8, then every 15 minutes. */
export const RETRY_BASE_MS = MINUTE;
export const RETRY_MAX_MS = 15 * MINUTE;

/** Field-policy keys the relay can never satisfy (integration.md §7). */
export const UNMEETABLE_KEYS = ['what3words', 'incidentId', 'destinationPoi'] as const;

export type PolicyCheckOutcome = 'ok' | 'unhealthy' | 'auth' | 'unreachable' | 'paused';

export function retryDelayMs(consecutiveFailures: number): number {
  const n = Math.max(1, consecutiveFailures);
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(n - 1, 10));
}

function hasKey(keys: readonly string[], key: string): boolean {
  return keys.some((k) => k.toLowerCase() === key.toLowerCase());
}

/** The names under which a failed check is reported, to operators and in alerts. */
export type CheckName =
  | 'core_reachable'
  | 'key_accepted'
  | 'call_type'
  | 'priority'
  | 'field_policy'
  | 'key_expiry';

export interface CheckFailure {
  check: CheckName;
  detail: string;
}

export type Evaluation = CheckResult & {
  required: NonNullable<CheckResult['required']>;
  failures: CheckFailure[];
};

type CheckConfig = Pick<Department['definition'], 'callTypeName' | 'priorityId' | 'apiKeyExpiresOn'>;

/** PRD §13.2 check 4. Known from the definition, so it needs no answer from Core. */
function expiryFailures(apiKeyExpiresOn: string, now: Date): CheckFailure[] {
  if (keyExpiryStage(apiKeyExpiresOn, now) !== 'expired') return [];
  return [{ check: 'key_expiry', detail: `the API key expired on ${apiKeyExpiresOn}` }];
}

/** The checks, given what Core answered. Pure; exported for tests. */
export function evaluateCheck(
  input: {
    callTypeNames: string[];
    priorities: { id: number; isDeleted: boolean }[];
    requiredKeys: string[];
  },
  config: CheckConfig,
  now: Date,
): Evaluation {
  const failures: CheckFailure[] = [];
  // integration.md §6.1: exact, case-sensitive match.
  if (!input.callTypeNames.includes(config.callTypeName)) {
    failures.push({ check: 'call_type', detail: `call type "${config.callTypeName}" not found in Core` });
  }
  const priority = input.priorities.find((p) => p.id === config.priorityId);
  if (!priority) {
    failures.push({ check: 'priority', detail: `priority ${config.priorityId} not found in Core` });
  } else if (priority.isDeleted) {
    failures.push({ check: 'priority', detail: `priority ${config.priorityId} is deleted in Core` });
  }

  const unmeetable = UNMEETABLE_KEYS.filter((k) => hasKey(input.requiredKeys, k));
  if (unmeetable.length > 0) {
    failures.push({
      check: 'field_policy',
      detail: `field policy requires ${unmeetable.join(', ')}, which the relay cannot send`,
    });
  }
  failures.push(...expiryFailures(config.apiKeyExpiresOn, now));
  return {
    status: failures.length === 0 ? 'ok' : 'unhealthy',
    ...(failures.length > 0 ? { detail: detailOf(failures) } : {}),
    required: {
      location: hasKey(input.requiredKeys, 'geolocation'),
      address: hasKey(input.requiredKeys, 'address'),
      name: hasKey(input.requiredKeys, 'contactName'),
    },
    failures,
  };
}

function detailOf(failures: CheckFailure[]): string {
  return failures.map((f) => f.detail).join('; ');
}

type Probe =
  | { kind: 'completed'; result: Evaluation }
  /** Core refused the key. `reason` is the pause reason. */
  | { kind: 'auth'; reason: string; failures: CheckFailure[] }
  | { kind: 'unreachable'; failures: CheckFailure[] };

/**
 * Asks the department's Core what the checks need. Changes nothing.
 * Reads stop at the first refusal or failure, so a bad key costs one request, not three.
 */
async function probeDepartment(ctx: AppContext, department: Department): Promise<Probe> {
  const { core, definition } = department;
  const reads = [
    ['GetAllCallTypes', () => core.getCallTypes()],
    ['GetAllCallPriorites', () => core.getCallPriorities()],
    ['GetNewCallFieldPolicy', () => core.getFieldPolicy()],
  ] as const;
  const data: unknown[] = [];
  for (const [endpoint, read] of reads) {
    const res: CoreResult<unknown> = await safely<unknown>(ctx, read);
    if (res.kind === 'ok') {
      data.push(res.data);
      continue;
    }
    const expired = expiryFailures(definition.apiKeyExpiresOn, ctx.clock.now());
    if (res.kind === 'auth') {
      const reason = `Core returned ${res.httpStatus} on ${endpoint}`;
      return { kind: 'auth', reason, failures: [{ check: 'key_accepted', detail: reason }, ...expired] };
    }
    const httpStatus = res.kind === 'rejected' ? res.httpStatus : undefined;
    const why = res.kind === 'retryable' ? res.reason : undefined;
    ctx.log.warn(
      { department: department.id, endpoint, result: res.kind, reason: why, httpStatus },
      'startup check could not complete',
    );
    const answer = httpStatus ? `HTTP ${httpStatus}` : (why ?? res.kind);
    const detail = `Core did not answer ${endpoint} (${answer})`;
    return { kind: 'unreachable', failures: [{ check: 'core_reachable', detail }, ...expired] };
  }
  const [types, priorities, policy] = data as [
    { names: string[] },
    { priorities: { id: number; isDeleted: boolean }[] },
    { requiredKeys: string[] },
  ];
  const result = evaluateCheck(
    { callTypeNames: types.names, priorities: priorities.priorities, requiredKeys: policy.requiredKeys },
    definition,
    ctx.clock.now(),
  );
  return { kind: 'completed', result };
}

async function record(ctx: AppContext, department: Department, result: CheckResult): Promise<void> {
  await recordCheck(ctx.db, department.id, ctx.clock.now(), result);
}

async function raiseCheckAlerts(
  ctx: AppContext,
  department: Department,
  failures: CheckFailure[],
): Promise<void> {
  const codes = [
    [ALERT_CODES.referenceMismatch, ['call_type', 'priority']],
    [ALERT_CODES.policyUnmeetable, ['field_policy']],
    [ALERT_CODES.keyExpired, ['key_expiry']],
  ] as const;
  for (const [code, checks] of codes) {
    const matching = failures.filter((f) => (checks as readonly CheckName[]).includes(f.check));
    if (matching.length === 0) continue;
    await ctx.alerts.raise({
      severity: 'critical',
      code,
      department: department.id,
      message: `SOS unavailable for department ${department.id}: ${detailOf(matching)}`,
    });
  }
}

/** One check of one department against its Core, unless it is paused. Exported for tests. */
export async function runPolicyCheck(ctx: AppContext, department: Department): Promise<PolicyCheckOutcome> {
  if (isPaused(await getDepartmentState(ctx.db, department.id))) return 'paused';

  const probe = await probeDepartment(ctx, department);
  if (probe.kind === 'unreachable') return 'unreachable';

  // Read again: an operator may have activated or paused the department while we asked Core.
  const inactive = (await getDepartmentState(ctx.db, department.id)).lifecycle === 'inactive';
  if (probe.kind === 'auth') {
    if (!inactive) {
      await pauseForAuth(ctx, department.id, probe.reason);
      return 'auth';
    }
    // Nothing to pause. Recorded as a completed check, so the next request is an hour away.
    await record(ctx, department, { status: 'unhealthy', detail: detailOf(probe.failures) });
    ctx.log.warn(
      { department: department.id, detail: detailOf(probe.failures) },
      'startup check failed for an inactive department',
    );
    return 'unhealthy';
  }

  // A pause set by another job while we read stays: a recorded check does not undo it.
  const { failures, ...result } = probe.result;
  await record(ctx, department, result);

  if (result.status === 'ok') {
    ctx.log.info({ department: department.id, required: result.required }, 'startup check passed');
    return 'ok';
  }
  const fields = { department: department.id, detail: result.detail };
  if (inactive) {
    ctx.log.warn(fields, 'startup check failed for an inactive department');
  } else {
    ctx.log.error(fields, 'startup check failed; the department is unavailable');
    await raiseCheckAlerts(ctx, department, failures);
  }
  return 'unhealthy';
}

/**
 * The checks an activation must pass (PRD §18.6). Records the outcome unless Core could not be
 * reached, and returns what failed: empty means the department may be activated. Never pauses.
 */
export async function checkForActivation(ctx: AppContext, department: Department): Promise<CheckFailure[]> {
  const probe = await probeDepartment(ctx, department);
  if (probe.kind === 'unreachable') return probe.failures;
  if (probe.kind === 'auth') {
    await record(ctx, department, { status: 'unhealthy', detail: detailOf(probe.failures) });
    return probe.failures;
  }
  const { failures, ...result } = probe.result;
  await record(ctx, department, result);
  return failures;
}

// ---------------------------------------------------------------------------------------------
// Key expiry (PRD §11.2)
// ---------------------------------------------------------------------------------------------

export type KeyExpiryStage = 'expired' | 'within_7_days' | 'within_30_days';

/** The key is taken to stop working at 00:00 UTC on the configured date, as the admin health does. */
export function keyExpiryStage(expiresOn: string, now: Date): KeyExpiryStage | undefined {
  const at = new Date(`${expiresOn}T00:00:00Z`).getTime();
  if (Number.isNaN(at)) return undefined;
  const left = at - now.getTime();
  if (left <= 0) return 'expired';
  if (left <= 7 * DAY) return 'within_7_days';
  if (left <= 30 * DAY) return 'within_30_days';
  return undefined;
}

/**
 * alert_log row that remembers a department's last key-expiry warning per stage (the purge drops it
 * after a day).
 */
export function keyExpiryLogCode(departmentId: string, stage: KeyExpiryStage): string {
  return `${ALERT_CODES.keyExpiring}:${departmentId}:${stage}`;
}

/**
 * Warns about one department's key at most once a day per stage, and at once when a more urgent
 * stage begins, whatever the department's lifecycle. The Alerter only de-duplicates within 15
 * minutes, so the daily memory is a row of its own in alert_log, claimed with one atomic upsert so
 * two instances do not both send. The claim is the only de-duplication (`always`), so one
 * department's warning never suppresses another's.
 */
export async function checkKeyExpiry(
  ctx: AppContext,
  department: Department,
): Promise<KeyExpiryStage | undefined> {
  const now = ctx.clock.now();
  const { apiKeyExpiresOn } = department.definition;
  const stage = keyExpiryStage(apiKeyExpiresOn, now);
  if (!stage) return undefined;

  const claimed = await ctx.db
    .insertInto('alert_log')
    .values({ code: keyExpiryLogCode(department.id, stage), last_sent_at: now })
    .onConflict((oc) =>
      oc
        .column('code')
        .doUpdateSet({ last_sent_at: now })
        .where('alert_log.last_sent_at', '<=', new Date(now.getTime() - DAY)),
    )
    .returning('code')
    .executeTakeFirst();
  if (!claimed) return stage;

  const days = Math.ceil((new Date(`${apiKeyExpiresOn}T00:00:00Z`).getTime() - now.getTime()) / DAY);
  const message =
    stage === 'expired'
      ? `The Resgrid API key of department ${department.id} expired on ${apiKeyExpiresOn}. Core will refuse it; replace it now.`
      : `The Resgrid API key of department ${department.id} expires on ${apiKeyExpiresOn} (in ${days} day${days === 1 ? '' : 's'}). Replace it before then.`;
  await ctx.alerts.raise({
    severity: 'warning',
    code: ALERT_CODES.keyExpiring,
    department: department.id,
    message,
    always: true,
  });
  return stage;
}

// ---------------------------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------------------------

export interface PolicyCheckerJob extends Job {
  /** When the next check is due (ms since epoch). For tests and the admin view. */
  nextCheckAt(): number;
}

/**
 * One department's checks. Wakes every 30 s; checks at start, then an hour after each completed
 * check. After Core could not be reached it retries at 1, 2, 4, 8, then every 15 minutes. While the
 * department is paused it checks nothing and runs a check as soon as it is resumed.
 */
export function createPolicyChecker(ctx: AppContext, department: Department): PolicyCheckerJob {
  let nextAt = 0;
  let failures = 0;
  let nextKeyCheckAt = 0;

  async function run(): Promise<void> {
    const now = ctx.clock.now().getTime();
    try {
      if (now >= nextKeyCheckAt) {
        nextKeyCheckAt = now + HOUR;
        await checkKeyExpiry(ctx, department);
      }
    } catch (err) {
      ctx.log.error({ department: department.id, error: safeError(err) }, 'key expiry check failed');
    }
    if (now < nextAt) return;

    let outcome: PolicyCheckOutcome;
    try {
      outcome = await runPolicyCheck(ctx, department);
    } catch (err) {
      // A database error, most likely: treat like an unreachable Core.
      ctx.log.error(
        { department: department.id, error: safeError(err) },
        'startup check failed unexpectedly',
      );
      outcome = 'unreachable';
    }
    const after = ctx.clock.now().getTime();
    switch (outcome) {
      case 'ok':
      case 'unhealthy':
        failures = 0;
        nextAt = after + CHECK_INTERVAL_MS;
        break;
      case 'paused':
      case 'auth':
        // Paused: nothing to do until an operator resumes; look again on every tick.
        failures = 0;
        nextAt = after;
        break;
      case 'unreachable':
        failures += 1;
        nextAt = after + retryDelayMs(failures);
        break;
    }
  }

  return {
    name: `policy-checker:${department.id}`,
    intervalMs: POLICY_TICK_MS,
    run,
    nextCheckAt: () => nextAt,
  };
}
