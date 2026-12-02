import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';

/** Migration 009 against data written by the schema before it, in a database of its own. */
const name = `relay_mig_${process.pid}_${Date.now()}`;
const base = inject('databaseUrl');
const url = (() => {
  const u = new URL(base);
  u.pathname = `/${name}`;
  return u.toString();
})();

async function withClient<T>(connectionString: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  await withClient(base, (c) => c.query(`CREATE DATABASE ${name}`));
});
afterAll(async () => {
  await withClient(base, (c) => c.query(`DROP DATABASE IF EXISTS ${name}`));
});

describe('migration 009: departments', () => {
  it('moves the pause and check state to the bayelsa department and backfills submissions', async () => {
    await migrate(url, () => {}, { upTo: '008_live_socket.sql' });
    const checkAt = new Date('2026-11-30T10:00:00Z');
    await withClient(url, async (c) => {
      await c.query(
        `UPDATE relay_state SET paused = true, paused_reason = 'Core returned 401 on SaveCall', paused_at = $1,
           check_status = 'ok', check_at = $1, check_ok_at = $1, required_location = true,
           units_next_poll_at = $1 WHERE id = 1`,
        [checkAt],
      );
      await c.query(
        `INSERT INTO users (id, full_name, phone, password_hash, created_at, updated_at)
         VALUES ('usr_1', 'Ade', '+2348012345678', 'x', now(), now())`,
      );
      for (const [id, demo] of [
        ['sos_real', false],
        ['sos_demo', true],
      ] as const) {
        await c.query(
          `INSERT INTO submissions (id, user_id, idempotency_key, intake_code, is_demo, reference, status,
             nature_label, phone, phone_hash, ip, accepted_at, updated_at)
           VALUES ($1, 'usr_1', $1, 'X', $2, $1, 'closed', 'SOS', '+2348012345678', 'ph', '1', now(), now())`,
          [id, demo],
        );
      }
    });

    await migrate(url);

    await withClient(url, async (c) => {
      const state = (await c.query('SELECT * FROM department_state')).rows;
      expect(state).toEqual([
        {
          department_id: 'bayelsa',
          lifecycle: 'paused',
          paused_reason: 'Core returned 401 on SaveCall',
          paused_at: checkAt,
          check_status: 'ok',
          check_detail: null,
          check_at: checkAt,
          check_ok_at: checkAt,
          required_location: true,
          required_address: false,
          required_name: false,
          units_next_poll_at: checkAt,
        },
      ]);
      const subs = (await c.query('SELECT id, department_id FROM submissions ORDER BY id')).rows;
      expect(subs).toEqual([
        { id: 'sos_demo', department_id: null },
        { id: 'sos_real', department_id: 'bayelsa' },
      ]);
      expect((await c.query(`SELECT to_regclass('relay_state') AS t`)).rows[0].t).toBeNull();
      const v = (await c.query('SELECT postgis_full_version() AS v')).rows[0].v as string;
      // ST_CoverageSimplify (the coverage bundle, issue #17) needs GEOS 3.12 or later.
      const [major, minor] = (/GEOS="(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);
      expect(major! * 100 + minor!).toBeGreaterThanOrEqual(312);
    });
  });

  it('refuses a real submission without a department', async () => {
    await withClient(url, async (c) => {
      const err = await c
        .query(
          `INSERT INTO submissions (id, user_id, idempotency_key, intake_code, is_demo, reference, status,
             nature_label, phone, phone_hash, ip, accepted_at, updated_at)
           VALUES ('sos_x', 'usr_1', 'k', 'X', false, 'SOS-X', 'closed', 'SOS', '+2348012345678', 'ph', '1', now(), now())`,
        )
        .catch((e: unknown) => e);
      expect((err as { constraint?: string }).constraint).toBe('submissions_department_id_check');
    });
  });
});
