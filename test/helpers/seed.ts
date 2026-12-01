import { randomUUID } from 'node:crypto';
import { deriveAuthKeys } from '../../src/auth/keys.js';
import { signAccessToken } from '../../src/auth/tokens.js';
import { MINUTE } from '../../src/clock.js';
import type { AppContext } from '../../src/context.js';
import type { User } from '../../src/db/types.js';

let phoneSeq = 0;

/** A valid Nigerian mobile number no other seeded user has (within one test process). */
export function uniquePhone(): string {
  phoneSeq += 1;
  return `+2348039${String(phoneSeq % 1_000_000).padStart(6, '0')}`;
}

export interface SeededUser {
  user: User;
  familyId: string;
  /** A fresh access token, valid for 15 minutes from the context clock's current time. */
  token: () => string;
}

/** Sets or clears the operator's demo flag on a seeded user. */
export async function setDemoFlag(ctx: Pick<AppContext, 'db'>, userId: string, demo: boolean): Promise<void> {
  await ctx.db.updateTable('users').set({ demo }).where('id', '=', userId).execute();
}

/**
 * Inserts a user and a live token family. `token()` signs a new access token at the clock's current
 * time each call, so a test may move the clock by hours and still send as this user.
 */
export async function seedUser(
  ctx: Pick<AppContext, 'db' | 'clock' | 'config'>,
  opts: { phone?: string; fullName?: string; demo?: boolean } = {},
): Promise<SeededUser> {
  const now = ctx.clock.now();
  const user = await ctx.db
    .insertInto('users')
    .values({
      id: randomUUID(),
      full_name: opts.fullName ?? 'Adaeze Okonkwo-Bello',
      phone: opts.phone ?? uniquePhone(),
      password_hash: '$argon2id$stub',
      demo: opts.demo ?? false,
      created_at: now,
      updated_at: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const familyId = randomUUID();
  await ctx.db
    .insertInto('token_families')
    .values({
      id: familyId,
      user_id: user.id,
      install_id: randomUUID(),
      platform: 'android',
      app_version: '0.3.0',
      created_at: now,
    })
    .execute();
  const key = deriveAuthKeys(ctx.config.auth.tokenSecret).access;
  const token = () => {
    const iat = ctx.clock.now();
    return signAccessToken(key, {
      sub: user.id,
      fam: familyId,
      jti: randomUUID(),
      iat,
      exp: new Date(iat.getTime() + 15 * MINUTE),
    });
  };
  return { user, familyId, token };
}
