import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { TestProject } from 'vitest/node';
import { migrate } from '../../src/db/migrate.js';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrl: string;
  }
}

/**
 * Postgres 16 with PostGIS 3.5 and GEOS 3.12 or later, so ST_CoverageSimplify is available. The
 * official postgis/postgis image is amd64 only, so tests use the docker-postgis maintainer's
 * multi-arch build of the same image (native on arm64 Macs). Override with TEST_POSTGIS_IMAGE.
 */
export const POSTGIS_IMAGE = process.env.TEST_POSTGIS_IMAGE ?? 'imresamu/postgis:16-3.5-alpine';

let container: StartedPostgreSqlContainer | undefined;

/** One Postgres for the whole run. Set TEST_DATABASE_URL to use an existing database instead. */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  let url = process.env.TEST_DATABASE_URL;
  if (!url) {
    // PostGIS (sos-relay-PRD.md §18.9). Keep the Postgres and PostGIS versions in step with docker-compose.yml.
    container = await new PostgreSqlContainer(POSTGIS_IMAGE).start();
    url = container.getConnectionUri();
  }
  await migrate(url);
  project.provide('databaseUrl', url);
  return async () => {
    await container?.stop();
  };
}
