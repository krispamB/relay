import { sql, type Updateable } from 'kysely';
import { inject } from 'vitest';
import { RecordingAlerter } from '../../src/alerts.js';
import { FakeClock } from '../../src/clock.js';
import {
  type Config,
  DEFAULT_CORE_HOST_MAX_IN_FLIGHT,
  DEFAULT_FALLBACK_EMERGENCY_PHONE,
  DEFAULT_LIMITS,
  DEFAULT_MAX_MARGIN_M,
  DEFAULT_SOS_NATURE_TEXT,
} from '../../src/config.js';
import type { AppContext } from '../../src/context.js';
import type { CoreClient } from '../../src/core/types.js';
import { createDb, type Db } from '../../src/db/index.js';
import type { DepartmentStateTable } from '../../src/db/types.js';
import { type DepartmentDefinition, parseDepartments } from '../../src/departments/definitions.js';
import type { Grid3ReferenceLayer } from '../../src/departments/grid3.js';
import { DepartmentRegistry } from '../../src/departments/registry.js';
import { syncDepartments } from '../../src/departments/sync.js';
import { type Intakes, parseIntakes } from '../../src/intakes.js';
import { silentLogger } from '../../src/logger.js';
import { NoopMetrics } from '../../src/metrics.js';

export const TEST_INTAKE_CODE = 'TEST-DEPT';
export const DEMO_INTAKE_CODE = 'DEMO-DEPT';

/** The one department of a test context. resetDb gives it an active department_state row. */
export const TEST_DEPARTMENT_ID = 'test-dept';
export const TEST_API_KEY_ENV = 'TEST_DEPT_API_KEY';
export const TEST_API_KEY = `rgk_testtest_${'s'.repeat(43)}`;

/** A small synthetic square, about 11 km a side. */
export function squareGeoJson(lon: number, lat: number, size = 0.1) {
  return {
    type: 'Polygon' as const,
    coordinates: [
      [
        [lon, lat],
        [lon + size, lat],
        [lon + size, lat + size],
        [lon, lat + size],
        [lon, lat],
      ],
    ],
  };
}

/** Synthetic states, including a state with no department and a shared LA/BY border. */
export const testGrid3Layer: Grid3ReferenceLayer = {
  datasetVersion: 'test-v1',
  sourceSha256: '0'.repeat(64),
  states: [
    { code: 'BY', name: 'Test Bayelsa', geometry: squareGeoJson(7, 2, 1) },
    { code: 'FC', name: 'Test FCT', geometry: squareGeoJson(4, 8, 1) },
    { code: 'LA', name: 'Test Lagos', geometry: squareGeoJson(1, 2, 6) },
  ],
};

/** A definition as departments.json would hold it, geometry inline. */
export function testDefinitionInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: TEST_DEPARTMENT_ID,
    displayName: 'Test Fire Service',
    emergencyPhone: '112',
    coreBaseUrl: 'http://127.0.0.1:1',
    apiKeyEnv: TEST_API_KEY_ENV,
    apiKeyExpiresOn: '2028-01-01',
    callTypeName: 'Public SOS',
    priorityId: 3,
    geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(6.0, 4.5) },
    ...overrides,
  };
}

export function testDefinition(overrides: Record<string, unknown> = {}): DepartmentDefinition {
  return parseDepartments([testDefinitionInput(overrides)])[0]!;
}

/** The test department, served by `core`. */
export function testDepartments(
  core: CoreClient = unusedCore(),
  definition: DepartmentDefinition = testDefinition({
    geometry: { withinGrid3State: 'LA', geojson: squareGeoJson(3.25, 6.5, 0.25) },
  }),
): DepartmentRegistry {
  return new DepartmentRegistry([{ id: definition.id, definition, core }]);
}

export function testIntakes(): Intakes {
  return parseIntakes([
    {
      code: TEST_INTAKE_CODE,
      displayName: 'Test Fire Service',
      emergencyPhone: '112',
      natures: [
        { id: 'medical', label: 'Medical emergency' },
        { id: 'fire', label: 'Fire' },
      ],
    },
    {
      code: DEMO_INTAKE_CODE,
      displayName: 'Demo Department',
      emergencyPhone: '000-DEMO',
      natures: [{ id: 'medical', label: 'Medical emergency' }],
      demo: true,
    },
  ]);
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    databaseUrl: inject('databaseUrl'),
    runJobs: false,
    logLevel: 'silent',
    clientIpHeader: 'x-real-ip',
    departmentsFile: '(test)',
    maxMarginM: DEFAULT_MAX_MARGIN_M,
    fallbackEmergencyPhone: DEFAULT_FALLBACK_EMERGENCY_PHONE,
    coreHostMaxInFlight: DEFAULT_CORE_HOST_MAX_IN_FLIGHT,
    intakesFile: '(test)',
    intakesJson: undefined,
    phoneHashSecret: 'phone-hash-secret-for-tests-01234567890',
    adminToken: 'admin-token-for-tests-0123456789abcdef',
    auth: { tokenSecret: 'auth-token-secret-for-tests-0123456789ab' },
    sosNatureText: DEFAULT_SOS_NATURE_TEXT,
    recordingsPerSos: 1,
    alertWebhookUrl: undefined,
    demoDispatchAfterS: 30,
    demoCloseAfterS: 90,
    unitPollIntervalS: 10,
    limits: { ...DEFAULT_LIMITS },
    ...overrides,
  };
}

/** A Core client that fails the test if anything calls it. Override the methods a test needs. */
export function unusedCore(): CoreClient {
  const fail = (name: string) => async (): Promise<never> => {
    throw new Error(`Core client method ${name} was called unexpectedly`);
  };
  return {
    saveCall: fail('saveCall'),
    getCall: fail('getCall'),
    getPendingCalls: fail('getPendingCalls'),
    getCallTypes: fail('getCallTypes'),
    getCallPriorities: fail('getCallPriorities'),
    getFieldPolicy: fail('getFieldPolicy'),
    saveCallFile: fail('saveCallFile'),
    getAllUnitStatuses: fail('getAllUnitStatuses'),
  };
}

export interface TestContext extends AppContext {
  clock: FakeClock;
  alerts: RecordingAlerter;
}

let sharedDb: Db | undefined;

/** One pool per test file. */
export function testDb(): Db {
  sharedDb ??= createDb(inject('databaseUrl'), 5);
  return sharedDb;
}

export async function closeTestDb(): Promise<void> {
  await sharedDb?.destroy();
  sharedDb = undefined;
}

/** Empties every table and gives the test department a fresh, active state row. Call in beforeEach. */
export async function resetDb(db: Db = testDb()): Promise<void> {
  await sql`TRUNCATE submission_units, recordings, signin_attempts, signup_phone_attempts, signup_idempotency, refresh_tokens, token_families, users, submission_events, submissions, strikes, blocks, alert_log, department_state, department_geometries, grid3_states RESTART IDENTITY CASCADE`.execute(
    db,
  );
  await db
    .insertInto('department_state')
    .values({ department_id: TEST_DEPARTMENT_ID, lifecycle: 'active' })
    .execute();
}

/** Changes the test department's state row (pause, check results, field policy). */
export async function setTestDepartmentState(
  db: Db,
  values: Updateable<DepartmentStateTable>,
): Promise<void> {
  await db
    .updateTable('department_state')
    .set(values)
    .where('department_id', '=', TEST_DEPARTMENT_ID)
    .execute();
}

/**
 * Installs the test registry’s coverage through the same sync used at boot, then makes the
 * departments it added active, as an operator would (a new one boots inactive, PRD §18.6).
 */
export async function syncTestDepartments(ctx: Pick<AppContext, 'db' | 'departments'>): Promise<void> {
  const definitions = ctx.departments.all.map((d) => d.definition);
  const env = Object.fromEntries(definitions.map((d) => [d.apiKeyEnv, TEST_API_KEY]));
  const { created } = await syncDepartments(ctx.db, definitions, env, { referenceLayer: testGrid3Layer });
  if (created.length === 0) return;
  await ctx.db
    .updateTable('department_state')
    .set({ lifecycle: 'active' })
    .where('department_id', 'in', created)
    .execute();
}

/** Marks the startup check as passed "now", so the department is available (PRD §6.4). */
export async function markHealthy(
  ctx: Pick<AppContext, 'db' | 'clock'>,
  departmentId = TEST_DEPARTMENT_ID,
): Promise<void> {
  const now = ctx.clock.now();
  await ctx.db
    .updateTable('department_state')
    .set({ check_status: 'ok', check_at: now, check_ok_at: now })
    .where('department_id', '=', departmentId)
    .execute();
}

/**
 * A context with fakes. `core` is the test department's Core client (default: one that fails the
 * test if called); pass `departments` instead for anything else.
 */
export function createTestContext(
  overrides: Partial<AppContext> & { config?: Config; core?: CoreClient } = {},
): TestContext {
  const { core, ...rest } = overrides;
  const clock = (rest.clock as FakeClock | undefined) ?? new FakeClock();
  const alerts = (rest.alerts as RecordingAlerter | undefined) ?? new RecordingAlerter();
  return {
    config: testConfig(),
    db: testDb(),
    log: silentLogger(),
    intakes: testIntakes(),
    departments: testDepartments(core),
    metrics: new NoopMetrics(),
    ...rest,
    clock,
    alerts,
  };
}

/** Swaps the test department's Core client. */
export function setTestCore(ctx: AppContext, core: CoreClient, definition?: DepartmentDefinition): void {
  ctx.departments = testDepartments(core, definition ?? ctx.departments.get(TEST_DEPARTMENT_ID)?.definition);
}
