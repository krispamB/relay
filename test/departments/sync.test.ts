import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../../src/db/index.js';
import {
  DepartmentConfigError,
  type DepartmentDefinition,
  loadDepartmentsFile,
  parseDepartments,
} from '../../src/departments/definitions.js';
import { loadGrid3ReferenceLayer } from '../../src/departments/grid3.js';
import { INITIAL_LIFECYCLE, syncDepartments as sync } from '../../src/departments/sync.js';
import {
  closeTestDb,
  resetDb,
  squareGeoJson,
  TEST_API_KEY,
  TEST_DEPARTMENT_ID,
  testDb,
  testDefinitionInput,
  testGrid3Layer,
} from '../helpers/context.js';

beforeEach(() => resetDb());
afterAll(() => closeTestDb());

const KEY_A = `rgk_alphaaaa_${'a'.repeat(43)}`;
const KEY_B = `rgk_bravobbb_${'b'.repeat(43)}`;
const env = { ALPHA_KEY: KEY_A, BRAVO_KEY: KEY_B };

function syncDepartments(
  db: Db,
  definitions: DepartmentDefinition[],
  env: Record<string, string | undefined>,
  opts: Partial<Parameters<typeof sync>[3]> = {},
) {
  return sync(db, definitions, env, { referenceLayer: testGrid3Layer, ...opts });
}

function defs(...overrides: Record<string, unknown>[]): DepartmentDefinition[] {
  return parseDepartments(overrides.map((o) => testDefinitionInput(o)));
}
const alpha = (o: Record<string, unknown> = {}) => ({
  id: 'alpha',
  apiKeyEnv: 'ALPHA_KEY',
  geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(5.0, 4.0) },
  ...o,
});
const bravo = (o: Record<string, unknown> = {}) => ({
  id: 'bravo',
  apiKeyEnv: 'BRAVO_KEY',
  geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(6.0, 4.0) },
  ...o,
});

interface GeometryRow {
  department_id: string;
  source: string;
  valid: boolean;
  type: string;
  srid: number;
  area: number;
  xmin: string;
  synced_at: Date;
}

async function geometries(db: Db = testDb()): Promise<GeometryRow[]> {
  const r = await sql<GeometryRow>`
    SELECT department_id, source, ST_IsValid(geom) AS valid, GeometryType(geom) AS type,
           ST_SRID(geom) AS srid, ST_Area(geom) AS area, xmin::text AS xmin, synced_at
    FROM department_geometries ORDER BY department_id`.execute(db);
  return r.rows;
}

async function stateIds(db: Db = testDb()): Promise<string[]> {
  const rows = await db
    .selectFrom('department_state')
    .select('department_id')
    .where('department_id', '!=', TEST_DEPARTMENT_ID)
    .orderBy('department_id')
    .execute();
  return rows.map((r) => r.department_id);
}

async function failure(p: Promise<unknown>): Promise<DepartmentConfigError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DepartmentConfigError);
  return err as DepartmentConfigError;
}

describe('syncDepartments', () => {
  it('uses the referenced state geometry and syncs states with no department', async () => {
    await syncDepartments(testDb(), defs(alpha({ geometry: { grid3State: 'BY' } })), env);
    expect(await geometries()).toMatchObject([{ department_id: 'alpha', source: 'grid3:state:BY' }]);
    const result = await sql<{ matches: boolean }>`
      SELECT ST_Equals(d.geom, s.geom) AS matches
      FROM department_geometries d CROSS JOIN grid3_states s
      WHERE d.department_id = 'alpha' AND s.code = 'BY'`.execute(testDb());
    expect(result.rows).toEqual([{ matches: true }]);
    const states = await sql<{ code: string; name: string; dataset_version: string }>`
      SELECT code, name, dataset_version FROM grid3_states ORDER BY code`.execute(testDb());
    expect(states.rows).toContainEqual({ code: 'FC', name: 'Test FCT', dataset_version: 'test-v1' });
  });

  it.each([{ grid3State: 'ZZ' }, { withinGrid3State: 'ZZ', geojson: squareGeoJson(5, 4) }])(
    'refuses an unknown GRID3 state code',
    async (geometry) => {
      const error = await failure(syncDepartments(testDb(), defs(alpha({ geometry })), env));
      expect(error.problems).toEqual(['department "alpha": unknown GRID3 state "ZZ"']);
      expect(await geometries()).toEqual([]);
    },
  );

  it('accepts a custom area within its claimed GRID3 state and allows about 50 m beyond the border', async () => {
    await syncDepartments(
      testDb(),
      defs(
        alpha({ geometry: { withinGrid3State: 'BY', geojson: squareGeoJson(7.2, 2.2, 0.01) } }),
        bravo({ geometry: { withinGrid3State: 'BY', geojson: squareGeoJson(6.9998, 2.4, 0.01) } }),
      ),
      env,
    );
    expect(await geometries()).toMatchObject([
      { department_id: 'alpha', source: 'custom' },
      { department_id: 'bravo', source: 'custom' },
    ]);
  });

  it('rejects a custom area crossing into the next state beyond the tolerance', async () => {
    const error = await failure(
      syncDepartments(
        testDb(),
        defs(alpha({ geometry: { withinGrid3State: 'BY', geojson: squareGeoJson(6.999, 2.4, 0.01) } })),
        env,
      ),
    );
    expect(error.problems).toEqual([
      'department "alpha": geometry extends beyond GRID3 state "BY" and its 50 m buffer',
    ]);
    expect(await geometries()).toEqual([]);
    expect((await sql`SELECT code FROM grid3_states`.execute(testDb())).rows).toEqual([]);
  });

  it('writes each definition as a valid MultiPolygon in WGS 84, with an inactive state row', async () => {
    const res = await syncDepartments(testDb(), defs(alpha(), bravo()), env);
    expect(res.written).toEqual(['alpha', 'bravo']);
    expect(res.created).toEqual(['alpha', 'bravo']);
    expect(res.repaired).toEqual([]);
    expect(res.departments.map((d) => [d.definition.id, d.apiKey])).toEqual([
      ['alpha', KEY_A],
      ['bravo', KEY_B],
    ]);
    const rows = await geometries();
    expect(rows).toMatchObject([
      { department_id: 'alpha', source: 'custom', valid: true, type: 'MULTIPOLYGON', srid: 4326 },
      { department_id: 'bravo', valid: true, type: 'MULTIPOLYGON', srid: 4326 },
    ]);
    expect(rows[0]!.area).toBeCloseTo(0.01, 6);
    const states = await testDb()
      .selectFrom('department_state')
      .select(['department_id', 'lifecycle'])
      .where('department_id', 'in', ['alpha', 'bravo'])
      .orderBy('department_id')
      .execute();
    // PRD §18.6: a newly defined department takes no SOS until an operator activates it.
    expect(INITIAL_LIFECYCLE).toBe('inactive');
    expect(states).toEqual([
      { department_id: 'alpha', lifecycle: 'inactive' },
      { department_id: 'bravo', lifecycle: 'inactive' },
    ]);
  });

  it('is idempotent: unchanged definitions write nothing', async () => {
    const d = defs(alpha(), bravo());
    await syncDepartments(testDb(), d, env, { now: new Date('2026-01-01T00:00:00Z') });
    const before = await geometries();
    const again = await syncDepartments(testDb(), d, env, { now: new Date('2026-02-01T00:00:00Z') });
    expect(again).toMatchObject({ written: [], removed: [], created: [], repaired: [] });
    // Same row versions: not even a no-op update touched them.
    expect(await geometries()).toEqual(before);
  });

  it('rewrites only the department whose geometry changed, and keeps its state', async () => {
    await syncDepartments(testDb(), defs(alpha(), bravo()), env);
    await testDb()
      .updateTable('department_state')
      .set({ lifecycle: 'paused', paused_reason: 'kept' })
      .where('department_id', '=', 'alpha')
      .execute();
    const res = await syncDepartments(
      testDb(),
      defs(alpha({ geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(5.0, 4.0, 0.2) } }), bravo()),
      env,
    );
    expect(res.written).toEqual(['alpha']);
    expect(res.created).toEqual([]);
    expect((await geometries())[0]!.area).toBeCloseTo(0.04, 6);
    const s = await testDb()
      .selectFrom('department_state')
      .selectAll()
      .where('department_id', '=', 'alpha')
      .executeTakeFirstOrThrow();
    expect(s).toMatchObject({ lifecycle: 'paused', paused_reason: 'kept' });
  });

  it('drops the geometry of a department no longer defined, keeping its state row', async () => {
    await syncDepartments(testDb(), defs(alpha(), bravo()), env);
    const res = await syncDepartments(testDb(), defs(alpha()), env);
    expect(res.removed).toEqual(['bravo']);
    expect((await geometries()).map((g) => g.department_id)).toEqual(['alpha']);
    expect(await stateIds()).toContain('bravo');
  });

  it('two syncs at once do not conflict: each department is written exactly once', async () => {
    const d = defs(alpha(), bravo());
    const [a, b] = await Promise.all([syncDepartments(testDb(), d, env), syncDepartments(testDb(), d, env)]);
    expect([...a.written, ...b.written].sort()).toEqual(['alpha', 'bravo']);
    expect([...a.created, ...b.created].sort()).toEqual(['alpha', 'bravo']);
    expect((await geometries()).map((g) => g.department_id)).toEqual(['alpha', 'bravo']);
  });

  it('refuses overlapping defined departments and rolls back every sync write', async () => {
    const err = await failure(
      syncDepartments(
        testDb(),
        defs(alpha(), bravo({ geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(5.05, 4.0) } })),
        env,
      ),
    );
    expect(err.message).toContain('alpha');
    expect(err.message).toContain('bravo');
    expect(err.message).toMatch(/overlap area: [\d,.]+ m²/);
    expect(await geometries()).toEqual([]);
    expect(await stateIds()).toEqual([]);
  });

  it('allows adjacent departments that share an edge', async () => {
    const res = await syncDepartments(
      testDb(),
      defs(alpha(), bravo({ geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(5.1, 4.0) } })),
      env,
    );
    expect(res.written).toEqual(['alpha', 'bravo']);
    expect((await geometries()).map((g) => g.department_id)).toEqual(['alpha', 'bravo']);
  });

  it('allows a boundary sliver below the overlap tolerance', async () => {
    const res = await syncDepartments(
      testDb(),
      defs(alpha(), bravo({ geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(5.099999, 4.0) } })),
      env,
    );
    expect(res.written).toEqual(['alpha', 'bravo']);
  });

  it('refuses overlap with an inactive definition', async () => {
    const db = testDb();
    const original = defs(alpha(), bravo());
    await syncDepartments(db, original, env);
    await db
      .updateTable('department_state')
      .set({ lifecycle: 'inactive' })
      .where('department_id', '=', 'bravo')
      .execute();

    const err = await failure(
      syncDepartments(
        db,
        defs(alpha(), bravo({ geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(5.05, 4.0) } })),
        env,
      ),
    );
    expect(err.message).toContain('alpha');
    expect(err.message).toContain('bravo');
    expect(await geometries()).toMatchObject([{ department_id: 'alpha' }, { department_id: 'bravo' }]);
    expect(await stateIds()).toEqual(['alpha', 'bravo']);
    const bravoState = await db
      .selectFrom('department_state')
      .select('lifecycle')
      .where('department_id', '=', 'bravo')
      .executeTakeFirstOrThrow();
    expect(bravoState.lifecycle).toBe('inactive');
  });

  it('allows a child department to fill a carve-out in its parent', async () => {
    const parentWithHole = {
      type: 'Polygon',
      coordinates: [
        [
          [5.0, 4.0],
          [5.2, 4.0],
          [5.2, 4.2],
          [5.0, 4.2],
          [5.0, 4.0],
        ],
        [
          [5.05, 4.05],
          [5.05, 4.15],
          [5.15, 4.15],
          [5.15, 4.05],
          [5.05, 4.05],
        ],
      ],
    };
    const res = await syncDepartments(
      testDb(),
      defs(
        alpha({ geometry: { withinGrid3State: 'LA', geojson: parentWithHole } }),
        bravo({ geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(5.05, 4.05, 0.1) } }),
      ),
      env,
    );
    expect(res.written).toEqual(['alpha', 'bravo']);
  });

  it('repairs an invalid but repairable geometry (a bow tie) and reports it', async () => {
    const bowTie = {
      type: 'Polygon',
      coordinates: [
        [
          [5.0, 4.0],
          [5.1, 4.1],
          [5.1, 4.0],
          [5.0, 4.1],
          [5.0, 4.0],
        ],
      ],
    };
    const warnings: unknown[] = [];
    const log = { warn: (obj: unknown) => warnings.push(obj), info: () => {} } as never;
    const res = await syncDepartments(
      testDb(),
      defs(alpha({ geometry: { withinGrid3State: 'LA', geojson: bowTie } })),
      env,
      { log },
    );
    expect(res.repaired).toEqual([{ id: 'alpha', reason: expect.stringContaining('Self-intersection') }]);
    expect(warnings).toEqual([{ department: 'alpha', reason: expect.stringContaining('Self-intersection') }]);
    const [row] = await geometries();
    expect(row).toMatchObject({ valid: true, type: 'MULTIPOLYGON' });
    expect(row!.area).toBeCloseTo(0.005, 6);
  });

  it('refuses geometry that cannot be repaired, naming the department, and writes nothing', async () => {
    const flat = {
      type: 'Polygon',
      coordinates: [
        [
          [5.0, 4.0],
          [5.1, 4.0],
          [5.2, 4.0],
          [5.0, 4.0],
        ],
      ],
    };
    const err = await failure(
      syncDepartments(
        testDb(),
        defs(alpha({ geometry: { withinGrid3State: 'LA', geojson: flat } }), bravo()),
        env,
      ),
    );
    expect(err.message).toContain('department "alpha": geometry is invalid and cannot be repaired');
    expect(await geometries()).toEqual([]);
    expect(await stateIds()).not.toContain('bravo');
  });

  it('refuses a ring PostGIS cannot even build', async () => {
    const tooShort = {
      type: 'Polygon',
      coordinates: [
        [
          [5.0, 4.0],
          [5.1, 4.0],
          [5.0, 4.0],
        ],
      ],
    };
    const err = await failure(
      syncDepartments(
        testDb(),
        defs(alpha({ geometry: { withinGrid3State: 'LA', geojson: tooShort } })),
        env,
      ),
    );
    expect(err.problems).toEqual([
      expect.stringMatching(/^department "alpha": geometry is invalid and cannot be repaired/),
    ]);
  });

  it('refuses a missing API key env var before touching the database', async () => {
    const err = await failure(syncDepartments(testDb(), defs(alpha(), bravo()), { ALPHA_KEY: KEY_A }));
    expect(err.problems).toEqual(['department "bravo": the API key env var BRAVO_KEY is not set']);
    expect(err.message).toContain('BRAVO_KEY is not set');
    expect(await geometries()).toEqual([]);
  });

  it('refuses a malformed API key, without echoing it', async () => {
    const err = await failure(syncDepartments(testDb(), defs(alpha()), { ALPHA_KEY: 'not-a-key' }));
    expect(err.message).toContain('ALPHA_KEY must start with "rgk_"');
    expect(err.message).not.toContain('not-a-key');
  });

  it('reads a named alert webhook env var, and refuses it when unset', async () => {
    const d = defs(alpha({ alertWebhookEnv: 'ALPHA_HOOK' }));
    const err = await failure(syncDepartments(testDb(), d, env));
    expect(err.message).toContain('ALPHA_HOOK is not set');
    const ok = await syncDepartments(testDb(), d, { ...env, ALPHA_HOOK: 'https://hooks.example/alpha' });
    expect(ok.departments[0]!.alertWebhookUrl).toBe('https://hooks.example/alpha');
  });
});

// Whatever departments the repo files define: they parse, sync against the real GRID3 layer
// without overlapping, and each gets one valid geometry from the source it names.
describe('the repo definitions', () => {
  it.each(['departments.json', 'departments.local.json'])('%s loads and syncs', async (file) => {
    const d = loadDepartmentsFile(file);
    expect(d.length).toBeGreaterThan(0);
    const keys = Object.fromEntries(d.map((x) => [x.apiKeyEnv, TEST_API_KEY]));
    const res = await syncDepartments(testDb(), d, keys, { referenceLayer: loadGrid3ReferenceLayer() });
    expect(res.repaired).toEqual([]);
    const expected = d
      .map((x) => ({
        department_id: x.id,
        source: x.geometry.kind === 'grid3' ? `grid3:state:${x.geometry.state}` : 'custom',
        valid: true,
      }))
      .sort((a, b) => a.department_id.localeCompare(b.department_id));
    expect(await geometries()).toMatchObject(expected);
  });
});
