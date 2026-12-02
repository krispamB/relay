import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SECOND } from '../../src/clock.js';
import type { CoreClient } from '../../src/core/types.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import { getDepartmentState, pauseDelivery } from '../../src/departments/state.js';
import { runStatusPollerPass } from '../../src/jobs/statusPoller.js';
import { watchSubmission } from '../../src/live/watch.js';
import { getSubmission } from '../delivery/fixtures.js';
import {
  closeTestDb,
  createTestContext,
  resetDb,
  TEST_DEPARTMENT_ID,
  type TestContext,
  testDefinition,
  unusedCore,
} from '../helpers/context.js';
import { insertSubmissionOn, insertUser } from './fixtures.js';

const OTHER_DEPARTMENT_ID = 'other-dept';
const CALL_ID = '42';

function core(unitType: string) {
  return {
    ...unusedCore(),
    getPendingCalls: vi.fn<CoreClient['getPendingCalls']>(async () => ({
      kind: 'ok',
      data: { callIds: [] },
    })),
    getCall: vi.fn<CoreClient['getCall']>(async () => ({
      kind: 'ok',
      data: { status: 'dispatched', state: 0, hoax: false, notFound: false },
    })),
    getFieldPolicy: vi.fn<CoreClient['getFieldPolicy']>(unusedCore().getFieldPolicy),
    getAllUnitStatuses: vi.fn<CoreClient['getAllUnitStatuses']>(async () => ({
      kind: 'ok',
      data: {
        units: [
          {
            unitId: '7',
            unitType,
            statusText: 'En Route',
            destinationType: 2,
            destinationId: CALL_ID,
            latitude: null,
            longitude: null,
            timestamp: null,
          },
        ],
      },
    })),
  };
}

function setup() {
  const a = core('Ambulance');
  const b = core('Engine');
  const departments = new DepartmentRegistry([
    { id: TEST_DEPARTMENT_ID, definition: testDefinition(), core: a },
    { id: OTHER_DEPARTMENT_ID, definition: testDefinition({ id: OTHER_DEPARTMENT_ID }), core: b },
  ]);
  return { ctx: createTestContext({ departments }), a, b };
}

async function sos(
  ctx: TestContext,
  departmentId: string,
  status: 'received' | 'dispatched' = 'received',
  callId = CALL_ID,
  dueOffsetMs = 0,
) {
  const now = ctx.clock.now();
  const deliveredAt = new Date(now.getTime() - 30 * SECOND);
  const userId = await insertUser(ctx.db, deliveredAt);
  return insertSubmissionOn(ctx.db, userId, deliveredAt, {
    department_id: departmentId,
    status,
    core_call_id: callId,
    delivered_at: deliveredAt,
    next_poll_at: new Date(now.getTime() + dueOffsetMs),
  });
}

beforeEach(async () => {
  const { db } = createTestContext();
  await resetDb(db);
  await db
    .insertInto('department_state')
    .values({ department_id: OTHER_DEPARTMENT_ID, lifecycle: 'active' })
    .execute();
});
afterAll(closeTestDb);

describe('per-department pollers', () => {
  it('reads status from each SOS’s Core even when both Cores use the same call id', async () => {
    const { ctx, a, b } = setup();
    const first = await sos(ctx, TEST_DEPARTMENT_ID);
    const second = await sos(ctx, OTHER_DEPARTMENT_ID);
    b.getCall.mockResolvedValueOnce({
      kind: 'ok',
      data: { status: 'closed', state: 1, hoax: false, notFound: false },
    });

    await runStatusPollerPass(ctx);

    expect(a.getPendingCalls).toHaveBeenCalledOnce();
    expect(b.getPendingCalls).toHaveBeenCalledOnce();
    expect(a.getCall.mock.calls).toEqual([[CALL_ID]]);
    expect(b.getCall.mock.calls).toEqual([[CALL_ID]]);
    expect((await getSubmission(ctx.db, first)).status).toBe('dispatched');
    expect((await getSubmission(ctx.db, second)).status).toBe('closed');
  });

  it.each(['paused', 'inactive'] as const)('keeps polling B while A is %s', async (lifecycle) => {
    const { ctx, a, b } = setup();
    await sos(ctx, TEST_DEPARTMENT_ID);
    const watched = await sos(ctx, TEST_DEPARTMENT_ID, 'dispatched');
    await watchSubmission(ctx.db, watched, ctx.clock.now());
    const second = await sos(ctx, OTHER_DEPARTMENT_ID);
    await watchSubmission(ctx.db, second, ctx.clock.now());
    if (lifecycle === 'paused') {
      await pauseDelivery(ctx.db, TEST_DEPARTMENT_ID, ctx.clock.now(), 'test pause');
    } else {
      await ctx.db
        .updateTable('department_state')
        .set({ lifecycle })
        .where('department_id', '=', TEST_DEPARTMENT_ID)
        .execute();
    }

    await runStatusPollerPass(ctx);

    expect(a.getPendingCalls).not.toHaveBeenCalled();
    expect(a.getCall).not.toHaveBeenCalled();
    expect(a.getAllUnitStatuses).not.toHaveBeenCalled();
    expect(b.getPendingCalls).toHaveBeenCalledOnce();
    expect(b.getCall).toHaveBeenCalledOnce();
    expect(b.getAllUnitStatuses).toHaveBeenCalledOnce();
    expect((await getSubmission(ctx.db, second)).status).toBe('dispatched');
  });

  it('confirms auth against B’s Core and pauses only B', async () => {
    const { ctx, a, b } = setup();
    await sos(ctx, TEST_DEPARTMENT_ID, 'dispatched');
    await sos(ctx, OTHER_DEPARTMENT_ID, 'dispatched');
    b.getCall.mockResolvedValueOnce({ kind: 'auth', httpStatus: 401 });
    b.getFieldPolicy.mockResolvedValueOnce({ kind: 'auth', httpStatus: 401 });

    await runStatusPollerPass(ctx);

    expect(a.getCall).toHaveBeenCalledOnce();
    expect(a.getFieldPolicy).not.toHaveBeenCalled();
    expect(b.getFieldPolicy).toHaveBeenCalledOnce();
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).lifecycle).toBe('active');
    expect((await getDepartmentState(ctx.db, OTHER_DEPARTMENT_ID)).lifecycle).toBe('paused');
  });

  it('claims unit polls independently and uses only the units from each SOS’s Core', async () => {
    const { ctx, a, b } = setup();
    const otherInstance = createTestContext({ departments: ctx.departments, clock: ctx.clock });
    const first = await sos(ctx, TEST_DEPARTMENT_ID, 'dispatched');
    const second = await sos(ctx, OTHER_DEPARTMENT_ID, 'dispatched');
    for (const id of [first, second]) await watchSubmission(ctx.db, id, ctx.clock.now());
    await Promise.all([runStatusPollerPass(ctx), runStatusPollerPass(otherInstance)]);

    expect(a.getAllUnitStatuses).toHaveBeenCalledOnce();
    expect(b.getAllUnitStatuses).toHaveBeenCalledOnce();
    expect(
      await ctx.db
        .selectFrom('submission_units')
        .select(['submission_id', 'unit_type'])
        .orderBy('submission_id')
        .execute(),
    ).toEqual([
      { submission_id: first, unit_type: 'Ambulance' },
      { submission_id: second, unit_type: 'Engine' },
    ]);
  });

  it('enforces the 15 s floor per call across two instances', async () => {
    const { ctx, a, b } = setup();
    const otherInstance = createTestContext({ departments: ctx.departments, clock: ctx.clock });
    const first = await sos(ctx, TEST_DEPARTMENT_ID, 'dispatched');
    const second = await sos(ctx, OTHER_DEPARTMENT_ID, 'dispatched');
    for (const id of [first, second]) await watchSubmission(ctx.db, id, ctx.clock.now());
    const tick = () => Promise.all([runStatusPollerPass(ctx), runStatusPollerPass(otherInstance)]);

    await tick();
    ctx.clock.advanceSeconds(14);
    for (const id of [first, second]) await watchSubmission(ctx.db, id, ctx.clock.now());
    await tick();
    expect(a.getCall.mock.calls).toEqual([[CALL_ID]]);
    expect(b.getCall.mock.calls).toEqual([[CALL_ID]]);

    ctx.clock.advanceSeconds(1);
    await tick();
    expect(a.getCall.mock.calls).toEqual([[CALL_ID], [CALL_ID]]);
    expect(b.getCall.mock.calls).toEqual([[CALL_ID], [CALL_ID]]);
  });

  it('starts each call’s floor when it is read, even if an earlier read was slow', async () => {
    const { ctx, a } = setup();
    const otherInstance = createTestContext({ departments: ctx.departments, clock: ctx.clock });
    await sos(ctx, TEST_DEPARTMENT_ID, 'dispatched', '41', -SECOND);
    const watched = await sos(ctx, TEST_DEPARTMENT_ID, 'dispatched');
    await watchSubmission(ctx.db, watched, ctx.clock.now());
    a.getCall.mockImplementationOnce(async () => {
      ctx.clock.advanceSeconds(14);
      return { kind: 'ok', data: { status: 'dispatched', state: 0, hoax: false, notFound: false } };
    });
    await runStatusPollerPass(ctx);
    expect(a.getCall.mock.calls).toEqual([['41'], [CALL_ID]]);

    ctx.clock.advanceSeconds(1);
    await watchSubmission(otherInstance.db, watched, ctx.clock.now());
    await runStatusPollerPass(otherInstance);
    expect(a.getCall.mock.calls).toEqual([['41'], [CALL_ID]]);

    ctx.clock.advanceSeconds(14);
    await runStatusPollerPass(otherInstance);
    expect(a.getCall.mock.calls).toEqual([['41'], [CALL_ID], [CALL_ID]]);
  });
});
