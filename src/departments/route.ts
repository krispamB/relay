import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { DEFAULT_MAX_MARGIN_M } from '../config.js';
import type { Db } from '../db/index.js';
import type { DepartmentDefinition } from './definitions.js';

interface Fix {
  lat: number;
  lon: number;
  accuracyM?: number | null;
}

export type RoutedFix =
  | { kind: 'inside'; departmentId: string }
  | { kind: 'margin'; departmentId: string; outsideM: number };

export type UncoveredFix = { kind: 'out_of_coverage'; grid3State: string };

export interface RoutingConfig {
  readonly version: string;
  readonly marginsJson: string;
  readonly largestMarginM: number;
}

/** Fingerprints the definitions, global margin and GRID3 reference used at boot. */
export function createRoutingConfig(
  definitions: readonly DepartmentDefinition[],
  maxMarginM = DEFAULT_MAX_MARGIN_M,
  referenceLayerHash?: string,
): RoutingConfig {
  const ordered = [...definitions].sort((a, b) => a.id.localeCompare(b.id));
  const margins = ordered.map((d) => ({
    department_id: d.id,
    margin_m: d.maxMarginM ?? maxMarginM,
  }));
  return {
    version: createHash('sha256')
      .update(JSON.stringify({ definitions: ordered, maxMarginM, referenceLayerHash }))
      .digest('hex'),
    marginsJson: JSON.stringify(margins),
    largestMarginM: Math.max(0, ...margins.map((d) => d.margin_m)),
  };
}

/**
 * Selects the owner in one PostGIS snapshot. Shared edges and distance ties use department ID.
 * A paused department still owns its area (sos-relay-PRD.md §8.4, §18.6): its callers are answered
 * 503 by the availability check, never handed to a neighbour or told they are out of coverage.
 * Only an inactive department covers nothing.
 */
export async function routeFix(db: Db, fix: Fix, config: RoutingConfig): Promise<RoutedFix | UncoveredFix> {
  const accuracyM = Math.max(0, fix.accuracyM ?? 0);
  const searchRadiusM = Math.min(accuracyM, config.largestMarginM);
  const result = await sql<
    | { department_id: string; outside_m: number | null; grid3_state: null }
    | { department_id: null; outside_m: null; grid3_state: string }
  >`
    WITH fix AS (
      SELECT ST_SetSRID(ST_MakePoint(${fix.lon}, ${fix.lat}), 4326) AS point
    ),
    margins AS (
      SELECT * FROM jsonb_to_recordset(${config.marginsJson}::jsonb)
        AS m(department_id text, margin_m double precision)
    ),
    inside AS (
      SELECT g.department_id, NULL::double precision AS outside_m
      FROM department_geometries g
      JOIN department_state s USING (department_id)
      JOIN margins m USING (department_id)
      CROSS JOIN fix
      WHERE s.lifecycle IN ('active', 'paused') AND ST_Covers(g.geom, fix.point)
      ORDER BY g.department_id COLLATE "C"
      LIMIT 1
    ),
    margin AS (
      SELECT g.department_id, ST_Distance(g.geom::geography, fix.point::geography) AS outside_m
      FROM department_geometries g
      JOIN department_state s USING (department_id)
      JOIN margins m USING (department_id)
      CROSS JOIN fix
      WHERE s.lifecycle IN ('active', 'paused') AND NOT EXISTS (SELECT 1 FROM inside)
        AND ${searchRadiusM}::double precision > 0 AND m.margin_m > 0
        AND ST_DWithin(g.geom::geography, fix.point::geography, ${searchRadiusM})
        AND ST_DWithin(g.geom::geography, fix.point::geography, LEAST(${accuracyM}::double precision, m.margin_m))
      ORDER BY outside_m, g.department_id COLLATE "C"
      LIMIT 1
    ),
    routed AS (
      SELECT * FROM inside
      UNION ALL
      SELECT * FROM margin
    )
    SELECT department_id, outside_m, NULL::text AS grid3_state FROM routed
    UNION ALL
    SELECT NULL, NULL, COALESCE((
      SELECT s.code FROM grid3_states s CROSS JOIN fix
      WHERE ST_Covers(s.geom, fix.point)
      ORDER BY s.code COLLATE "C"
      LIMIT 1
    ), 'outside_ng')
    WHERE NOT EXISTS (SELECT 1 FROM routed)`.execute(db);
  const row = result.rows[0]!;
  if (row.department_id === null) return { kind: 'out_of_coverage', grid3State: row.grid3_state };
  if (row.outside_m === null) return { kind: 'inside', departmentId: row.department_id };
  return { kind: 'margin', departmentId: row.department_id, outsideM: row.outside_m };
}
