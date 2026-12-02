/**
 * End-to-end, two departments (sos-relay-PRD.md §18.6, issue #11): the real public and admin apps,
 * the real Core client against two in-repo mock Cores on different base URLs, real Postgres and
 * the real delivery worker. Two adjacent synthetic departments, west on Core A and east on Core B.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { DEFAULT_API_KEY, type RunningMockCore, startMockCore } from '../../mock-core/server.js';
import { buildAdminApp } from '../../src/admin/app.js';
import { createCoreClient } from '../../src/core/client.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import { runDeliveryPass } from '../../src/jobs/deliveryWorker.js';
import { silentLogger } from '../../src/logger.js';
import { NoopMetrics } from '../../src/metrics.js';
import { closeTestDb, markHealthy, resetDb, squareGeoJson, testDefinition } from '../helpers/context.js';
import { caller, type Harness, harness, isoAgo } from '../sos/helpers.js';

const WEST = 'west';
const EAST = 'east';
const WRONG_KEY = `rgk_AbCdEfGh_${'x'.repeat(43)}`;

let coreA: RunningMockCore;
let coreB: RunningMockCore;
let h: Harness | undefined;

beforeAll(async () => {
  coreA = await startMockCore({ callTypes: ['West SOS'], priorities: [{ Id: 3, Name: 'High' }] });
  coreB = await startMockCore({ callTypes: ['East SOS'], priorities: [{ Id: 3, Name: 'High' }] });
});
afterAll(async () => {
  await coreA.close();
  await coreB.close();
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
  coreA.control.reset();
  coreB.control.reset();
  await resetDb();
  h = await harness({
    departments: new DepartmentRegistry([
      department(WEST, coreA, 'West SOS', 3),
      department(EAST, coreB, 'East SOS', 3.125),
    ]),
    healthy: false,
  });
  await markHealthy(h.ctx, WEST);
  await markHealthy(h.ctx, EAST);
});

afterEach(async () => {
  await h?.app.close();
  h = undefined;
});

const at = (h: Harness, lon: number) => ({
  location: { lat: 5.05, lon, accuracyM: 10, capturedAt: isoAgo(h.ctx, 1000), source: 'gps' },
});
const inWest = (h: Harness) => at(h, 3.05);
const inEast = (h: Harness) => at(h, 3.2);

async function adminPost(h: Harness, path: string) {
  const admin = await buildAdminApp(h.ctx);
  try {
    const res = await admin.inject({
      method: 'POST',
      url: path,
      headers: { authorization: `Bearer ${h.ctx.config.adminToken}` },
    });
    return { status: res.statusCode, body: res.json() };
  } finally {
    await admin.close();
  }
}

it('each Core receives only its own department’s call', async () => {
  const h0 = h!;
  const w = await (await caller(h0)).send(inWest(h0));
  const e = await (await caller(h0)).send(inEast(h0));
  expect([w.status, e.status]).toEqual([201, 201]);

  expect(coreA.control.calls().map((c) => [c.ExternalId, c.Type])).toEqual([[w.body.receiptId, 'West SOS']]);
  expect(coreB.control.calls().map((c) => [c.ExternalId, c.Type])).toEqual([[e.body.receiptId, 'East SOS']]);
  // Not a single request of one department went to the other's Core.
  for (const r of coreA.control.requests({ endpoint: 'Calls/SaveCall' })) {
    expect((r.body as { ExternalId: string }).ExternalId).toBe(w.body.receiptId);
  }
  for (const r of coreB.control.requests({ endpoint: 'Calls/SaveCall' })) {
    expect((r.body as { ExternalId: string }).ExternalId).toBe(e.body.receiptId);
  }
});

it('a 401 from west’s Core pauses west only; east keeps delivering; resume is per department', async () => {
  const h0 = h!;
  coreA.control.setApiKey(WRONG_KEY);
  // East's Core is down for one request, so east's SOS is left to the worker.
  coreB.control.injectFault('Calls/SaveCall', { status: 503 }, 1);

  const w = await (await caller(h0)).send(inWest(h0));
  expect(w.status).toBe(503);
  const e = await (await caller(h0)).send(inEast(h0));
  expect(e.status).toBe(202);

  // West is paused: its next caller gets 503; east still takes and delivers SOS.
  expect((await (await caller(h0)).send(inWest(h0))).status).toBe(503);
  h0.ctx.clock.advanceSeconds(30);
  await runDeliveryPass(h0.ctx);
  expect(coreB.control.calls().map((c) => c.ExternalId)).toEqual([e.body.receiptId]);
  const e2 = await (await caller(h0)).send(inEast(h0));
  expect(e2.status).toBe(201);
  expect(coreA.control.calls()).toHaveLength(0);

  // Resume checks west's own key against west's own Core.
  expect((await adminPost(h0, `/admin/v1/departments/${WEST}/resume`)).status).toBe(409);
  coreA.control.setApiKey(DEFAULT_API_KEY);
  const resumed = await adminPost(h0, `/admin/v1/departments/${WEST}/resume`);
  expect(resumed).toMatchObject({ status: 200, body: { department: WEST, paused: false } });
  const w2 = await (await caller(h0)).send(inWest(h0));
  expect(w2.status).toBe(201);
  expect(coreA.control.calls().map((c) => c.ExternalId)).toEqual([w2.body.receiptId]);
  expect(coreB.control.calls().map((c) => c.ExternalId)).toEqual([e.body.receiptId, e2.body.receiptId]);
});
