/** Core request handling shared by the pollers and recording worker. */
import { ALERT_CODES } from '../alerts.js';
import type { AppContext } from '../context.js';
import type { CoreResult } from '../core/types.js';
import type { Db } from '../db/index.js';
import { getDepartmentState, pauseDelivery } from '../departments/state.js';
import { safeError } from '../errors.js';
import { METRICS } from '../metrics.js';

export async function isDepartmentActive(db: Db, departmentId: string): Promise<boolean> {
  return (await getDepartmentState(db, departmentId)).lifecycle === 'active';
}

/** The client is not supposed to throw; if it does, treat it as a transient failure. */
export async function safely<T>(ctx: AppContext, fn: () => Promise<CoreResult<T>>): Promise<CoreResult<T>> {
  try {
    return await fn();
  } catch (err) {
    ctx.log.error({ error: safeError(err) }, 'core client threw');
    return { kind: 'retryable', reason: 'client error' };
  }
}

/** PRD §8.4: pause, and raise the critical alert only if this call is the one that paused. */
export async function pauseForAuth(ctx: AppContext, departmentId: string, reason: string): Promise<void> {
  const flipped = await pauseDelivery(ctx.db, departmentId, ctx.clock.now(), reason);
  ctx.log.error(
    { department: departmentId, reason, flipped },
    'Core refused the API key; delivery to the department paused',
  );
  if (flipped) {
    ctx.metrics.set(METRICS.paused, 1, { department: departmentId });
    await ctx.alerts.raise({
      severity: 'critical',
      code: ALERT_CODES.deliveryPaused,
      department: departmentId,
      message: `SOS delivery to department ${departmentId} paused: ${reason}`,
    });
  }
}
