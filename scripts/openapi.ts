/**
 * Renders the public API's OpenAPI document, exactly as the relay serves it at GET /v1/openapi.json.
 *
 * The public app is built with a stand-in context: building the routes needs the configuration's
 * shape, never a database or Core. Nothing here connects anywhere.
 * Used by scripts/export-openapi.ts (writes docs/openapi.json) and by test/docs/openapi.test.ts
 * (fails when the committed file is out of date).
 */
import { NoopAlerter } from '../src/alerts.js';
import { buildPublicApp } from '../src/app.js';
import { systemClock } from '../src/clock.js';
import {
  type Config,
  DEFAULT_FALLBACK_EMERGENCY_PHONE,
  DEFAULT_LIMITS,
  DEFAULT_MAX_MARGIN_M,
  DEFAULT_SOS_NATURE_TEXT,
} from '../src/config.js';
import type { AppContext } from '../src/context.js';
import { createDb } from '../src/db/index.js';
import { DepartmentRegistry } from '../src/departments/registry.js';
import { Intakes } from '../src/intakes.js';
import { silentLogger } from '../src/logger.js';
import { NoopMetrics } from '../src/metrics.js';

export const OPENAPI_FILE = new URL('../docs/openapi.json', import.meta.url);

function standInConfig(): Config {
  return {
    nodeEnv: 'development',
    host: '127.0.0.1',
    port: 0,
    adminPort: 0,
    databaseUrl: 'postgres://127.0.0.1:1/unused',
    runJobs: false,
    logLevel: 'silent',
    clientIpHeader: undefined,
    departmentsFile: 'unused',
    maxMarginM: DEFAULT_MAX_MARGIN_M,
    coreHostMaxInFlight: 4,
    fallbackEmergencyPhone: DEFAULT_FALLBACK_EMERGENCY_PHONE,
    intakesFile: undefined,
    intakesJson: '[]',
    phoneHashSecret: 'unused',
    adminToken: 'unused',
    // The secret is never used: no token is signed here.
    auth: { tokenSecret: 'unused-while-rendering-the-openapi-document' },
    sosNatureText: DEFAULT_SOS_NATURE_TEXT,
    recordingsPerSos: 1,
    alertWebhookUrl: undefined,
    demoDispatchAfterS: 30,
    demoCloseAfterS: 90,
    unitPollIntervalS: 10,
    limits: { ...DEFAULT_LIMITS },
  };
}

/** The document as pretty-printed JSON with a trailing newline, as committed in docs/openapi.json. */
export async function renderOpenApi(): Promise<string> {
  const config = standInConfig();
  // A pool connects lazily; this one is never queried.
  const db = createDb(config.databaseUrl, 1);
  const ctx: AppContext = {
    config,
    db,
    clock: systemClock,
    log: silentLogger(),
    intakes: new Intakes([]),
    departments: new DepartmentRegistry([]),
    alerts: new NoopAlerter(),
    metrics: new NoopMetrics(),
  };
  const app = await buildPublicApp(ctx);
  try {
    await app.ready();
    return `${JSON.stringify(app.swagger(), null, 2)}\n`;
  } finally {
    await app.close();
    await db.destroy();
  }
}
