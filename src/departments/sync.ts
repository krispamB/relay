/**
 * Boot sync: department definitions and the GRID3 reference layer → PostGIS. PRD §18.3, §18.9.
 *
 * Every instance runs it at boot. It is idempotent (an unchanged definition writes nothing) and runs
 * under a transaction-scoped advisory lock, so instances booting together take turns. The relay
 * refuses to start (DepartmentConfigError) on:
 *   - a missing or malformed API key (or a named alert webhook env var that is unset or not a URL);
 *   - geometry that is invalid and cannot be repaired by ST_MakeValid into a non-empty (multi)polygon;
 *   - an unknown GRID3 state, a custom area outside its buffered state, or overlapping departments.
 * Invalid geometry that can be repaired is stored repaired, with a warning.
 */
import { createHash } from 'node:crypto';
import { type RawBuilder, sql } from 'kysely';
import type { Db } from '../db/index.js';
import type { DepartmentLifecycle } from '../db/types.js';
import type { Logger } from '../logger.js';
import { DepartmentConfigError, type DepartmentDefinition } from './definitions.js';
import { type Grid3ReferenceLayer, syncGrid3States } from './grid3.js';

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
  referenceLayerHash: string;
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
 * The lifecycle of a department seen for the first time (PRD §18.6): it takes no SOS until an
 * operator activates it. A department that already has a state row keeps it.
 */
export const INITIAL_LIFECYCLE: DepartmentLifecycle = 'inactive';

/** pg advisory lock key for the sync (the migrations use 727001). */
export const DEPARTMENT_SYNC_LOCK = 727002;

/** Intersections of 10,000 m² or less are treated as boundary slivers. */
export const DEPARTMENT_OVERLAP_TOLERANCE_M2 = 10_000;

export const CUSTOM_GEOMETRY_STATE_BUFFER_M = 50;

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
  geom: RawBuilder<unknown>;
}

/** Checks one definition's geometry in PostGIS. Returns a problem, or the repair reason if repaired. */
async function checkGeometry(
  db: Db,
  geojson: string,
): Promise<{ problem?: string; repairedReason?: string }> {
  try {
    const r = await sql<{ valid: boolean; reason: string; empty: boolean; fixed_valid: boolean }>`
      SELECT ST_IsValid(g) AS valid, ST_IsValidReason(g) AS reason,
             ST_IsEmpty(m) AS empty, ST_IsValid(m) AS fixed_valid
      FROM (SELECT ST_SetSRID(ST_GeomFromGeoJSON(${geojson}), 4326) AS g, ${storedGeometry(geojson)} AS m) x`.execute(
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
  opts: { referenceLayer: Grid3ReferenceLayer; now?: Date; log?: Logger },
): Promise<SyncResult> {
  const departments = resolveDepartmentSecrets(defs, env);
  const now = opts.now ?? new Date();
  const { referenceLayer } = opts;
  const statesByCode = new Map(referenceLayer.states.map((state) => [state.code, state]));
  const prepared: PreparedGeometry[] = [];
  const claims: { department_id: string; code: string }[] = [];

  // Validate custom shapes outside the transaction so one PostGIS error doesn't hide the others.
  const problems: string[] = [];
  const repaired: SyncResult['repaired'] = [];
  for (const { id, geometry } of defs) {
    const code = geometry.kind === 'grid3' ? geometry.state : geometry.withinGrid3State;
    const state = statesByCode.get(code);
    if (!state) {
      problems.push(`department "${id}": unknown GRID3 state "${code}"`);
      continue;
    }

    const source = geometry.kind === 'grid3' ? `grid3:state:${code}` : 'custom';
    const geojson = JSON.stringify(geometry.kind === 'grid3' ? state.geometry : geometry.geojson);
    const hash = createHash('sha256').update(`${source}\n${geojson}`).digest('hex');
    if (geometry.kind === 'grid3') {
      prepared.push({ id, source, hash, geom: sql`(SELECT geom FROM grid3_states WHERE code = ${code})` });
    } else {
      const res = await checkGeometry(db, geojson);
      if (res.problem) problems.push(`department "${id}": ${res.problem}`);
      else if (res.repairedReason) repaired.push({ id, reason: res.repairedReason });
      prepared.push({ id, source, hash, geom: storedGeometry(geojson) });
      claims.push({ department_id: id, code });
    }
  }
  if (problems.length > 0) throw new DepartmentConfigError(problems);

  const outcome = await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(${DEPARTMENT_SYNC_LOCK})`.execute(trx);
    await syncGrid3States(trx, referenceLayer);

    const written: string[] = [];
    for (const g of prepared) {
      const r = await sql<{ department_id: string }>`
        INSERT INTO department_geometries (department_id, source, source_hash, geom, synced_at)
        VALUES (${g.id}, ${g.source}, ${g.hash}, ${g.geom}, ${now})
        ON CONFLICT (department_id) DO UPDATE
          SET source = excluded.source, source_hash = excluded.source_hash, geom = excluded.geom,
              synced_at = excluded.synced_at
          WHERE department_geometries.source_hash IS DISTINCT FROM excluded.source_hash
             OR department_geometries.source IS DISTINCT FROM excluded.source
        RETURNING department_id`.execute(trx);
      if (r.rows.length > 0) written.push(g.id);
    }

    // A geography buffer takes metres. Check covers in WGS 84 against the repaired custom area.
    const outside = await sql<{ department_id: string; code: string }>`
      SELECT d.department_id, s.code
      FROM jsonb_to_recordset(${JSON.stringify(claims)}::jsonb) AS claim(department_id text, code text)
      JOIN department_geometries d ON d.department_id = claim.department_id
      JOIN grid3_states s ON s.code = claim.code
      WHERE NOT CASE WHEN ST_Covers(s.geom, d.geom) THEN true
                     ELSE ST_Covers(ST_Buffer(s.geom::geography, ${CUSTOM_GEOMETRY_STATE_BUFFER_M})::geometry, d.geom)
                END
      ORDER BY d.department_id`.execute(trx);
    if (outside.rows.length > 0) {
      throw new DepartmentConfigError(
        outside.rows.map(
          ({ department_id, code }) =>
            `department "${department_id}": geometry extends beyond GRID3 state "${code}" and its ${CUSTOM_GEOMETRY_STATE_BUFFER_M} m buffer`,
        ),
      );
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

    // Check every defined department, regardless of runtime lifecycle. The spatial predicate uses
    // the GiST index; geography area measures the overlap in square metres. Throwing here rolls
    // geometry and state changes back together.
    const overlaps = await sql<{ first_id: string; second_id: string; area_m2: number }>`
      SELECT a.department_id AS first_id, b.department_id AS second_id,
             ST_Area(ST_Intersection(a.geom, b.geom)::geography) AS area_m2
      FROM department_geometries a
      JOIN department_geometries b
        ON a.department_id < b.department_id
       AND ST_Intersects(a.geom, b.geom)
      WHERE a.department_id = ANY(${ids})
        AND b.department_id = ANY(${ids})
    `.execute(trx);
    const overlapProblems = overlaps.rows
      .filter((overlap) => overlap.area_m2 > DEPARTMENT_OVERLAP_TOLERANCE_M2)
      .map(
        (overlap) =>
          `departments "${overlap.first_id}" and "${overlap.second_id}" overlap (overlap area: ${overlap.area_m2.toFixed(0)} m²; tolerance: ${DEPARTMENT_OVERLAP_TOLERANCE_M2} m²)`,
      );
    if (overlapProblems.length > 0) throw new DepartmentConfigError(overlapProblems);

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
  const referenceLayerHash = createHash('sha256').update(JSON.stringify(referenceLayer)).digest('hex');
  return { departments, referenceLayerHash, repaired, ...outcome };
}
