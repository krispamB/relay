import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { buildPublicApp } from '../../src/app.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import { pauseDelivery } from '../../src/departments/state.js';
import { syncDepartments } from '../../src/departments/sync.js';
import { runDeliveryPass } from '../../src/jobs/deliveryWorker.js';
import { createPromMetrics } from '../../src/metrics/prom.js';
import { METRICS } from '../../src/metrics.js';
import { getSubmission, ok, scriptedCore } from '../delivery/fixtures.js';
import {
  closeTestDb,
  createTestContext,
  markHealthy,
  resetDb,
  squareGeoJson,
  TEST_API_KEY,
  TEST_API_KEY_ENV,
  TEST_DEPARTMENT_ID,
  TEST_INTAKE_CODE,
  testDefinition,
  testGrid3Layer,
  unusedCore,
} from '../helpers/context.js';
import {
  ADDRESS,
  caller,
  capturingLogger,
  closeAll,
  type Harness,
  harness,
  isoAgo,
  RecordingMetrics,
  submissionCount,
} from './helpers.js';

let h: Harness | undefined;
beforeEach(() => resetDb());
afterEach(async () => {
  await h?.app.close();
  h = undefined;
});
afterAll(() => closeTestDb());

it('accepts a real SOS without an intake code and stores the routing decision', async () => {
  h = await harness({ core: scriptedCore(ok()) });
  const res = await (await caller(h)).send({ intakeCode: undefined });
  expect(res.status).toBe(201);
  expect(await getSubmission(h.ctx.db, res.body.receiptId)).toMatchObject({
    department_id: 'test-dept',
    routed_how: 'inside',
    routed_outside_m: null,
    routing_version: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});

function adjacentDepartments(west = scriptedCore(ok('west')), east = scriptedCore(ok('east'))) {
  return new DepartmentRegistry([
    {
      id: TEST_DEPARTMENT_ID,
      definition: testDefinition({
        geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(3, 5, 0.125) },
      }),
      core: west,
    },
    {
      id: 'east',
      definition: testDefinition({
        id: 'east',
        callTypeName: 'East SOS',
        geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(3.125, 5, 0.125) },
      }),
      core: east,
    },
  ]);
}

it('routes to each department’s own Core, even when the caller sends the old intake code', async () => {
  const west = scriptedCore(ok('west-call'));
  const east = scriptedCore(ok('east-call'));
  h = await harness({ departments: adjacentDepartments(west, east) });
  await markHealthy(h.ctx, 'east');
  const capturedAt = isoAgo(h.ctx, 1000);
  const w = await (await caller(h)).send({
    location: { lat: 5.05, lon: 3.1, capturedAt, source: 'gps' },
  });
  const eastCaller = await caller(h);
  const key = randomUUID();
  const e = await eastCaller.send(
    {
      intakeCode: TEST_INTAKE_CODE,
      location: { lat: 5.05, lon: 3.2, capturedAt, source: 'gps' },
    },
    { key },
  );
  const replay = await eastCaller.send(
    {
      location: { lat: 5.05, lon: 3.1, capturedAt, source: 'gps' },
    },
    { key },
  );
  expect(replay.body).toEqual(e.body);
  expect([w.status, e.status]).toEqual([201, 201]);
  expect(await getSubmission(h.ctx.db, w.body.receiptId)).toMatchObject({
    department_id: TEST_DEPARTMENT_ID,
    core_call_id: 'west-call',
    routed_how: 'inside',
  });
  expect(await getSubmission(h.ctx.db, e.body.receiptId)).toMatchObject({
    department_id: 'east',
    core_call_id: 'east-call',
    routed_how: 'inside',
  });
  expect(west.calls.map((call) => call.submissionId)).toEqual([w.body.receiptId]);
  expect(east.calls.map((call) => call.submissionId)).toEqual([e.body.receiptId]);
  expect(east.calls[0]?.input.Type).toBe('East SOS');
});

it('keeps a queued margin SOS with its owner and describes the margin in the Core note', async () => {
  const west = scriptedCore();
  const east = scriptedCore({ kind: 'retryable', reason: 'timeout' }, ok('east-call'));
  h = await harness({ departments: adjacentDepartments(west, east) });
  await markHealthy(h.ctx, 'east');
  const res = await (await caller(h)).send({
    location: { lat: 4.997, lon: 3.13, accuracyM: 800, capturedAt: isoAgo(h.ctx, 1000), source: 'gps' },
  });
  expect(res.status).toBe(202);
  expect(await getSubmission(h.ctx.db, res.body.receiptId)).toMatchObject({
    department_id: 'east',
    routed_how: 'margin',
  });
  expect((await getSubmission(h.ctx.db, res.body.receiptId)).routed_outside_m).toBeCloseTo(331.75, 0);
  expect(east.calls[0]?.input.Note?.split('\n')).toContain(
    'Fix 332 m outside coverage edge, accuracy ±800 m',
  );

  await pauseDelivery(h.ctx.db, TEST_DEPARTMENT_ID, h.ctx.clock.now(), 'test');
  h.ctx.clock.advanceSeconds(5);
  await runDeliveryPass(h.ctx);
  expect(west.calls).toHaveLength(0);
  expect(east.calls.map((call) => call.submissionId)).toEqual([res.body.receiptId, res.body.receiptId]);
  expect((await getSubmission(h.ctx.db, res.body.receiptId)).core_call_id).toBe('east-call');
});

it('gives a newly defined department no SOS: out of coverage, or a neighbour within the margin', async () => {
  const west = scriptedCore(ok('west-call'));
  const ctx = createTestContext({ departments: adjacentDepartments(west, unusedCore()) });
  // The test department is already active (resetDb); the boot sync sees east for the first time.
  await syncDepartments(
    ctx.db,
    ctx.departments.all.map((d) => d.definition),
    { [TEST_API_KEY_ENV]: TEST_API_KEY },
    { referenceLayer: testGrid3Layer },
  );
  await markHealthy(ctx);
  await markHealthy(ctx, 'east');
  h = { ctx, app: await buildPublicApp(ctx), metrics: new RecordingMetrics() };
  const capturedAt = isoAgo(ctx, 1000);

  const deepInside = await (await caller(h)).send({
    location: { lat: 5.05, lon: 3.2, accuracyM: 100, capturedAt, source: 'gps' },
  });
  expect(deepInside.status).toBe(422);
  expect(deepInside.body.error.code).toBe('out_of_coverage');
  expect(await submissionCount(h)).toBe(0);

  // Just inside east's edge, about 110 m from west: the active neighbour takes it within the margin.
  const nearBorder = await (await caller(h)).send({
    location: { lat: 5.05, lon: 3.126, accuracyM: 500, capturedAt, source: 'gps' },
  });
  expect(nearBorder.status).toBe(201);
  expect(await getSubmission(ctx.db, nearBorder.body.receiptId)).toMatchObject({
    department_id: TEST_DEPARTMENT_ID,
    routed_how: 'margin',
  });
});

it('checks the chosen department’s availability even when the first department is healthy', async () => {
  h = await harness({ departments: adjacentDepartments() });
  const res = await (await caller(h)).send({
    location: { lat: 5.05, lon: 3.2, capturedAt: isoAgo(h.ctx, 1000), source: 'gps' },
  });
  expect(res.status).toBe(503);
  expect(res.body.error.code).toBe('unavailable');
  expect(await submissionCount(h)).toBe(0);
});

it('requires a location even if a real SOS gives an address', async () => {
  h = await harness();
  const res = await (await caller(h)).send({ address: ADDRESS, location: undefined });
  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe('location_required');
  expect(await submissionCount(h)).toBe(0);
});

it('refuses uncovered locations before SOS limits and emits only the aggregate counter', async () => {
  const { lines, log } = capturingLogger();
  const core = scriptedCore(ok());
  h = await harness({
    core,
    log,
    config: { fallbackEmergencyPhone: '999' },
    limits: {
      requestsPerIpPerMinute: 2,
      sosPerUserPer24h: 1,
      sosPerPhonePer24h: 1,
      sosPerIpPerHour: 1,
      intakeBreakerCount: 1,
    },
  });
  const d = await caller(h);
  const lat = 8.123456;
  const lon = 4.234567;
  const uncovered = {
    location: { lat, lon, accuracyM: 10_000, capturedAt: isoAgo(h.ctx, 1000), source: 'gps' },
  };
  const outsideLon = 20.234567;
  const outsideNigeria = { location: { ...uncovered.location, lon: outsideLon } };
  for (const payload of [uncovered, outsideNigeria]) {
    const res = await d.send(payload);
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ error: { code: 'out_of_coverage' }, fallbackPhone: '999' });
  }
  expect(await submissionCount(h)).toBe(0);
  expect(core.calls).toHaveLength(0);
  expect(h.metrics.incs).toEqual([
    { name: METRICS.outOfCoverage, labels: { grid3_state: 'FC' } },
    { name: METRICS.outOfCoverage, labels: { grid3_state: 'outside_ng' } },
  ]);
  const logs = lines.join('');
  for (const sensitive of [String(lat), String(lon), String(outsideLon), d.user.id, d.user.phone]) {
    expect(logs).not.toContain(sensitive);
  }

  // The earlier refusals left the quota open. Once it is filled, the coverage refusal still wins.
  expect((await d.send()).status).toBe(201);
  await closeAll(h, d.user.id);
  expect((await d.send(uncovered)).status).toBe(422);
  expect((await d.send()).status).toBe(429);
  expect(await submissionCount(h)).toBe(1);
});

it('registers the out-of-coverage counter in Prometheus', async () => {
  const metrics = createPromMetrics();
  metrics.inc(METRICS.outOfCoverage, { grid3_state: 'FC' });
  expect(await metrics.render()).toContain('sos_out_of_coverage_total{grid3_state="FC"} 1');
});
