/**
 * Boot sync: department definitions (repo) → PostGIS. sos-relay-PRD.md §18.3, §18.9.
 *
 * Every instance runs it at boot. It is idempotent (an unchanged definition writes nothing) and runs
 * under a transaction-scoped advisory lock, so instances booting together take turns. The relay
 * refuses to start (DepartmentConfigError) on:
 *   - a missing or malformed API key (or a named alert webhook env var that is unset or not a URL);
 *   - geometry that is invalid and cannot be repaired by ST_MakeValid into a non-empty (multi)polygon.
 * Invalid geometry that can be repaired is stored repaired, with a warning.
 */
import { createHash } from 'node:crypto';
import { type RawBuilder, sql } from 'kysely';
import type { Db } from '../db/index.js';
import type { DepartmentLifecycle } from '../db/types.js';
import type { Logger } from '../logger.js';
import { DepartmentConfigError, type DepartmentDefinition } from './definitions.js';

/** A definition with its secrets read from the environment. */
export interface ResolvedDepartment {
  definition: DepartmentDefinition;
  /** Core API key, from env[definition.apiKeyEnv]. Never logged or stored. */
  apiKey: string;
  /** From env[definition.alertWebhookEnv] when the definition names one. */
  alertWebhookUrl: string | undefined;
}

export interface SyncResult {
  departments: ResolvedDepartment[];
  /** Departments whose geometry row was inserted or rewritten. Empty when nothing changed. */
  written: string[];
  /** Geometry rows removed because their department is no longer defined. */
  removed: string[];
  /** Departments that got a department_state row in this sync. */
  created: string[];
  /** Departments whose geometry was invalid and stored repaired, with PostGIS's reason. */
  repaired: { id: string; reason: string }[];
}

/**
 * The lifecycle of a department seen for the first time. Issue #15 makes this 'inactive', so a new
 * department takes no SOS until an operator activates it.
 */
export const INITIAL_LIFECYCLE: DepartmentLifecycle = 'active';

/** pg advisory lock key for the sync (the migrations use 727001). */
export const DEPARTMENT_SYNC_LOCK = 727002;

/** Reads each definition's secrets from `env`. Throws with every problem listed. */
export function resolveDepartmentSecrets(
  defs: DepartmentDefinition[],
  env: Record<string, string | undefined>,
): ResolvedDepartment[] {
  const problems: string[] = [];
  const get = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  };
  const resolved = defs.map((definition) => {
    const at = `department "${definition.id}"`;
    const apiKey = get(definition.apiKeyEnv) ?? '';
    if (!apiKey) {
      problems.push(`${at}: the API key env var ${definition.apiKeyEnv} is not set`);
    } else if (!apiKey.startsWith('rgk_') || apiKey.length < 40 || apiKey.length > 100) {
      problems.push(`${at}: ${definition.apiKeyEnv} must start with "rgk_" and be 40 to 100 characters`);
    }
    let alertWebhookUrl: string | undefined;
    if (definition.alertWebhookEnv) {
      alertWebhookUrl = get(definition.alertWebhookEnv);
      if (!alertWebhookUrl) {
        problems.push(`${at}: the alert webhook env var ${definition.alertWebhookEnv} is not set`);
      } else if (!/^https?:\/\//.test(alertWebhookUrl)) {
        problems.push(`${at}: ${definition.alertWebhookEnv} must be an http(s) URL`);
      }
    }
    return { definition, apiKey, alertWebhookUrl };
  });
  if (problems.length > 0) throw new DepartmentConfigError(problems);
  return resolved;
}

/**
 * The definition's geometry as stored: SRID 4326, repaired by ST_MakeValid (structure method, which
 * drops collapsed parts), polygons only, as a MultiPolygon.
 */
function storedGeometry(geojson: string): RawBuilder<unknown> {
  return sql`ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(${geojson}), 4326), 'method=structure keepcollapsed=false'), 3))`;
}

interface PreparedGeometry {
  id: string;
  source: string;
  hash: string;
  geojson: string;
}

/** Checks one definition's geometry in PostGIS. Returns a problem, or the repair reason if repaired. */
async function checkGeometry(
  db: Db,
  g: PreparedGeometry,
): Promise<{ problem?: string; repairedReason?: string }> {
  try {
    const r = await sql<{ valid: boolean; reason: string; empty: boolean; fixed_valid: boolean }>`
      SELECT ST_IsValid(g) AS valid, ST_IsValidReason(g) AS reason,
             ST_IsEmpty(m) AS empty, ST_IsValid(m) AS fixed_valid
      FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON(${g.geojson}), 4326) AS g, ${storedGeometry(g.geojson)} AS m) x`.execute(
      db,
    );
    const row = r.rows[0]!;
    if (row.empty || !row.fixed_valid) {
      return { problem: `geometry is invalid and cannot be repaired (${row.reason})` };
    }
    return row.valid ? {} : { repairedReason: row.reason };
  } catch (err) {
    return { problem: `geometry is invalid and cannot be repaired (${(err as Error).message})` };
  }
}

export async function syncDepartments(
  db: Db,
  defs: DepartmentDefinition[],
  env: Record<string, string | undefined>,
  opts: { now?: Date; log?: Logger } = {},
): Promise<SyncResult> {
  const departments = resolveDepartmentSecrets(defs, env);
  const now = opts.now ?? new Date();

  const prepared: PreparedGeometry[] = defs.map((d) => {
    const geojson = JSON.stringify(d.geometry.geojson);
    const hash = createHash('sha256').update(`${d.geometry.tag}\n${geojson}`).digest('hex');
    return { id: d.id, source: d.geometry.tag, hash, geojson };
  });

  // Validated outside the transaction: a PostGIS error on one geometry must not abort the others.
  const problems: string[] = [];
  const repaired: SyncResult['repaired'] = [];
  for (const g of prepared) {
    const res = await checkGeometry(db, g);
    if (res.problem) problems.push(`department "${g.id}": ${res.problem}`);
    else if (res.repairedReason) repaired.push({ id: g.id, reason: res.repairedReason });
  }
  if (problems.length > 0) throw new DepartmentConfigError(problems);

  const outcome = await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(${DEPARTMENT_SYNC_LOCK})`.execute(trx);

    const written: string[] = [];
    for (const g of prepared) {
      const r = await sql<{ department_id: string }>`
        INSERT INTO department_geometries (department_id, source, source_hash, geom, synced_at)
        VALUES (${g.id}, ${g.source}, ${g.hash}, ${storedGeometry(g.geojson)}, ${now})
        ON CONFLICT (department_id) DO UPDATE
          SET source = excluded.source, source_hash = excluded.source_hash, geom = excluded.geom,
              synced_at = excluded.synced_at
          WHERE department_geometries.source_hash IS DISTINCT FROM excluded.source_hash
             OR department_geometries.source IS DISTINCT FROM excluded.source
        RETURNING department_id`.execute(trx);
      if (r.rows.length > 0) written.push(g.id);
    }

    const ids = prepared.map((g) => g.id);
    const removed = (
      await trx
        .deleteFrom('department_geometries')
        .where('department_id', 'not in', ids)
        .returning('department_id')
        .execute()
    ).map((r) => r.department_id);

    const created = (
      await trx
        .insertInto('department_state')
        .values(ids.map((id) => ({ department_id: id, lifecycle: INITIAL_LIFECYCLE })))
        .onConflict((oc) => oc.column('department_id').doNothing())
        .returning('department_id')
        .execute()
    ).map((r) => r.department_id);

    // Checks across the synced set go here, inside the lock and after the writes, so they see
    // exactly what was synced; throwing a DepartmentConfigError rolls the whole sync back.
    // Issue #8: defined departments must not overlap. Issue #14: a custom geometry must lie within
    // its claimed GRID3 state.

    return { written, removed, created };
  });

  for (const r of repaired) {
    opts.log?.warn(
      { department: r.id, reason: r.reason },
      'department geometry was invalid; stored repaired',
    );
  }
  if (outcome.written.length > 0 || outcome.removed.length > 0 || outcome.created.length > 0) {
    opts.log?.info(outcome, 'departments synced');
  }
  return { departments, repaired, ...outcome };
}
