/**
 * A department's runtime state: lifecycle, pause and health. sos-relay-PRD.md §6.4, §8.4, §13.2,
 * §18.6. One department_state row per department; definitions are in the repo (definitions.ts).
 */
import { DAY } from '../clock.js';
import type { Db } from '../db/index.js';
import type { DepartmentStateRow } from '../db/types.js';

export async function getDepartmentState(db: Db, departmentId: string): Promise<DepartmentStateRow> {
  return db
    .selectFrom('department_state')
    .selectAll()
    .where('department_id', '=', departmentId)
    .executeTakeFirstOrThrow(() => new Error(`department_state has no row for department "${departmentId}"`));
}

/** Whether any served department is paused: the value of the sos_delivery_paused gauge. */
export async function anyPaused(ctx: {
  db: Db;
  departments: { all: readonly { id: string }[] };
}): Promise<boolean> {
  const ids = ctx.departments.all.map((d) => d.id);
  if (ids.length === 0) return false;
  const row = await ctx.db
    .selectFrom('department_state')
    .select('department_id')
    .where('department_id', 'in', ids)
    .where('lifecycle', '=', 'paused')
    .executeTakeFirst();
  return row !== undefined;
}

/** Whether any served department can take an SOS right now. */
export async function anyAvailable(
  ctx: { db: Db; departments: { all: readonly { id: string }[] } },
  now: Date,
): Promise<boolean> {
  const ids = ctx.departments.all.map((d) => d.id);
  if (ids.length === 0) return false;
  const rows = await ctx.db
    .selectFrom('department_state')
    .selectAll()
    .where('department_id', 'in', ids)
    .execute();
  return rows.some((row) => unavailableReason(row, now) === undefined);
}

export function isPaused(state: Pick<DepartmentStateRow, 'lifecycle'>): boolean {
  return state.lifecycle === 'paused';
}

export type UnavailableReason = 'inactive' | 'paused' | 'unhealthy' | 'unverified';

/** PRD §6.4. Returns undefined when the department can take an SOS. */
export function unavailableReason(state: DepartmentStateRow, now: Date): UnavailableReason | undefined {
  if (state.lifecycle === 'inactive') return 'inactive';
  if (state.lifecycle === 'paused') return 'paused';
  if (state.check_status === 'unhealthy') return 'unhealthy';
  if (!state.check_ok_at || now.getTime() - state.check_ok_at.getTime() > DAY) return 'unverified';
  return undefined;
}

/**
 * Pauses an active department. Returns true only if this call changed it (so the caller alerts
 * once). An inactive department stays inactive.
 */
export async function pauseDelivery(
  db: Db,
  departmentId: string,
  now: Date,
  reason: string,
): Promise<boolean> {
  const res = await db
    .updateTable('department_state')
    .set({ lifecycle: 'paused', paused_reason: reason, paused_at: now })
    .where('department_id', '=', departmentId)
    .where('lifecycle', '=', 'active')
    .executeTakeFirst();
  return Number(res.numUpdatedRows) > 0;
}

/** Makes an inactive department active. Does nothing to an active or paused one. */
export async function activateDepartment(db: Db, departmentId: string): Promise<void> {
  await db
    .updateTable('department_state')
    .set({ lifecycle: 'active' })
    .where('department_id', '=', departmentId)
    .where('lifecycle', '=', 'inactive')
    .execute();
}

/** Makes a paused department active again. Does nothing to an active or inactive one. */
export async function resumeDelivery(db: Db, departmentId: string): Promise<void> {
  await db
    .updateTable('department_state')
    .set({ lifecycle: 'active', paused_reason: null, paused_at: null })
    .where('department_id', '=', departmentId)
    .where('lifecycle', '=', 'paused')
    .execute();
}

export interface CheckResult {
  status: 'ok' | 'unhealthy';
  detail?: string;
  /** What the field policy requires. Left as it was when the check did not get that far. */
  required?: { location: boolean; address: boolean; name: boolean };
}

/** Records a completed startup / hourly check. A check that could not reach Core is not recorded here. */
export async function recordCheck(
  db: Db,
  departmentId: string,
  now: Date,
  result: CheckResult,
): Promise<void> {
  await db
    .updateTable('department_state')
    .set({
      check_status: result.status,
      check_detail: result.detail ?? null,
      check_at: now,
      ...(result.status === 'ok' ? { check_ok_at: now } : {}),
      ...(result.required
        ? {
            required_location: result.required.location,
            required_address: result.required.address,
            required_name: result.required.name,
          }
        : {}),
    })
    .where('department_id', '=', departmentId)
    .execute();
}
