import { afterAll, beforeEach, expect, it } from 'vitest';
import { createRoutingConfig, routeFix } from '../../src/departments/route.js';
import { syncDepartments } from '../../src/departments/sync.js';
import {
  closeTestDb,
  resetDb,
  squareGeoJson,
  TEST_API_KEY,
  testDb,
  testDefinition,
  testGrid3Layer,
} from '../helpers/context.js';

const west = testDefinition({
  id: 'west',
  geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(3, 5, 0.125) },
});
const east = testDefinition({
  id: 'east',
  geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(3.125, 5, 0.125) },
});

beforeEach(() => resetDb());
afterAll(() => closeTestDb());

async function sync() {
  await syncDepartments(
    testDb(),
    [west, east],
    { [west.apiKeyEnv]: TEST_API_KEY },
    { referenceLayer: testGrid3Layer },
  );
  // New departments boot inactive and cover nothing; routing is about activated ones.
  await testDb().updateTable('department_state').set({ lifecycle: 'active' }).execute();
}

it('routes on either side of a shared edge, including the edge itself', async () => {
  await sync();
  const config = createRoutingConfig([west, east]);
  expect(await routeFix(testDb(), { lat: 5.05, lon: 3.12499, accuracyM: 1000 }, config)).toEqual({
    kind: 'inside',
    departmentId: 'west',
  });
  expect(await routeFix(testDb(), { lat: 5.05, lon: 3.2 }, config)).toEqual({
    kind: 'inside',
    departmentId: 'east',
  });
  expect(await routeFix(testDb(), { lat: 5.05, lon: 3.125 }, config)).toEqual({
    kind: 'inside',
    departmentId: 'east',
  });
});

it('chooses the nearest eligible margin and measures it in metres', async () => {
  await sync();
  const fix = { lat: 4.997, lon: 3.13, accuracyM: 800 };
  const routed = await routeFix(testDb(), fix, createRoutingConfig([west, east]));
  expect(routed).toMatchObject({ kind: 'margin', departmentId: 'east' });
  if (routed.kind === 'margin') expect(routed.outsideM).toBeCloseTo(331.75, 0);

  expect(
    await routeFix(testDb(), fix, createRoutingConfig([west, { ...east, maxMarginM: 0 }])),
  ).toMatchObject({
    kind: 'margin',
    departmentId: 'west',
  });
});

it('caps margins by accuracy and configuration and requires a positive margin outside', async () => {
  await sync();
  const config = createRoutingConfig([west, east]);
  const fix = { lat: 4.997, lon: 3.2 };
  expect(await routeFix(testDb(), fix, config)).toEqual({ kind: 'out_of_coverage', grid3State: 'LA' });
  expect(await routeFix(testDb(), { ...fix, accuracyM: 300 }, config)).toEqual({
    kind: 'out_of_coverage',
    grid3State: 'LA',
  });
  expect(
    await routeFix(testDb(), { ...fix, accuracyM: 800 }, createRoutingConfig([west, east], 300)),
  ).toEqual({
    kind: 'out_of_coverage',
    grid3State: 'LA',
  });
  const noEastMargin = createRoutingConfig([west, { ...east, maxMarginM: 0 }]);
  expect(await routeFix(testDb(), { ...fix, accuracyM: 800 }, noEastMargin)).toEqual({
    kind: 'out_of_coverage',
    grid3State: 'LA',
  });
  expect(await routeFix(testDb(), { ...fix, lat: 5.001 }, noEastMargin)).toEqual({
    kind: 'inside',
    departmentId: 'east',
  });
});

it('ignores inactive departments for both inside and margin routing', async () => {
  await sync();
  await testDb()
    .updateTable('department_state')
    .set({ lifecycle: 'inactive' })
    .where('department_id', 'in', ['west', 'east'])
    .execute();
  const config = createRoutingConfig([west, east]);
  for (const lon of [3.1, 3.2]) {
    expect(await routeFix(testDb(), { lat: 5.001, lon, accuracyM: 800 }, config)).toEqual({
      kind: 'out_of_coverage',
      grid3State: 'LA',
    });
    expect(await routeFix(testDb(), { lat: 4.999, lon, accuracyM: 800 }, config)).toEqual({
      kind: 'out_of_coverage',
      grid3State: 'LA',
    });
  }
});

it('keeps routing to a paused department, so its callers get 503 and are never handed on', async () => {
  await sync();
  await testDb()
    .updateTable('department_state')
    .set({ lifecycle: 'paused' })
    .where('department_id', '=', 'west')
    .execute();
  const config = createRoutingConfig([west, east]);
  expect(await routeFix(testDb(), { lat: 5.05, lon: 3.1 }, config)).toEqual({
    kind: 'inside',
    departmentId: 'west',
  });
  // Nearer to paused west than to active east: still west's.
  expect(await routeFix(testDb(), { lat: 4.999, lon: 3.1, accuracyM: 800 }, config)).toMatchObject({
    kind: 'margin',
    departmentId: 'west',
  });
});
