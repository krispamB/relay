import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type RunningMockCore, startMockCore } from '../../mock-core/server.js';
import { ALERT_CODES } from '../../src/alerts.js';
import { DAY, HOUR, MINUTE, SECOND } from '../../src/clock.js';
import type { AppContext } from '../../src/context.js';
import { createCoreClient } from '../../src/core/client.js';
import type { CoreClient } from '../../src/core/types.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import {
  getDepartmentState,
  pauseDelivery,
  resumeDelivery,
  unavailableReason,
} from '../../src/departments/state.js';
import { buildJobs } from '../../src/jobs/index.js';
import {
  checkKeyExpiry,
  createPolicyChecker,
  keyExpiryStage,
  retryDelayMs,
  runPolicyCheck,
} from '../../src/jobs/policyChecker.js';
import {
  closeTestDb,
  createTestContext,
  markHealthy,
  resetDb,
  setTestCore,
  TEST_DEPARTMENT_ID,
  testDefinition,
  unusedCore,
} from '../helpers/context.js';
import { mockContext } from './fixtures.js';

let mock: RunningMockCore;

beforeAll(async () => {
  // As mock-core/main.ts seeds it: createMockCore itself starts with no call types or priorities.
  mock = await startMockCore({ callTypes: ['Public SOS'], priorities: [{ Id: 3, Name: 'High' }] });
});
afterAll(async () => {
  await mock.close();
  await closeTestDb();
});
beforeEach(async () => {
  await resetDb();
  mock.control.reset();
});

/** A context against the mock, with the test department's definition changed by `definition`. */
function ctxWith(definition: Record<string, unknown> = {}) {
  return mockContext(mock, undefined, definition);
}

const coreRequests = () => mock.control.requests().length;

/** The test department as the context serves it now. */
const only = (ctx: AppContext) => ctx.departments.get(TEST_DEPARTMENT_ID)!;
const check = (ctx: AppContext) => runPolicyCheck(ctx, only(ctx));
const expiry = (ctx: AppContext) => checkKeyExpiry(ctx, only(ctx));
const checkerFor = (ctx: AppContext) => createPolicyChecker(ctx, only(ctx));

describe('policy check (PRD §13.2, §13.3; integration.md §6, §7)', () => {
  it('healthy: records ok, available, nothing required, no alert', async () => {
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('ok');
    const s = await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID);
    expect(s).toMatchObject({
      check_status: 'ok',
      check_detail: null,
      required_location: false,
      required_address: false,
      required_name: false,
    });
    expect(s.check_ok_at).toEqual(ctx.clock.now());
    expect(unavailableReason(s, ctx.clock.now())).toBeUndefined();
    expect(ctx.alerts.alerts).toEqual([]);
    expect(mock.control.requests().map((r) => r.endpoint)).toEqual([
      'CallTypes/GetAllCallTypes',
      'CallPriorities/GetAllCallPriorites',
      'Calls/GetNewCallFieldPolicy',
    ]);
  });

  it('a call type name that differs only in case is a mismatch', async () => {
    const ctx = ctxWith({ callTypeName: 'public sos' });
    expect(await check(ctx)).toBe('unhealthy');
    const s = await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID);
    expect(s.check_status).toBe('unhealthy');
    expect(s.check_detail).toContain('public sos');
    expect(unavailableReason(s, ctx.clock.now())).toBe('unhealthy');
    expect(ctx.alerts.alerts).toMatchObject([{ severity: 'critical', code: ALERT_CODES.referenceMismatch }]);
  });

  it('"No Type" never satisfies the call type check', async () => {
    const ctx = ctxWith({ callTypeName: 'No Type' });
    expect(await check(ctx)).toBe('unhealthy');
  });

  it('a deleted priority is a mismatch', async () => {
    mock.control.setPriorities([{ Id: 3, Name: 'High', IsDeleted: true }]);
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('unhealthy');
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).check_detail).toContain('deleted');
    expect(ctx.alerts.codes()).toEqual([ALERT_CODES.referenceMismatch]);
  });

  it('a missing priority is a mismatch', async () => {
    mock.control.setPriorities([{ Id: 4, Name: 'Low' }]);
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('unhealthy');
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).check_detail).toContain(
      'priority 3 not found',
    );
    expect(ctx.alerts.codes()).toEqual([ALERT_CODES.referenceMismatch]);
  });

  it('no priorities at all (not_found) is a mismatch', async () => {
    mock.control.setPriorities([]);
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('unhealthy');
  });

  it.each(['what3words', 'incidentId', 'destinationPoi'])(
    'a required %s cannot be met: unhealthy with a critical alert',
    async (key) => {
      mock.control.setFieldPolicy([{ Key: key, Required: true }]);
      const ctx = ctxWith();
      expect(await check(ctx)).toBe('unhealthy');
      const s = await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID);
      expect(s.check_detail).toContain(key);
      expect(unavailableReason(s, ctx.clock.now())).toBe('unhealthy');
      expect(ctx.alerts.alerts).toMatchObject([{ severity: 'critical', code: ALERT_CODES.policyUnmeetable }]);
      expect(ctx.alerts.alerts[0]!.message).toContain(key);
    },
  );

  it('a key that is visible but not required does not matter', async () => {
    mock.control.setFieldPolicy([{ Key: 'incidentId', Visible: true, Required: false }]);
    expect(await check(ctxWith())).toBe('ok');
  });

  it.each([
    ['geolocation', { required_location: true, required_address: false, required_name: false }],
    ['address', { required_location: false, required_address: true, required_name: false }],
    ['contactName', { required_location: false, required_address: false, required_name: true }],
  ] as const)('a required %s sets its flag and stays healthy', async (key, flags) => {
    mock.control.setFieldPolicy([{ Key: key, Required: true }]);
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('ok');
    expect(await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).toMatchObject({
      check_status: 'ok',
      ...flags,
    });
  });

  it('keys that are always met or not enforced keep it healthy', async () => {
    mock.control.setFieldPolicy(
      ['note', 'externalId', 'referenceId', 'contactInfo', 'dispatchOn', 'protocols', 'linkedCall'].map(
        (Key) => ({
          Key,
          Required: true,
        }),
      ),
    );
    expect(await check(ctxWith())).toBe('ok');
  });

  it('a flag clears again when the policy no longer requires it', async () => {
    mock.control.setFieldPolicy([{ Key: 'geolocation', Required: true }]);
    const ctx = ctxWith();
    await check(ctx);
    mock.control.setFieldPolicy([]);
    await check(ctx);
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).required_location).toBe(false);
  });

  it('a 401 pauses delivery with one critical alert, after a single request', async () => {
    mock.control.setApiKey(`rgk_Other123_${'o'.repeat(43)}`);
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('auth');
    const s = await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID);
    expect(s.lifecycle).toBe('paused');
    expect(s.paused_reason).toContain('401');
    expect(s.check_at).toBeNull();
    expect(coreRequests()).toBe(1);
    expect(ctx.alerts.alerts).toMatchObject([{ severity: 'critical', code: ALERT_CODES.deliveryPaused }]);

    // Paused: nothing is checked, no request is sent.
    expect(await check(ctx)).toBe('paused');
    expect(coreRequests()).toBe(1);
    expect(ctx.alerts.alerts).toHaveLength(1);
  });

  it('a 403 (missing scope) pauses too', async () => {
    mock.control.setScopes(['calls.create', 'calls.read']);
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('auth');
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).paused_reason).toContain('403');
  });

  it('Core unreachable records nothing, so availability lapses 24 hours after the last good check', async () => {
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('ok');
    const okAt = ctx.clock.now();

    mock.control.injectFault('*', { status: 503 }, 1000);
    ctx.clock.advance(HOUR);
    expect(await check(ctx)).toBe('unreachable');
    let s = await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID);
    expect(s.check_at).toEqual(okAt);
    expect(s.lifecycle).toBe('active');
    expect(ctx.alerts.alerts).toEqual([]);

    ctx.clock.set(new Date(okAt.getTime() + DAY));
    expect(await check(ctx)).toBe('unreachable');
    expect(
      unavailableReason(await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID), ctx.clock.now()),
    ).toBeUndefined();
    ctx.clock.advance(SECOND);
    expect(unavailableReason(await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID), ctx.clock.now())).toBe(
      'unverified',
    );

    mock.control.clearFaults();
    expect(await check(ctx)).toBe('ok');
    s = await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID);
    expect(unavailableReason(s, ctx.clock.now())).toBeUndefined();
  });

  it('recovers from unhealthy on the next good check', async () => {
    mock.control.setFieldPolicy([{ Key: 'what3words', Required: true }]);
    const ctx = ctxWith();
    expect(await check(ctx)).toBe('unhealthy');
    mock.control.setFieldPolicy([]);
    ctx.clock.advance(HOUR);
    expect(await check(ctx)).toBe('ok');
    const s = await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID);
    expect(s).toMatchObject({ check_status: 'ok', check_detail: null });
    expect(unavailableReason(s, ctx.clock.now())).toBeUndefined();
  });

  it('a network failure (connection refused) is "unreachable"', async () => {
    const ctx = mockContext(mock);
    const dead = { ...ctx };
    setTestCore(
      dead,
      createCoreClient(
        { apiBase: 'http://127.0.0.1:1', apiKey: 'rgk_x' },
        { log: ctx.log, metrics: ctx.metrics },
      ),
    );
    expect(await check(dead)).toBe('unreachable');
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).check_status).toBe('unknown');
  });
});

describe('policy checker job', () => {
  it('checks at start, then hourly after a completed check', async () => {
    const ctx = ctxWith();
    const job = checkerFor(ctx);
    expect(job.name).toBe(`policy-checker:${TEST_DEPARTMENT_ID}`);
    await job.run();
    expect(mock.control.requests({ endpoint: 'CallTypes/GetAllCallTypes' })).toHaveLength(1);
    for (let i = 0; i < 119; i++) {
      ctx.clock.advance(30 * SECOND);
      await job.run();
    }
    expect(mock.control.requests({ endpoint: 'CallTypes/GetAllCallTypes' })).toHaveLength(1);
    ctx.clock.advance(30 * SECOND);
    await job.run();
    expect(mock.control.requests({ endpoint: 'CallTypes/GetAllCallTypes' })).toHaveLength(2);
  });

  it('retries an unreachable Core with backoff: 1, 2, 4, 8, then every 15 minutes', async () => {
    expect([1, 2, 3, 4, 5, 6, 50].map((n) => retryDelayMs(n) / MINUTE)).toEqual([1, 2, 4, 8, 15, 15, 15]);

    mock.control.injectFault('CallTypes/GetAllCallTypes', { status: 503 }, 1000);
    const ctx = ctxWith();
    const job = checkerFor(ctx);
    const attemptsAt: number[] = [];
    for (let s = 0; s <= 60 * 60; s += 30) {
      if (s > 0) ctx.clock.advance(30 * SECOND);
      const before = mock.control.requests().length;
      await job.run();
      if (mock.control.requests().length > before) attemptsAt.push(s / 60);
    }
    expect(attemptsAt).toEqual([0, 1, 3, 7, 15, 30, 45, 60]);
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).check_status).toBe('unknown');
  });

  it('does nothing while paused, and checks as soon as delivery is resumed', async () => {
    const ctx = ctxWith();
    await pauseDelivery(ctx.db, TEST_DEPARTMENT_ID, ctx.clock.now(), 'test');
    const job = checkerFor(ctx);
    for (let i = 0; i < 5; i++) {
      await job.run();
      ctx.clock.advance(30 * SECOND);
    }
    expect(coreRequests()).toBe(0);
    await resumeDelivery(ctx.db, TEST_DEPARTMENT_ID);
    await job.run();
    expect(coreRequests()).toBe(3);
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).check_status).toBe('ok');
  });

  it('never throws, even when the Core client or the database does', async () => {
    const ctx = ctxWith();
    const throwing: CoreClient = {
      ...unusedCore(),
      getCallTypes: async () => {
        throw new Error('boom');
      },
    };
    setTestCore(ctx, throwing);
    const job = checkerFor(ctx);
    await expect(job.run()).resolves.toBeUndefined();

    const broken = { ...ctx, db: { ...ctx.db } as typeof ctx.db };
    (broken.db as unknown as { selectFrom: () => never }).selectFrom = () => {
      throw new Error('db down');
    };
    (broken.db as unknown as { insertInto: () => never }).insertInto = () => {
      throw new Error('db down');
    };
    await expect(createPolicyChecker(broken, only(broken)).run()).resolves.toBeUndefined();
  });
});

describe('key expiry warnings (PRD §11.2)', () => {
  // The test clock starts at 2026-11-17T12:00:00Z.
  it('classifies the stages', () => {
    const now = new Date('2026-11-17T12:00:00Z');
    expect(keyExpiryStage('2026-12-18', now)).toBeUndefined();
    expect(keyExpiryStage('2026-12-17', now)).toBe('within_30_days');
    expect(keyExpiryStage('2026-11-24', now)).toBe('within_7_days');
    expect(keyExpiryStage('2026-11-17', now)).toBe('expired');
  });

  it('no warning while the key has more than 30 days left', async () => {
    const ctx = ctxWith({ apiKeyExpiresOn: '2027-06-01' });
    expect(await expiry(ctx)).toBeUndefined();
    expect(ctx.alerts.alerts).toEqual([]);
  });

  it('warns within 30 days, at most once a day even though the job runs every hour', async () => {
    const ctx = ctxWith({ apiKeyExpiresOn: '2026-12-17' });
    const job = checkerFor(ctx);
    for (let h = 0; h < 24; h++) {
      await job.run();
      ctx.clock.advance(HOUR);
    }
    const warnings = ctx.alerts.alerts.filter((a) => a.code === ALERT_CODES.keyExpiring);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ severity: 'warning' });
    expect(warnings[0]!.message).toContain('2026-12-17');
    await job.run();
    expect(ctx.alerts.alerts.filter((a) => a.code === ALERT_CODES.keyExpiring)).toHaveLength(2);
  });

  it('warns again at once when the 7-day mark is reached, and when the key has expired', async () => {
    const ctx = ctxWith({ apiKeyExpiresOn: '2026-12-17' });
    expect(await expiry(ctx)).toBe('within_30_days');
    ctx.clock.set('2026-12-10T00:00:00Z');
    expect(await expiry(ctx)).toBe('within_7_days');
    ctx.clock.advance(HOUR);
    expect(await expiry(ctx)).toBe('within_7_days');
    ctx.clock.set('2026-12-17T00:00:00Z');
    expect(await expiry(ctx)).toBe('expired');
    ctx.clock.advance(12 * HOUR);
    await expiry(ctx);
    const warnings = ctx.alerts.alerts.filter((a) => a.code === ALERT_CODES.keyExpiring);
    expect(warnings).toHaveLength(3);
    expect(warnings[1]!.message).toContain('in 7 days');
    expect(warnings[2]!.message).toContain('expired');
  });

  it('still warns while delivery is paused', async () => {
    const ctx = ctxWith({ apiKeyExpiresOn: '2026-11-01' });
    await pauseDelivery(ctx.db, TEST_DEPARTMENT_ID, ctx.clock.now(), 'Core returned 401');
    await checkerFor(ctx).run();
    expect(ctx.alerts.codes()).toEqual([ALERT_CODES.keyExpiring]);
    expect(coreRequests()).toBe(0);
  });
});

describe('per department (PRD §18.6)', () => {
  /** A Core client that answers the three checks, counting the requests it gets. */
  function checkingCore(answers: { callTypes?: string[]; auth?: boolean } = {}) {
    const core: CoreClient & { requests: number } = {
      ...unusedCore(),
      requests: 0,
      getCallTypes: async () => {
        core.requests++;
        return answers.auth
          ? { kind: 'auth', httpStatus: 401 }
          : { kind: 'ok', data: { names: answers.callTypes ?? ['Public SOS'] } };
      },
      getCallPriorities: async () => {
        core.requests++;
        return { kind: 'ok', data: { priorities: [{ id: 3, isDeleted: false }] } };
      },
      getFieldPolicy: async () => {
        core.requests++;
        return { kind: 'ok', data: { requiredKeys: [] } };
      },
    };
    return core;
  }

  const member = (id: string, core: CoreClient, definition: Record<string, unknown> = {}) => ({
    id,
    definition: testDefinition({ id, ...definition }),
    core,
  });

  /** The test department plus 'dept-b', both with a good check recorded just now. */
  async function twoDepartments(
    a: CoreClient,
    b: CoreClient,
    opts: { b?: Record<string, unknown>; bLifecycle?: 'active' | 'inactive' } = {},
  ) {
    const ctx = createTestContext({
      departments: new DepartmentRegistry([member(TEST_DEPARTMENT_ID, a), member('dept-b', b, opts.b)]),
    });
    await ctx.db
      .insertInto('department_state')
      .values({ department_id: 'dept-b', lifecycle: opts.bLifecycle ?? 'active' })
      .execute();
    await markHealthy(ctx);
    if (opts.bLifecycle !== 'inactive') await markHealthy(ctx, 'dept-b');
    return ctx;
  }

  const checkers = (ctx: AppContext) => ctx.departments.all.map((d) => createPolicyChecker(ctx, d));
  const reasonOf = async (ctx: AppContext, id: string) =>
    unavailableReason(await getDepartmentState(ctx.db, id), ctx.clock.now());

  it('buildJobs runs one checker for each department', () => {
    const ctx = createTestContext({
      departments: new DepartmentRegistry([
        member(TEST_DEPARTMENT_ID, unusedCore()),
        member('dept-b', unusedCore()),
      ]),
    });
    expect(buildJobs(ctx).map((j) => j.name)).toEqual(
      expect.arrayContaining([`policy-checker:${TEST_DEPARTMENT_ID}`, 'policy-checker:dept-b']),
    );
  });

  it('a failing hourly check makes only that department unavailable', async () => {
    const types = ['Public SOS'];
    const b = checkingCore({ callTypes: types });
    const ctx = await twoDepartments(checkingCore(), b);
    const jobs = checkers(ctx);
    for (const job of jobs) await job.run();
    expect(await reasonOf(ctx, 'dept-b')).toBeUndefined();

    types.splice(0, 1, 'Renamed');
    ctx.clock.advance(HOUR);
    for (const job of jobs) await job.run();
    expect(await reasonOf(ctx, TEST_DEPARTMENT_ID)).toBeUndefined();
    expect(await reasonOf(ctx, 'dept-b')).toBe('unhealthy');
    expect(ctx.alerts.alerts).toMatchObject([{ severity: 'critical', code: ALERT_CODES.referenceMismatch }]);
    expect(ctx.alerts.alerts[0]!.message).toContain('dept-b');
  });

  it('a 401 pauses only that department, and the others are still checked', async () => {
    const a = checkingCore({ auth: true });
    const b = checkingCore();
    const ctx = await twoDepartments(a, b);
    for (const job of checkers(ctx)) await job.run();
    expect((await getDepartmentState(ctx.db, TEST_DEPARTMENT_ID)).lifecycle).toBe('paused');
    expect((await getDepartmentState(ctx.db, 'dept-b')).lifecycle).toBe('active');
    expect(await reasonOf(ctx, 'dept-b')).toBeUndefined();
    expect([a.requests, b.requests]).toEqual([1, 3]);
    expect(ctx.alerts.alerts[0]!.message).toContain(TEST_DEPARTMENT_ID);
  });

  it('a check that cannot finish does not hold up another department’s', async () => {
    const hanging: CoreClient = { ...unusedCore(), getCallTypes: () => new Promise(() => {}) };
    const b = checkingCore();
    const ctx = await twoDepartments(hanging, b);
    const [slow, fast] = checkers(ctx);
    void slow!.run();
    await fast!.run();
    expect(b.requests).toBe(3);
  });

  it('checks an inactive department without alerting, and never activates it', async () => {
    const b = checkingCore({ callTypes: [] });
    const ctx = await twoDepartments(checkingCore(), b, { bLifecycle: 'inactive' });
    expect(await runPolicyCheck(ctx, ctx.departments.get('dept-b')!)).toBe('unhealthy');
    expect(await getDepartmentState(ctx.db, 'dept-b')).toMatchObject({
      lifecycle: 'inactive',
      check_status: 'unhealthy',
      check_detail: expect.stringContaining('call type'),
    });
    expect(ctx.alerts.alerts).toEqual([]);
  });

  it('a refused key on an inactive department is recorded and retried hourly, not every tick', async () => {
    const b = checkingCore({ auth: true });
    const ctx = await twoDepartments(checkingCore(), b, { bLifecycle: 'inactive' });
    const job = createPolicyChecker(ctx, ctx.departments.get('dept-b')!);
    for (let i = 0; i < 120; i++) {
      await job.run();
      ctx.clock.advance(30 * SECOND);
    }
    // One request an hour: repeated unrecognised keys can trip Core's lockout (integration.md §2.4).
    expect(b.requests).toBe(1);
    await job.run();
    expect(b.requests).toBe(2);
    expect(await getDepartmentState(ctx.db, 'dept-b')).toMatchObject({
      lifecycle: 'inactive',
      paused_reason: null,
      check_status: 'unhealthy',
      check_detail: expect.stringContaining('401'),
    });
    expect(ctx.alerts.alerts).toEqual([]);
  });

  it('an expired key makes that department unavailable with a critical alert', async () => {
    const ctx = await twoDepartments(checkingCore(), checkingCore(), {
      b: { apiKeyExpiresOn: '2026-11-17' },
    });
    for (const job of checkers(ctx)) await job.run();
    expect(await reasonOf(ctx, TEST_DEPARTMENT_ID)).toBeUndefined();
    expect(await reasonOf(ctx, 'dept-b')).toBe('unhealthy');
    expect((await getDepartmentState(ctx.db, 'dept-b')).check_detail).toContain('2026-11-17');
    const critical = ctx.alerts.alerts.filter((a) => a.severity === 'critical');
    expect(critical).toMatchObject([{ code: ALERT_CODES.keyExpired }]);
    expect(critical[0]!.message).toContain('dept-b');
  });

  it('warns about each department’s expiring key, once a day each', async () => {
    const expiring = { apiKeyExpiresOn: '2026-12-17' };
    const ctx = createTestContext({
      departments: new DepartmentRegistry([
        member(TEST_DEPARTMENT_ID, unusedCore(), expiring),
        member('dept-b', unusedCore(), expiring),
      ]),
    });
    for (let pass = 0; pass < 2; pass++) {
      for (const d of ctx.departments.all) await checkKeyExpiry(ctx, d);
      ctx.clock.advance(HOUR);
    }
    const warnings = ctx.alerts.alerts.filter((a) => a.code === ALERT_CODES.keyExpiring);
    expect(warnings.map((a) => a.message)).toEqual([
      expect.stringContaining(TEST_DEPARTMENT_ID),
      expect.stringContaining('dept-b'),
    ]);
    // The relay keeps its own daily memory, so the webhook's per-code window must not drop the second.
    expect(warnings.every((a) => a.always === true)).toBe(true);
  });
});
