/**
 * End-to-end, a department's lifecycle (sos-relay-PRD.md §13.2, §18.6, issue #15): the real boot
 * sync, public and admin apps, Core client, policy checker and Postgres, against two in-repo mock
 * Cores. West is already serving; east is newly defined and its Core lacks the call type.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { DEFAULT_API_KEY, type RunningMockCore, startMockCore } from '../../mock-core/server.js';
import { type AdminApp, buildAdminApp } from '../../src/admin/app.js';
import { buildPublicApp } from '../../src/app.js';
import { HOUR } from '../../src/clock.js';
import { createCoreClient } from '../../src/core/client.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import { syncDepartments } from '../../src/departments/sync.js';
import { createPolicyChecker } from '../../src/jobs/policyChecker.js';
import type { Job } from '../../src/jobs/runner.js';
import { silentLogger } from '../../src/logger.js';
import { NoopMetrics } from '../../src/metrics.js';
import {
  closeTestDb,
  createTestContext,
  resetDb,
  squareGeoJson,
  syncTestDepartments,
  TEST_API_KEY,
  TEST_API_KEY_ENV,
  testDefinition,
  testGrid3Layer,
} from '../helpers/context.js';
import { caller, type Harness, isoAgo, RecordingMetrics } from '../sos/helpers.js';

const WEST = 'west';
const EAST = 'east';

let coreWest: RunningMockCore;
let coreEast: RunningMockCore;
let h: Harness;
let admin: AdminApp;
let checkers: Job[];

beforeAll(async () => {
  coreWest = await startMockCore({ callTypes: ['West SOS'], priorities: [{ Id: 3, Name: 'High' }] });
  coreEast = await startMockCore({ priorities: [{ Id: 3, Name: 'High' }] });
});
afterAll(async () => {
  await coreWest.close();
  await coreEast.close();
  await closeTestDb();
});

function department(id: string, core: RunningMockCore, callTypeName: string, lon: number) {
  const definition = testDefinition({
    id,
    coreBaseUrl: core.url,
    callTypeName,
    geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(lon, 5, 0.125) },
  });
  return {
    id,
    definition,
    core: createCoreClient(
      { apiBase: core.url, apiKey: DEFAULT_API_KEY },
      { log: silentLogger(), metrics: new NoopMetrics() },
    ),
  };
}

beforeEach(async () => {
  coreWest.control.reset();
  coreEast.control.reset();
  await resetDb();
  const west = department(WEST, coreWest, 'West SOS', 3);
  const east = department(EAST, coreEast, 'East SOS', 3.125);
  const ctx = createTestContext({ departments: new DepartmentRegistry([west, east]) });
  // West was activated before; then a deploy adds east.
  await syncTestDepartments({ db: ctx.db, departments: new DepartmentRegistry([west]) });
  await syncDepartments(
    ctx.db,
    [west.definition, east.definition],
    { [TEST_API_KEY_ENV]: TEST_API_KEY },
    { referenceLayer: testGrid3Layer },
  );
  h = { ctx, app: await buildPublicApp(ctx), metrics: new RecordingMetrics() };
  admin = await buildAdminApp(ctx);
  checkers = ctx.departments.all.map((d) => createPolicyChecker(ctx, d));
});

afterEach(async () => {
  await h.app.close();
  await admin.close();
});

async function runChecks() {
  for (const job of checkers) await job.run();
}

async function adminCall(method: 'GET' | 'POST', url: string) {
  const res = await admin.inject({
    method,
    url,
    headers: { authorization: `Bearer ${h.ctx.config.adminToken}` },
  });
  return { status: res.statusCode, body: res.json() };
}

const sendFrom = async (lon: number) =>
  (await caller(h)).send({
    location: { lat: 5.05, lon, accuracyM: 10, capturedAt: isoAgo(h.ctx, 1000), source: 'gps' },
  });
const inWest = () => sendFrom(3.05);
const inEast = () => sendFrom(3.2);

const listed = async () => {
  const { body } = await adminCall('GET', '/admin/v1/departments');
  return Object.fromEntries(
    (body.departments as { id: string; lifecycle: string; unavailableReason: string | null }[]).map((d) => [
      d.id,
      [d.lifecycle, d.unavailableReason],
    ]),
  );
};

it('activation is refused until the call type exists in that department’s Core', async () => {
  await runChecks();
  expect(await listed()).toEqual({ west: ['active', null], east: ['inactive', 'inactive'] });
  expect((await inEast()).body.error.code).toBe('out_of_coverage');

  const refused = await adminCall('POST', `/admin/v1/departments/${EAST}/activate`);
  expect(refused.status).toBe(409);
  expect(refused.body.failedChecks).toEqual([
    { check: 'call_type', detail: 'call type "East SOS" not found in Core' },
  ]);
  expect((await inEast()).status).toBe(422);

  // West's call type in east's Core is not enough, and west's own Core is never asked.
  const westRequests = coreWest.control.requests().length;
  coreEast.control.setCallTypes(['West SOS']);
  expect((await adminCall('POST', `/admin/v1/departments/${EAST}/activate`)).status).toBe(409);

  coreEast.control.setCallTypes(['East SOS']);
  const activated = await adminCall('POST', `/admin/v1/departments/${EAST}/activate`);
  expect(activated).toMatchObject({ status: 200, body: { department: EAST, lifecycle: 'active' } });
  expect(coreWest.control.requests()).toHaveLength(westRequests);

  const sent = await inEast();
  expect(sent.status).toBe(201);
  expect(coreEast.control.calls().map((c) => [c.ExternalId, c.Type])).toEqual([
    [sent.body.receiptId, 'East SOS'],
  ]);
});

it('a failing hourly check makes only that department unavailable', async () => {
  coreEast.control.setCallTypes(['East SOS']);
  expect((await adminCall('POST', `/admin/v1/departments/${EAST}/activate`)).status).toBe(200);
  await runChecks();
  expect(await listed()).toEqual({ west: ['active', null], east: ['active', null] });

  coreEast.control.setCallTypes(['Renamed']);
  h.ctx.clock.advance(HOUR);
  await runChecks();
  expect(await listed()).toEqual({ west: ['active', null], east: ['active', 'unhealthy'] });
  expect((await inEast()).status).toBe(503);
  expect((await inWest()).status).toBe(201);
});
