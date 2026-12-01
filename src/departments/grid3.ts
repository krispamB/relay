import { readFileSync } from 'node:fs';
import { sql } from 'kysely';
import type { Db } from '../db/index.js';
import {
  DepartmentConfigError,
  GRID3_STATE_CODE_PATTERN,
  type PolygonalGeoJson,
  polygonalProblem,
} from './definitions.js';

export interface Grid3ReferenceLayer {
  datasetVersion: string;
  sourceSha256: string;
  states: readonly { code: string; name: string; geometry: PolygonalGeoJson }[];
}

/** Loads the baked reference file. Tests inject a small layer into sync instead. */
export function loadGrid3ReferenceLayer(): Grid3ReferenceLayer {
  const path = 'data/grid3/states.json';
  try {
    const layer = JSON.parse(readFileSync(path, 'utf8')) as Grid3ReferenceLayer;
    if (
      typeof layer?.datasetVersion !== 'string' ||
      !layer.datasetVersion.trim() ||
      typeof layer.sourceSha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(layer.sourceSha256) ||
      !Array.isArray(layer.states) ||
      layer.states.length !== 37
    ) {
      throw new Error('expected datasetVersion, sourceSha256 and 37 states');
    }
    const codes = new Set<string>();
    for (const state of layer.states) {
      if (
        typeof state?.code !== 'string' ||
        !GRID3_STATE_CODE_PATTERN.test(state.code) ||
        codes.has(state.code) ||
        typeof state.name !== 'string' ||
        !state.name.trim()
      ) {
        throw new Error('expected a unique GRID3 code and a name for every state');
      }
      const problem = polygonalProblem(state.geometry);
      if (problem) throw new Error(`state ${state.code}: ${problem}`);
      codes.add(state.code);
    }
    return layer;
  } catch (err) {
    throw new DepartmentConfigError([`cannot load GRID3 reference layer ${path}: ${(err as Error).message}`]);
  }
}

/** Called inside the department sync transaction, under its advisory lock. */
export async function syncGrid3States(trx: Db, layer: Grid3ReferenceLayer): Promise<void> {
  await sql`
    INSERT INTO grid3_states (code, name, dataset_version, geom)
    SELECT code, name, ${layer.datasetVersion}, ST_Multi(ST_CollectionExtract(ST_MakeValid(ST_SetSRID(ST_GeomFromGeoJSON(geometry), 4326)), 3))
    FROM jsonb_to_recordset(${JSON.stringify(layer.states)}::jsonb) AS state(code text, name text, geometry jsonb)
    ON CONFLICT (code) DO UPDATE
      SET name = excluded.name, dataset_version = excluded.dataset_version, geom = excluded.geom
      WHERE grid3_states.name IS DISTINCT FROM excluded.name
         OR grid3_states.dataset_version IS DISTINCT FROM excluded.dataset_version
         OR NOT ST_OrderingEquals(grid3_states.geom, excluded.geom)`.execute(trx);

  await trx
    .deleteFrom('grid3_states')
    .where(
      'code',
      'not in',
      layer.states.map((s) => s.code),
    )
    .execute();
}
