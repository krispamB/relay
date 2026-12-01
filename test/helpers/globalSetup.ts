import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { migrate } from '../../src/db/migrate.js';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/** Postgres 16 with PostGIS 3.5 (GEOS 3.14, so ST_CoverageSimplify is available). */
export const POSTGIS_IMAGE = 'postgis/postgis:16-3.5-alpine';

let container: StartedPostgreSqlContainer | undefined;

/** One Postgres for the whole run. Set TEST_DATABASE_URL to use an existing database instead. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    // PostGIS (sos-relay-PRD.md §18.9). The image is published for amd64 only; on arm64 hosts Docker
    // runs it under emulation. Keep it in step with docker-compose.yml.
    container = await new PostgreSqlContainer(POSTGIS_IMAGE).withPlatform('linux/amd64').start();
    url = container.getConnectionUri();
  }
  await migrate(url);
  project.provide('databaseUrl', url);
  return async () => {
    await container?.stop();
  };
}
