/**
 * The coverage bundle: what the app checks locally, so a caller's location stays on the phone until
 * an SOS. sos-relay-PRD.md §18.5.
 *
 * It holds the active departments only. A paused department still owns its area for routing
 * (route.ts), so a caller there is answered 503, but the app is not told the area is covered.
 *
 * Each instance caches the built bundle. Every request reads the coverage key (the synced geometries
 * and which of them are active) and rebuilds only when it differs, so a lifecycle change made
 * through any instance, or a newer instance's boot sync, shows on the next request.
 */
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { AppContext } from '../context.js';

/** How much detail the bundle drops. The app is generous by about 1 km (§18.5), far more than this. */
export const COVERAGE_SIMPLIFY_TOLERANCE_M = 150;

/**
 * The tolerance in degrees, the unit of the stored geometry. A degree is about 111 km north to south
 * everywhere, and at Nigeria's latitudes (4° to 14° N) at most 3% less east to west, so simplifying
 * in WGS 84 is close enough and needs no reprojection.
 */
const SIMPLIFY_TOLERANCE_DEG = COVERAGE_SIMPLIFY_TOLERANCE_M / 111_320;

/** Decimal places of the bundle's coordinates: about 0.1 m. */
const COORDINATE_DECIMALS = 6;

export interface CoverageDepartment {
  id: string;
  displayName: string;
  emergencyPhone: string;
  geometry: { type: 'MultiPolygon'; coordinates: number[][][][] };
}

export interface CoverageBundle {
  /** SHA-256 of everything below but generatedAt. */
  version: string;
  /** When this instance built the bundle. */
  generatedAt: string;
  fallbackPhone: string;
  departments: CoverageDepartment[];
}

interface CoverageRow {
  department_id: string;
  source_hash: string;
  active: boolean;
}

/** What the bundle's content depends on in the database. Health checks and poll claims are not in it. */
function coverageKey(rows: readonly CoverageRow[]): string {
  return JSON.stringify(rows.map((r) => [r.department_id, r.source_hash, r.active]));
}

async function readKey({ db }: AppContext): Promise<string> {
  const { rows } = await sql<CoverageRow>`
    SELECT g.department_id, g.source_hash, s.lifecycle = 'active' AS active
    FROM department_geometries g
    JOIN department_state s USING (department_id)
    ORDER BY g.department_id COLLATE "C"`.execute(db);
  return coverageKey(rows);
}

async function build(ctx: AppContext): Promise<{ key: string; bundle: CoverageBundle }> {
  // One statement, so the key and the shapes come from the same snapshot.
  //
  // ST_CoverageSimplify treats its whole window as one coverage: an edge two areas share is
  // simplified once, for both. Every defined area is in the window, active or not, so pausing a
  // department never moves its neighbour's border. Rounding happens afterwards and is per vertex,
  // so shared vertices stay equal.
  const { rows } = await sql<CoverageRow & { geometry: string | null }>`
    WITH coverage AS (
      SELECT department_id, source_hash,
             ST_CoverageSimplify(geom, ${SIMPLIFY_TOLERANCE_DEG}::double precision)
               OVER (ORDER BY department_id COLLATE "C") AS geom
      FROM department_geometries
    )
    SELECT c.department_id, c.source_hash, s.lifecycle = 'active' AS active,
           CASE WHEN s.lifecycle = 'active' THEN
             ST_AsGeoJSON(ST_ForcePolygonCCW(ST_Multi(c.geom)), ${COORDINATE_DECIMALS}::integer)
           END AS geometry
    FROM coverage c
    JOIN department_state s USING (department_id)
    ORDER BY c.department_id COLLATE "C"`.execute(ctx.db);

  const departments: CoverageDepartment[] = [];
  for (const row of rows) {
    // Names and phones come from this instance's definitions; an area it has no definition for
    // (another build's, during a deploy) is left out.
    const definition = ctx.departments.get(row.department_id)?.definition;
    if (!definition || row.geometry === null) continue;
    departments.push({
      id: definition.id,
      displayName: definition.displayName,
      emergencyPhone: definition.emergencyPhone,
      geometry: JSON.parse(row.geometry) as CoverageDepartment['geometry'],
    });
  }
  const content = { fallbackPhone: ctx.config.fallbackEmergencyPhone, departments };
  const version = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return {
    key: coverageKey(rows),
    bundle: { version, generatedAt: ctx.clock.now().toISOString(), ...content },
  };
}

/** Returns a reader of the current bundle, with its own cache. Make one per app instance. */
export function createCoverageSource(ctx: AppContext): () => Promise<CoverageBundle> {
  let built: Awaited<ReturnType<typeof build>> | undefined;
  // Requests that find the same change share one build.
  let pending: { key: string; result: Promise<CoverageBundle> } | undefined;

  return async () => {
    const key = await readKey(ctx);
    if (built?.key === key) return built.bundle;
    if (pending?.key !== key) {
      const result: Promise<CoverageBundle> = build(ctx)
        .then((next) => {
          built = next;
          return next.bundle;
        })
        .finally(() => {
          if (pending?.result === result) pending = undefined;
        });
      pending = { key, result };
    }
    return pending.result;
  };
}
