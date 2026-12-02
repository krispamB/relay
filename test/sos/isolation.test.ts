/**
 * One department's trouble stays with it at the SOS route (sos-relay-PRD.md §18.6, §18.7, issue #11):
 * a 401 pauses only its own department, and the burst breaker counts per department.
 */
import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { ALERT_CODES } from '../../src/alerts.js';
import type { CoreClient } from '../../src/core/types.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import { getDepartmentState } from '../../src/departments/state.js';
import { getSubmission, ok, scriptedCore } from '../delivery/fixtures.js';
import {
  closeTestDb,
  markHealthy,
  resetDb,
  squareGeoJson,
  TEST_DEPARTMENT_ID,
  testDefinition,
} from '../helpers/context.js';
import { caller, type Harness, harness, isoAgo, submissionCount } from './helpers.js';

let h: Harness | undefined;
beforeEach(() => resetDb());
afterEach(async () => {
  await h?.app.close();
  h = undefined;
});
afterAll(() => closeTestDb());

/** Department A (the test department, west) and B ('east'), side by side, each on its own Core. */
function departments(a: CoreClient, b: CoreClient) {
  return new DepartmentRegistry([
    {
      id: TEST_DEPARTMENT_ID,
      definition: testDefinition({
        coreBaseUrl: 'https://core-a.example',
        geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(3, 5, 0.125) },
      }),
      core: a,
    },
    {
      id: 'east',
      definition: testDefinition({
        id: 'east',
        coreBaseUrl: 'https://core-b.example',
        geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(3.125, 5, 0.125) },
      }),
      core: b,
    },
  ]);
}

async function twoDepartments(a: CoreClient, b: CoreClient, limits = {}) {
  h = await harness({ departments: departments(a, b), limits });
  await markHealthy(h.ctx, 'east');
  return h;
}

const inA = (h: Harness) => ({
  location: { lat: 5.05, lon: 3.05, capturedAt: isoAgo(h.ctx, 1000), source: 'gps' },
});
const inB = (h: Harness) => ({
  location: { lat: 5.05, lon: 3.2, capturedAt: isoAgo(h.ctx, 1000), source: 'gps' },
});

it('a 401 from A’s Core pauses A only: A’s callers get 503, B keeps delivering', async () => {
  const a = scriptedCore({ kind: 'auth', httpStatus: 401 });
  const b = scriptedCore(ok('b-call'));
  const h = await twoDepartments(a, b);

  // The SOS whose inline attempt got the 401: saved, marked failed, answered 503.
  const first = await (await caller(h)).send(inA(h));
  expect(first.status).toBe(503);
  expect((await getDepartmentState(h.ctx.db, TEST_DEPARTMENT_ID)).lifecycle).toBe('paused');
  expect((await getDepartmentState(h.ctx.db, 'east')).lifecycle).toBe('active');
  expect(await submissionCount(h)).toBe(1);

  // The next SOS routed to A: 503 before anything is saved or sent.
  const next = await (await caller(h)).send(inA(h));
  expect(next.status).toBe(503);
  expect(next.body.error.code).toBe('unavailable');
  expect(await submissionCount(h)).toBe(1);
  expect(a.calls).toHaveLength(1);

  // B is untouched.
  const res = await (await caller(h)).send(inB(h));
  expect(res.status).toBe(201);
  expect(await getSubmission(h.ctx.db, res.body.receiptId)).toMatchObject({
    department_id: 'east',
    status: 'received',
    core_call_id: 'b-call',
  });
  expect(b.calls).toHaveLength(1);
});

it('tripping A’s burst breaker leaves B accepting', async () => {
  const h = await twoDepartments(scriptedCore(ok('a-call')), scriptedCore(ok('b-call')), {
    intakeBreakerCount: 2,
    sosPerIpPerHour: 0,
    requestsPerIpPerMinute: 0,
  });
  for (let i = 0; i < 2; i++) expect((await (await caller(h)).send(inA(h))).status).toBe(201);

  const tripped = await (await caller(h)).send(inA(h));
  expect(tripped.status).toBe(503);
  expect(tripped.body.error.code).toBe('intake_busy');
  expect(h.ctx.alerts.alerts).toMatchObject([
    {
      severity: 'critical',
      code: ALERT_CODES.intakeBreaker,
      message: expect.stringContaining(TEST_DEPARTMENT_ID),
    },
  ]);

  for (let i = 0; i < 2; i++) expect((await (await caller(h)).send(inB(h))).status).toBe(201);
  // B has its own count, and trips on its own.
  expect((await (await caller(h)).send(inB(h))).status).toBe(503);
});
