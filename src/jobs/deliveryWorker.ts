/**
 * Delivery worker. sos-relay-PRD.md §8.1 steps 4 and 5, §8.3, §8.4, §11.2, §11.3, §18.6.
 *
 * Each pass: fail submissions past the 30-minute hard stop, then start a lane for every department
 * with due submissions. A lane delivers its department's due submissions oldest first, one at a
 * time. Lanes run side by side and a pass does not wait for them, so a slow or failing Core holds
 * up only its own department. A department's lane is not started again while it runs.
 *
 * Across relay instances the caps hold through the claiming transaction (delivery/caps.ts): an
 * attempt sends only with its department's lock and a slot of its Core host, and otherwise ends
 * the lane until the next pass. Paused departments' rows wait until resume. Demo submissions have
 * a lane of their own and never reach Core.
 */
import { sql } from 'kysely';
import { ALERT_CODES } from '../alerts.js';
import type { AppContext } from '../context.js';
import {
  attemptDelivery,
  failExpiredInTrx,
  HARD_STOP_MS,
  isPastHardStop,
  reportExpired,
} from '../delivery/deliver.js';
import type { Department } from '../departments/registry.js';
import { safeError } from '../errors.js';
import { METRICS } from '../metrics.js';
import type { Job } from './runner.js';

export const DELIVERY_INTERVAL_MS = 1000;
/** Rows a lane looks at per run. Its next run, a pass later, picks up the rest. */
const BATCH = 50;
/**
 * Lanes running at once in one instance. Each in-flight attempt holds a pooled connection for its
 * Core call, so this keeps room in the pool for the public API. Beyond it, the departments whose
 * due submissions are oldest go first.
 */
export const MAX_LANES = 8;
const DEMO_LANE = '(demo)';

/** The lanes one worker has running. */
export class DeliveryLanes {
  private readonly running = new Map<string, Promise<void>>();

  constructor(private readonly ctx: AppContext) {}

  /** Starts `work` as lane `key` unless that lane is running or the instance is at MAX_LANES. */
  start(key: string, work: () => Promise<void>): void {
    if (this.running.has(key) || this.running.size >= MAX_LANES) return;
    const lane = work()
      .catch((err) => this.ctx.log.error({ error: safeError(err), lane: key }, 'delivery lane failed'))
      .finally(() => this.running.delete(key));
    this.running.set(key, lane);
  }

  /** Resolves once no lane is running. */
  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
  }
}

export function createDeliveryWorker(ctx: AppContext): Job {
  const lanes = new DeliveryLanes(ctx);
  return {
    name: 'delivery',
    intervalMs: DELIVERY_INTERVAL_MS,
    run: () => runPass(ctx, lanes),
    drain: () => lanes.drain(),
  };
}

/** One full worker pass that waits for every lane it started. Exported for tests. */
export async function runDeliveryPass(ctx: AppContext): Promise<void> {
  const lanes = new DeliveryLanes(ctx);
  await runPass(ctx, lanes, { wait: true });
}

/**
 * One pass. The job does not wait for the lanes it starts (`wait`), so the next pass, a second
 * later, can start lanes for other departments while a slow one is still in its Core call.
 */
async function runPass(ctx: AppContext, lanes: DeliveryLanes, opts: { wait?: boolean } = {}): Promise<void> {
  await failExpired(ctx);
  await remindPaused(ctx);
  await startLanes(ctx, lanes);
  if (opts.wait) await lanes.drain();
  await updateGauges(ctx);
}

/** PRD §8.4: the critical alert again for each paused department; the Alerter de-duplicates it. */
async function remindPaused(ctx: AppContext): Promise<void> {
  const ids = ctx.departments.all.map((d) => d.id);
  if (ids.length === 0) return;
  const paused = await ctx.db
    .selectFrom('department_state')
    .select(['department_id', 'paused_reason'])
    .where('department_id', 'in', ids)
    .where('lifecycle', '=', 'paused')
    .orderBy('department_id')
    .execute();
  for (const p of paused) {
    await ctx.alerts.raise({
      severity: 'critical',
      code: ALERT_CODES.deliveryPaused,
      department: p.department_id,
      message: `SOS delivery to department ${p.department_id} is paused${p.paused_reason ? `: ${p.paused_reason}` : ''}. Resume it through the admin API once the key is fixed.`,
    });
  }
}

/** Every queued submission accepted 30 minutes ago or more becomes failed. */
async function failExpired(ctx: AppContext): Promise<void> {
  const cutoff = new Date(ctx.clock.now().getTime() - HARD_STOP_MS);
  const ids = await ctx.db
    .selectFrom('submissions')
    .select('id')
    .where('status', '=', 'queued')
    .where('accepted_at', '<=', cutoff)
    .orderBy('accepted_at')
    .execute();

  for (const { id } of ids) {
    const expired = await ctx.db.transaction().execute(async (trx) => {
      // A row held by an in-flight attempt is left alone: that attempt either delivers it or
      // fails it at the hard stop itself; otherwise the next pass gets it.
      const row = await trx
        .selectFrom('submissions')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      const now = ctx.clock.now();
      if (row?.status !== 'queued' || !isPastHardStop(row.accepted_at, now)) return undefined;
      await failExpiredInTrx(trx, row, now);
      return row;
    });
    if (expired) await reportExpired(ctx, expired);
  }
}

/** Starts a lane for the demo queue and for each department with due rows, oldest due first. */
async function startLanes(ctx: AppContext, lanes: DeliveryLanes): Promise<void> {
  const now = ctx.clock.now();
  const due = await ctx.db
    .selectFrom('submissions as s')
    .leftJoin('department_state as d', 'd.department_id', 's.department_id')
    .select(['s.department_id', (eb) => eb.fn.min('s.accepted_at').as('oldest')])
    .where('s.status', '=', 'queued')
    .where((eb) => eb.or([eb('s.next_attempt_at', 'is', null), eb('s.next_attempt_at', '<=', now)]))
    .where((eb) => eb.or([eb('s.is_demo', '=', true), eb('d.lifecycle', '!=', 'paused')]))
    .groupBy('s.department_id')
    .orderBy('oldest')
    .orderBy('s.department_id')
    .execute();

  for (const { department_id: id } of due) {
    if (id === null) {
      lanes.start(DEMO_LANE, () => runDemoLane(ctx));
      continue;
    }
    // A removed department keeps its submissions; they wait for its definition to come back.
    const department = ctx.departments.get(id);
    if (department) lanes.start(id, () => runDepartmentLane(ctx, department));
  }
}

function dueQuery(ctx: AppContext) {
  return ctx.db
    .selectFrom('submissions')
    .select('id')
    .where('status', '=', 'queued')
    .where((eb) => eb.or([eb('next_attempt_at', 'is', null), eb('next_attempt_at', '<=', ctx.clock.now())]))
    .orderBy('accepted_at')
    .orderBy('id')
    .limit(BATCH);
}

/** One department's due submissions, one Core call at a time. Ends when its Core has no free slot. */
async function runDepartmentLane(ctx: AppContext, department: Department): Promise<void> {
  const due = await dueQuery(ctx)
    .where('department_id', '=', department.id)
    .where('is_demo', '=', false)
    .execute();
  for (const { id } of due) {
    const outcome = await attemptDelivery(ctx, id, { dueOnly: true, capped: true });
    if (outcome === 'busy') return;
  }
}

async function runDemoLane(ctx: AppContext): Promise<void> {
  const due = await dueQuery(ctx).where('is_demo', '=', true).execute();
  for (const { id } of due) await attemptDelivery(ctx, id, { dueOnly: true });
}

async function updateGauges(ctx: AppContext): Promise<void> {
  const now = ctx.clock.now();
  const departmentIds = ctx.departments.all.map((d) => d.id);
  if (departmentIds.length === 0) return;
  const rows = await ctx.db
    .selectFrom('submissions')
    .select([
      'department_id',
      sql<string>`count(*)`.as('depth'),
      sql<Date | null>`min(accepted_at)`.as('oldest'),
    ])
    .where('status', '=', 'queued')
    .where('is_demo', '=', false)
    .where('department_id', 'in', departmentIds)
    .groupBy('department_id')
    .execute();
  const byDepartment = new Map(rows.map((row) => [row.department_id!, row]));
  const pausedRows = await ctx.db
    .selectFrom('department_state')
    .select('department_id')
    .where('department_id', 'in', departmentIds)
    .where('lifecycle', '=', 'paused')
    .execute();
  const paused = new Set(pausedRows.map((row) => row.department_id));
  const { queueDepthWarn, oldestQueuedWarnS } = ctx.config.limits;
  for (const departmentId of departmentIds) {
    const row = byDepartment.get(departmentId);
    const depth = Number(row?.depth ?? 0);
    const oldestAgeS = row?.oldest ? Math.max(0, (now.getTime() - new Date(row.oldest).getTime()) / 1000) : 0;
    ctx.metrics.set(METRICS.queueDepth, depth, { department: departmentId });
    ctx.metrics.set(METRICS.oldestQueuedAge, oldestAgeS, { department: departmentId });
    ctx.metrics.set(METRICS.paused, paused.has(departmentId) ? 1 : 0, { department: departmentId });
    if (depth > queueDepthWarn || oldestAgeS > oldestQueuedWarnS) {
      await ctx.alerts.raise({
        severity: 'warning',
        code: ALERT_CODES.queueBacklog,
        department: departmentId,
        message: `SOS delivery backlog for department ${departmentId}: ${depth} queued, oldest ${Math.round(oldestAgeS)} s`,
      });
    }
  }
}
