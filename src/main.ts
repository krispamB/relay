import { buildAdminApp } from './admin/app.js';
import { createWebhookAlerter } from './alerts/webhook.js';
import { buildPublicApp } from './app.js';
import { systemClock } from './clock.js';
import { ConfigError, loadConfig } from './config.js';
import type { AppContext } from './context.js';
import { createCoreClient } from './core/client.js';
import { createDb } from './db/index.js';
import {
  DepartmentConfigError,
  type DepartmentDefinition,
  loadDepartmentsFile,
} from './departments/definitions.js';
import { loadGrid3ReferenceLayer } from './departments/grid3.js';
import { createDepartmentRegistry } from './departments/registry.js';
import { syncDepartments } from './departments/sync.js';
import { IntakeConfigError, loadIntakesFromConfig } from './intakes.js';
import { buildJobs } from './jobs/index.js';
import { startJobs } from './jobs/runner.js';
import { createLogger } from './logger.js';
import { createPromMetrics } from './metrics/prom.js';

async function main(): Promise<void> {
  let config: ReturnType<typeof loadConfig>;
  let intakes: ReturnType<typeof loadIntakesFromConfig>;
  let definitions: DepartmentDefinition[];
  try {
    config = loadConfig();
    intakes = loadIntakesFromConfig(config);
    definitions = loadDepartmentsFile(config.departmentsFile);
  } catch (err) {
    if (
      err instanceof ConfigError ||
      err instanceof IntakeConfigError ||
      err instanceof DepartmentConfigError
    ) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }

  const log = createLogger(config.logLevel);
  const clock = systemClock;
  const db = createDb(config.databaseUrl, 10, (code) =>
    log.warn({ code }, 'idle database connection closed'),
  );
  const metrics = createPromMetrics();
  // PRD §18.3: sync the GRID3 layer and department definitions before accepting requests.
  let departments: ReturnType<typeof createDepartmentRegistry>;
  let departmentWebhookUrls: Record<string, string>;
  try {
    const synced = await syncDepartments(db, definitions, process.env, {
      referenceLayer: loadGrid3ReferenceLayer(),
      log,
      now: clock.now(),
    });
    departments = createDepartmentRegistry(
      synced.departments,
      (core, definition) => createCoreClient(core, { log, metrics, clock, department: definition.id }),
      synced.referenceLayerHash,
    );
    departmentWebhookUrls = Object.fromEntries(
      synced.departments.flatMap(({ definition, alertWebhookUrl }) =>
        alertWebhookUrl === undefined ? [] : [[definition.id, alertWebhookUrl]],
      ),
    );
  } catch (err) {
    if (err instanceof DepartmentConfigError) {
      console.error(err.message);
      await db.destroy();
      process.exit(1);
    }
    throw err;
  }

  const alerts = createWebhookAlerter({
    db,
    clock,
    log,
    webhookUrl: config.alertWebhookUrl,
    departmentWebhookUrls,
  });

  const ctx: AppContext = { config, db, clock, log, intakes, metrics, alerts, departments };

  if (!config.alertWebhookUrl) {
    log.warn(
      'ALERT_WEBHOOK_URL is not set: alerts are logged; department alerts may use configured department webhooks',
    );
  }
  const legacy = Object.keys(process.env).filter((k) => k.startsWith('RESGRID_'));
  if (legacy.length > 0) {
    log.warn(
      { variables: legacy },
      'RESGRID_* variables are ignored: Core settings come from the department definitions',
    );
  }

  const publicApp = await buildPublicApp(ctx);
  const adminApp = await buildAdminApp(ctx);
  await publicApp.listen({ host: config.host, port: config.port });
  await adminApp.listen({ host: config.host, port: config.adminPort });

  const jobs = config.runJobs ? startJobs(buildJobs(ctx), log) : undefined;
  log.info(
    {
      port: config.port,
      adminPort: config.adminPort,
      jobs: config.runJobs,
      intakes: intakes.all.length,
      departments: departments.all.map((d) => d.id),
    },
    'sos-relay started',
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    // Stop taking requests, let in-flight requests and the in-flight delivery finish, then exit.
    await Promise.allSettled([publicApp.close(), adminApp.close()]);
    await jobs?.stop();
    await alerts.flush();
    await db.destroy();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  console.error(err instanceof Error ? `${err.name}: ${err.message}` : 'startup failed');
  process.exit(1);
});
