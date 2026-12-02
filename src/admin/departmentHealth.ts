/**
 * What the admin API reports about each department: lifecycle, availability, last check, key expiry
 * and queue. sos-relay-PRD.md §11.1, §18.6. No personal data.
 */
import { type Static, Type } from '@sinclair/typebox';
import { DAY } from '../clock.js';
import type { AppContext } from '../context.js';
import { OPEN_STATUSES } from '../db/types.js';
import { getDepartmentState, isPaused, unavailableReason } from '../departments/state.js';

const NullableString = Type.Union([Type.String(), Type.Null()]);
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);

export const QueueBody = Type.Object({ depth: Type.Number(), oldestAgeSeconds: NullableNumber });
export const OpenSubmissionsBody = Type.Object({
  queued: Type.Number(),
  received: Type.Number(),
  dispatched: Type.Number(),
});

export const DepartmentBody = Type.Object({
  id: Type.String(),
  displayName: Type.String(),
  lifecycle: Type.String(),
  available: Type.Boolean(),
  unavailableReason: NullableString,
  pausedReason: NullableString,
  pausedAt: NullableString,
  check: Type.Object({
    status: Type.String(),
    detail: NullableString,
    at: NullableString,
    okAt: NullableString,
  }),
  required: Type.Object({ location: Type.Boolean(), address: Type.Boolean(), name: Type.Boolean() }),
  resgridKey: Type.Object({ expiresOn: Type.String(), daysRemaining: Type.Number() }),
  queue: QueueBody,
  openSubmissions: OpenSubmissionsBody,
});

type OpenSubmissions = Static<typeof OpenSubmissionsBody>;

/** One group of open real submissions: a department's rows in one status. */
interface OpenGroup {
  department_id: string | null;
  status: string;
  n: string;
  oldest: Date;
}

/** The counts and the oldest queued age over some groups. */
function summarise(groups: OpenGroup[], now: Date) {
  const openSubmissions: OpenSubmissions = { queued: 0, received: 0, dispatched: 0 };
  let oldest: Date | undefined;
  for (const g of groups) {
    openSubmissions[g.status as keyof OpenSubmissions] += Number(g.n);
    if (g.status === 'queued' && (!oldest || g.oldest < oldest)) oldest = g.oldest;
  }
  const oldestAgeSeconds = oldest ? Math.max(0, Math.floor((now.getTime() - oldest.getTime()) / 1000)) : null;
  return { queue: { depth: openSubmissions.queued, oldestAgeSeconds }, openSubmissions };
}

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

/**
 * Every served department's health, in definition order, with the queue figures of all real SOS
 * together (demo SOS are excluded from operational figures, PRD §6.3).
 */
export async function departmentHealth(ctx: Pick<AppContext, 'db' | 'clock' | 'departments'>) {
  const now = ctx.clock.now();
  const groups: OpenGroup[] = await ctx.db
    .selectFrom('submissions')
    .select((eb) => [
      'department_id',
      'status',
      eb.fn.countAll<string>().as('n'),
      eb.fn.min('accepted_at').as('oldest'),
    ])
    .where('is_demo', '=', false)
    .where('status', 'in', [...OPEN_STATUSES])
    .groupBy(['department_id', 'status'])
    .execute();

  const departments: Static<typeof DepartmentBody>[] = [];
  for (const { id, definition } of ctx.departments.all) {
    const s = await getDepartmentState(ctx.db, id);
    const reason = unavailableReason(s, now);
    const expiresOn = definition.apiKeyExpiresOn;
    departments.push({
      id,
      displayName: definition.displayName,
      lifecycle: s.lifecycle,
      available: reason === undefined,
      unavailableReason: reason ?? null,
      pausedReason: isPaused(s) ? s.paused_reason : null,
      pausedAt: isPaused(s) ? iso(s.paused_at) : null,
      check: {
        status: s.check_status,
        detail: s.check_detail,
        at: iso(s.check_at),
        okAt: iso(s.check_ok_at),
      },
      required: { location: s.required_location, address: s.required_address, name: s.required_name },
      resgridKey: {
        expiresOn,
        daysRemaining: Math.floor((new Date(`${expiresOn}T00:00:00Z`).getTime() - now.getTime()) / DAY),
      },
      ...summarise(
        groups.filter((g) => g.department_id === id),
        now,
      ),
    });
  }
  return { departments, total: summarise(groups, now) };
}
