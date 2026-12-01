import { sql } from 'kysely';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAdminApp } from '../../src/admin/app.js';
import { buildPublicApp, type PublicApp } from '../../src/app.js';
import { MINUTE } from '../../src/clock.js';
import type { CoreClient } from '../../src/core/types.js';
import type { DepartmentLifecycle } from '../../src/db/types.js';
import type { DepartmentDefinition } from '../../src/departments/definitions.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import {
  closeTestDb,
  createTestContext,
  resetDb,
  squareGeoJson,
  syncTestDepartments,
  type TestContext,
  testConfig,
  testDb,
  testDefinition,
  unusedCore,
} from '../helpers/context.js';

interface Bundle {
  version: string;
  generatedAt: string;
  fallbackPhone: string;
  departments: {
    id: string;
    displayName: string;
    emergencyPhone: string;
    geometry: { type: 'MultiPolygon'; coordinates: number[][][][] };
  }[];
}

/**
 * The border the two departments share, south to north along lon 3.1: a bend of about 2 km that must
 * survive simplification, covered in wiggles of about 20 m that must not. The coordinates carry more
 * decimals than the bundle does.
 */
const SHARED_BORDER: number[][] = Array.from({ length: 41 }, (_, i) => {
  const bend = 0.02 * (1 - Math.abs(i - 20) / 20);
  const wiggle = i === 0 || i === 40 ? 0 : (i % 2) * 0.000_187_654_321;
  return [3.1 + bend + wiggle, 5 + i * 0.002_512_345_678];
});
const SOUTH = SHARED_BORDER[0]!;
const NORTH = SHARED_BORDER.at(-1)!;

function custom(coordinates: number[][]) {
  return {
    withinGrid3State: 'LA',
    geojson: { type: 'Polygon' as const, coordinates: [[...coordinates, coordinates[0]!]] },
  };
}

const west = testDefinition({
  id: 'west',
  displayName: 'West Fire Service',
  emergencyPhone: '+2348000000001',
  geometry: custom([[3, SOUTH[1]!], ...SHARED_BORDER, [3, NORTH[1]!]]),
});
const east = testDefinition({
  id: 'east',
  displayName: 'East Fire Service',
  emergencyPhone: '+2348000000002',
  geometry: custom([[3.2, NORTH[1]!], ...[...SHARED_BORDER].reverse(), [3.2, SOUTH[1]!]]),
});
const north = testDefinition({
  id: 'north',
  geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(5, 6) },
});

const apps: { close(): Promise<void> }[] = [];

beforeEach(() => resetDb());
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
afterAll(() => closeTestDb());

/** Core is only asked for its field policy, when an operator resumes a department. */
const core: CoreClient = {
  ...unusedCore(),
  getFieldPolicy: async () => ({ kind: 'ok', data: { requiredKeys: [] } }),
};

function registry(definitions: DepartmentDefinition[]): DepartmentRegistry {
  return new DepartmentRegistry(definitions.map((definition) => ({ id: definition.id, definition, core })));
}

async function setLifecycle(id: string, lifecycle: DepartmentLifecycle): Promise<void> {
  await testDb().updateTable('department_state').set({ lifecycle }).where('department_id', '=', id).execute();
}

/** Syncs the definitions as boot does, then makes every one of them active. */
async function boot(
  definitions: DepartmentDefinition[] = [west, east],
  overrides: Parameters<typeof createTestContext>[0] = {},
): Promise<{ ctx: TestContext; app: PublicApp }> {
  const ctx = createTestContext({ departments: registry(definitions), ...overrides });
  await syncTestDepartments(ctx);
  for (const { id } of definitions) await setLifecycle(id, 'active');
  const app = await buildPublicApp(ctx);
  apps.push(app);
  return { ctx, app };
}

async function get(app: PublicApp, headers: Record<string, string> = {}) {
  return app.inject({ method: 'GET', url: '/v1/coverage', headers });
}

async function bundle(app: PublicApp): Promise<Bundle> {
  const res = await get(app);
  expect(res.statusCode).toBe(200);
  return res.json<Bundle>();
}

const ids = (b: Bundle) => b.departments.map((d) => d.id);
const positions = (d: Bundle['departments'][number]) => d.geometry.coordinates.flat(2);

describe('GET /v1/coverage', () => {
  it('describes the active departments without authentication, cacheably', async () => {
    const { ctx, app } = await boot([west, east], {
      config: testConfig({ fallbackEmergencyPhone: '199' }),
    });

    const res = await get(app);

    expect(res.statusCode).toBe(200);
    const body = res.json<Bundle>();
    expect(body).toEqual({
      version: expect.stringMatching(/^[a-f0-9]{64}$/),
      generatedAt: ctx.clock.now().toISOString(),
      fallbackPhone: '199',
      departments: [
        {
          id: 'east',
          displayName: 'East Fire Service',
          emergencyPhone: '+2348000000002',
          geometry: { type: 'MultiPolygon', coordinates: expect.any(Array) },
        },
        {
          id: 'west',
          displayName: 'West Fire Service',
          emergencyPhone: '+2348000000001',
          geometry: { type: 'MultiPolygon', coordinates: expect.any(Array) },
        },
      ],
    });
    expect(res.headers.etag).toBe(`"${body.version}"`);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.headers['content-type']).toMatch(/^application\/json/);
  });

  it('answers with no departments when none is active', async () => {
    const { app } = await boot();
    await setLifecycle('east', 'inactive');
    await setLifecycle('west', 'paused');

    expect((await bundle(app)).departments).toEqual([]);
  });

  it('leaves out inactive departments and ones this instance has no definition for', async () => {
    const { ctx } = await boot([west, east, north]);
    await setLifecycle('north', 'inactive');
    // An instance built before 'east' was added to the repo, during a rolling deploy.
    const older = await buildPublicApp({ ...ctx, departments: registry([west, north]) });
    apps.push(older);

    expect(ids(await bundle(older))).toEqual(['west']);
  });

  it('drops a department paused through the admin API, and restores it on resume', async () => {
    const { ctx, app } = await boot();
    const admin = await buildAdminApp(ctx);
    apps.push(admin);
    const act = async (action: 'pause' | 'resume') => {
      const res = await admin.inject({
        method: 'POST',
        url: `/admin/v1/departments/west/${action}`,
        headers: { authorization: `Bearer ${ctx.config.adminToken}` },
      });
      expect(res.statusCode).toBe(200);
    };
    const before = await bundle(app);

    await act('pause');
    const paused = await bundle(app);
    expect(ids(paused)).toEqual(['east']);
    expect(paused.version).not.toBe(before.version);
    // The neighbour's shape does not move when a department is paused.
    expect(paused.departments[0]).toEqual(before.departments[0]);

    await act('resume');
    const resumed = await bundle(app);
    expect(ids(resumed)).toEqual(['east', 'west']);
    expect(resumed.version).toBe(before.version);
  });

  it('reflects a lifecycle change made through another instance', async () => {
    const { ctx, app } = await boot();
    await setLifecycle('east', 'inactive');
    const second = await buildPublicApp(ctx);
    apps.push(second);
    const before = await bundle(app);
    expect(await bundle(second)).toEqual(before);

    await setLifecycle('east', 'active');

    for (const instance of [app, second]) {
      const after = await bundle(instance);
      expect(ids(after)).toEqual(['east', 'west']);
      expect(after.version).not.toBe(before.version);
    }
  });

  it('builds once and keeps the bundle until the coverage changes', async () => {
    const { ctx, app } = await boot();
    const first = await bundle(app);

    ctx.clock.advance(60 * MINUTE);
    // Health checks write to department_state all day; they do not change coverage.
    await testDb().updateTable('department_state').set({ check_at: ctx.clock.now() }).execute();
    expect(await bundle(app)).toEqual(first);

    await setLifecycle('west', 'paused');
    expect((await bundle(app)).generatedAt).toBe(ctx.clock.now().toISOString());
  });

  it('gives concurrent first requests the same bundle', async () => {
    const { app } = await boot();

    const answers = await Promise.all(Array.from({ length: 8 }, () => bundle(app)));

    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
  });
});

describe('coverage version', () => {
  it('is stable across restarts with unchanged definitions', async () => {
    const first = await boot();
    const before = await bundle(first.app);
    first.ctx.clock.advance(60 * MINUTE);

    // A restart: the boot sync runs again, in a new process with nothing cached.
    const second = await boot([east, west], { clock: first.ctx.clock });
    const after = await bundle(second.app);

    expect(after.version).toBe(before.version);
    expect(after.generatedAt).not.toBe(before.generatedAt);
    expect(after.departments).toEqual(before.departments);
  });

  it('changes when a definition changes, including while the relay runs', async () => {
    const { app } = await boot();
    const before = await bundle(app);

    // A newer instance syncs a redrawn area: this one serves the new shape.
    const moved = testDefinition({
      id: 'east',
      displayName: east.displayName,
      emergencyPhone: east.emergencyPhone,
      geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(4, 5) },
    });
    await boot([west, moved]);
    const redrawn = await bundle(app);
    expect(redrawn.version).not.toBe(before.version);

    const renamed = await boot([{ ...west, emergencyPhone: '+2348000000009' }, moved]);
    expect((await bundle(renamed.app)).version).not.toBe(redrawn.version);

    const refallback = await boot([west, moved], { config: testConfig({ fallbackEmergencyPhone: '199' }) });
    expect((await bundle(refallback.app)).version).not.toBe(redrawn.version);
  });
});

describe('coverage ETag', () => {
  it.each([
    ['the current ETag', (etag: string) => etag],
    ['its weak form, as a compressing CDN sends it', (etag: string) => `W/${etag}`],
    ['a list containing it', (etag: string) => `"stale", ${etag}`],
    ['a wildcard', () => '*'],
  ])('answers 304 with no body to If-None-Match with %s', async (_name, header) => {
    const { app } = await boot();
    const etag = (await get(app)).headers.etag as string;

    const res = await get(app, { 'if-none-match': header(etag) });

    expect(res.statusCode).toBe(304);
    expect(res.body).toBe('');
    expect(res.headers.etag).toBe(etag);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
  });

  it('answers 200 to a stale ETag', async () => {
    const { app } = await boot();
    const etag = (await get(app)).headers.etag as string;
    await setLifecycle('west', 'paused');

    const res = await get(app, { 'if-none-match': etag });

    expect(res.statusCode).toBe(200);
    expect(res.headers.etag).not.toBe(etag);
    expect(ids(res.json<Bundle>())).toEqual(['east']);
  });
});

describe('coverage geometry', () => {
  it('is simplified, with coordinates of at most six decimals', async () => {
    const { app } = await boot();

    for (const department of (await bundle(app)).departments) {
      const points = positions(department);
      // The bend and the corners survive; the 20 m wiggles do not.
      expect(points.length).toBeLessThan(12);
      expect(points.some(([lon]) => Math.abs(lon! - 3.12) < 0.001)).toBe(true);
      for (const n of points.flat()) expect(Number(n.toFixed(6))).toBe(n);
    }
  });

  it('keeps the border of two adjacent departments shared: no gap and no overlap', async () => {
    const { app } = await boot();
    const [e, w] = (await bundle(app)).departments;

    // Both sides hold exactly the same vertices along the border.
    const eastKeys = new Set(positions(e!).map(String));
    const shared = new Set(
      positions(w!)
        .map(String)
        .filter((p) => eastKeys.has(p)),
    );
    const onBorder = (d: Bundle['departments'][number]) =>
      new Set(
        positions(d)
          .filter(([lon]) => lon! > 3.05 && lon! < 3.15)
          .map(String),
      );
    expect(shared.size).toBeGreaterThanOrEqual(3);
    expect(onBorder(e!)).toEqual(shared);
    expect(onBorder(w!)).toEqual(shared);

    const { rows } = await sql<{ overlap_m2: number; parts: number; holes: number; area_gap: number }>`
      WITH g AS (
        SELECT ST_GeomFromGeoJSON(${JSON.stringify(e!.geometry)}) AS e,
               ST_GeomFromGeoJSON(${JSON.stringify(w!.geometry)}) AS w
      ), u AS (SELECT e, w, ST_Union(e, w) AS u FROM g)
      SELECT ST_Area(ST_Intersection(e, w)::geography) AS overlap_m2,
             ST_NumGeometries(u) AS parts,
             (SELECT sum(ST_NumInteriorRings(p.geom))::int FROM ST_Dump(u) p) AS holes,
             abs(ST_Area(u) - ST_Area(e) - ST_Area(w)) AS area_gap
      FROM u`.execute(testDb());
    expect(rows[0]!.overlap_m2).toBeCloseTo(0, 6);
    expect(rows[0]!.parts).toBe(1);
    expect(rows[0]!.holes).toBe(0);
    expect(rows[0]!.area_gap).toBeLessThan(1e-12);
  });
});
