/**
 * Per-department delivery (sos-relay-PRD.md §18.6, issue #11): one Core call at a time per
 * department, a cap per Core host, and a 401 that pauses only its own department.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CoreClient } from '../../src/core/types.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import { getDepartmentState } from '../../src/departments/state.js';
import { createDeliveryWorker, runDeliveryPass } from '../../src/jobs/deliveryWorker.js';
import {
  closeTestDb,
  createTestContext,
  resetDb,
  TEST_DEPARTMENT_ID,
  type TestContext,
  testConfig,
  testDb,
  testDefinition,
} from '../helpers/context.js';
import { getSubmission, insertSubmission, ok, type SaveResult, scriptedCore } from './fixtures.js';

/** Gates and workers of the running test: released and drained even when it fails. */
const cleanup: (() => Promise<void> | void)[] = [];
beforeEach(() => resetDb());
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});
afterAll(() => closeTestDb());

/** Counts saveCalls in flight across every Core made from it; each call waits for release(). */
function gate() {
  let inFlight = 0;
  let max = 0;
  const waiting: (() => void)[] = [];
  const calls: string[] = [];
  const g = {
    get inFlight() {
      return inFlight;
    },
    get max() {
      return max;
    },
    calls,
    /** Lets every waiting call finish, and every later call finish at once. */
    open: false,
    release() {
      g.open = true;
      for (const w of waiting.splice(0)) w();
    },
    core(result: SaveResult = ok()): CoreClient {
      return {
        ...scriptedCore(),
        async saveCall(_input, submissionId) {
          calls.push(submissionId);
          inFlight++;
          max = Math.max(max, inFlight);
          if (!g.open) await new Promise<void>((r) => waiting.push(r));
          inFlight--;
          return result;
        },
      };
    },
  };
  cleanup.push(() => g.release());
  return g;
}

function worker(ctx: TestContext) {
  const job = createDeliveryWorker(ctx);
  cleanup.push(async () => {
    await job.drain?.();
  });
  return job;
}

async function addDepartmentState(id: string): Promise<void> {
  await testDb().insertInto('department_state').values({ department_id: id, lifecycle: 'active' }).execute();
}

function registry(...departments: { id: string; base: string; core: CoreClient }[]): DepartmentRegistry {
  return new DepartmentRegistry(
    departments.map(({ id, base, core }) => ({
      id,
      definition: testDefinition({ id, coreBaseUrl: base }),
      core,
    })),
  );
}

async function queued(ctx: TestContext, departmentId: string, n = 1): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    ids.push(
      await insertSubmission(ctx.db, new Date(ctx.clock.now().getTime() - 10_000 + i), {
        department_id: departmentId,
      }),
    );
  }
  return ids;
}

const waitFor = (fn: () => Promise<void> | void) => vi.waitFor(fn, { timeout: 5000, interval: 20 });

describe('per-department delivery', () => {
  it('a slow Core holds up only its own department', async () => {
    const slow = gate();
    const fast = scriptedCore(ok('b-call'));
    await addDepartmentState('dept-b');
    const ctx = createTestContext({
      departments: registry(
        { id: TEST_DEPARTMENT_ID, base: 'https://core-a.example', core: slow.core() },
        { id: 'dept-b', base: 'https://core-b.example', core: fast },
      ),
    });
    const [a1] = await queued(ctx, TEST_DEPARTMENT_ID, 2);
    const [b1] = await queued(ctx, 'dept-b');
    const job = worker(ctx);

    await job.run();
    await waitFor(async () => {
      expect(slow.calls).toEqual([a1]);
      expect((await getSubmission(ctx.db, b1!)).status).toBe('received');
    });
    expect(slow.inFlight).toBe(1);

    // B's next SOS goes out on the next pass while A's first call is still open.
    const [b2] = await queued(ctx, 'dept-b');
    await job.run();
    await waitFor(async () => expect((await getSubmission(ctx.db, b2!)).status).toBe('received'));
    expect(slow.calls).toEqual([a1]);

    slow.release();
    await job.drain?.();
    expect(slow.max).toBe(1);
    expect((await getSubmission(ctx.db, a1!)).status).toBe('received');
  });

  it('makes one call at a time per department, even with two relay instances', async () => {
    const g = gate();
    const ctx = createTestContext({ core: g.core() });
    await queued(ctx, TEST_DEPARTMENT_ID, 3);
    const one = worker(ctx);
    const two = worker(ctx);

    await one.run();
    await waitFor(() => expect(g.inFlight).toBe(1));
    await two.run();
    // The second instance found the department busy and sent nothing.
    await new Promise((r) => setTimeout(r, 100));
    expect(g.calls).toHaveLength(1);

    g.release();
    await one.drain?.();
    await two.drain?.();
    expect(g.max).toBe(1);
  });

  it('never exceeds the per-host cap for departments sharing a Core, across instances', async () => {
    const g = gate();
    for (const id of ['dept-b', 'dept-c']) await addDepartmentState(id);
    const ctx = createTestContext({
      config: testConfig({ coreHostMaxInFlight: 2 }),
      departments: registry(
        { id: TEST_DEPARTMENT_ID, base: 'https://shared.example/a', core: g.core() },
        { id: 'dept-b', base: 'https://shared.example/b', core: g.core() },
        { id: 'dept-c', base: 'https://shared.example:443/c', core: g.core() },
      ),
    });
    for (const id of [TEST_DEPARTMENT_ID, 'dept-b', 'dept-c']) await queued(ctx, id, 2);
    const one = worker(ctx);
    const two = worker(ctx);

    await one.run();
    await two.run();
    await waitFor(() => expect(g.inFlight).toBe(2));
    await new Promise((r) => setTimeout(r, 100));
    expect(g.inFlight).toBe(2);

    // Every row still goes out in later passes once the host has room.
    g.release();
    await one.drain?.();
    await two.drain?.();
    for (let i = 0; i < 6 && g.calls.length < 6; i++) await runDeliveryPass(ctx);
    expect(g.calls).toHaveLength(6);
    expect(g.max).toBe(2);
  });

  it('does not count departments on another host against the cap', async () => {
    const g = gate();
    await addDepartmentState('dept-b');
    const ctx = createTestContext({
      config: testConfig({ coreHostMaxInFlight: 1 }),
      departments: registry(
        { id: TEST_DEPARTMENT_ID, base: 'https://core-a.example', core: g.core() },
        { id: 'dept-b', base: 'https://core-b.example', core: g.core() },
      ),
    });
    await queued(ctx, TEST_DEPARTMENT_ID);
    await queued(ctx, 'dept-b');
    const job = worker(ctx);
    await job.run();
    await waitFor(() => expect(g.inFlight).toBe(2));
    g.release();
    await job.drain?.();
  });

  it('a 401 from one department’s Core pauses only that department', async () => {
    const a = scriptedCore({ kind: 'auth', httpStatus: 401 });
    const b = scriptedCore(ok('b-call'));
    await addDepartmentState('dept-b');
    const ctx = createTestContext({
      departments: registry(
        { id: TEST_DEPARTMENT_ID, base: 'https://core-a.example', core: a },
        { id: 'dept-b', base: 'https://core-b.example', core: b },
      ),
    });
    const aIds = await queued(ctx, TEST_DEPARTMENT_ID, 2);
    const bIds = await queued(ctx, 'dept-b', 2);

    await runDeliveryPass(ctx);
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).lifecycle).toBe('paused');
    expect((await getDepartmentState(ctx.db, 'dept-b')).lifecycle).toBe('active');
    expect(a.calls).toHaveLength(1);
    for (const id of aIds) expect((await getSubmission(ctx.db, id)).status).toBe('queued');
    for (const id of bIds) expect((await getSubmission(ctx.db, id)).status).toBe('received');

    const later = await queued(ctx, 'dept-b');
    await runDeliveryPass(ctx);
    expect((await getSubmission(ctx.db, later[0]!)).status).toBe('received');
    expect(a.calls).toHaveLength(1);
    expect(ctx.alerts.alerts.some((x) => x.message.includes(`department ${TEST_DEPARTMENT_ID}`))).toBe(true);
  });
});
