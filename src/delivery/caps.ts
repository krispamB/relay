/**
 * Delivery caps. sos-relay-PRD.md §18.6: one Core call at a time per department, and at most
 * CORE_HOST_MAX_IN_FLIGHT calls in flight per Core host, for departments that share one.
 *
 * Both are Postgres advisory locks scoped to the transaction that claims the submission row and
 * holds it for the Core call (deliver.ts). So they hold across relay instances, are released with
 * the row when the attempt commits or rolls back, and cost no extra connection. They are only ever
 * tried, never waited on: a delivery attempt that cannot get them sends nothing.
 */
import { sql } from 'kysely';
import type { Db } from '../db/index.js';

/**
 * The key that groups departments by Core host: the base URL's origin (scheme, host and port).
 * Two departments on one Core differ at most in path, and share its capacity.
 */
export function coreHostKey(coreBaseUrl: string): string {
  try {
    return new URL(coreBaseUrl).origin;
  } catch {
    return coreBaseUrl;
  }
}

async function tryLock(trx: Db, key: string): Promise<boolean> {
  const { rows } = await sql<{
    ok: boolean;
  }>`select pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) as ok`.execute(trx);
  return rows[0]?.ok === true;
}

/**
 * Takes the department's lock and a free slot of its Core host, inside `trx`. Returns false when
 * another attempt holds the department or every slot of the host; the caller then sends nothing.
 * Whatever was taken is released when `trx` ends.
 */
export async function tryTakeDeliverySlot(
  trx: Db,
  departmentId: string,
  hostKey: string,
  hostMaxInFlight: number,
): Promise<boolean> {
  if (!(await tryLock(trx, `core-department:${departmentId}`))) return false;
  for (let slot = 0; slot < hostMaxInFlight; slot++) {
    if (await tryLock(trx, `core-host:${hostKey}:${slot}`)) return true;
  }
  return false;
}
