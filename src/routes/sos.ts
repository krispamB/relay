/**
 * `POST /v1/sos`. sos-relay-PRD.md §7.4 (the order of checks), §8.1, §8.3, §9.1; docs/live-sos-plan.md §3.2.
 *
 * Steps 1 and 2 (the user's access token, the user block) run in onRequest, before the body is parsed
 * or validated, so a bad token is a 401 whatever the body. Step 3 is Fastify's schema validation plus
 * `validateStatic`. The attestation step of the PRD is gone (plan D2). Freshness and routing run
 * after the replay and open-SOS checks, so a retry can get its receipt after the fix has aged out
 * or coverage has changed.
 *
 * One tap (plan D6): the name and the callback number are the account's, the nature is
 * SOS_NATURE_TEXT. Idempotency, the one-open rule and the per-user limit are per user.
 *
 * Logs name a submission by receiptId and reference only. The body is never logged.
 */

import { performance } from 'node:perf_hooks';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import { isBlocked } from '../abuse/blocks.js';
import { ALERT_CODES } from '../alerts.js';
import { clientIp, type PublicApp } from '../app.js';
import { deriveAuthKeys } from '../auth/keys.js';
import type { AppContext } from '../context.js';
import { phoneHash } from '../crypto.js';
import type { Submission, SubmissionStatus } from '../db/types.js';
import { attemptDelivery, type DeliveryOutcome, failIfPausedInline } from '../delivery/deliver.js';
import { departmentField } from '../departments/registry.js';
import { createRoutingConfig } from '../departments/route.js';
import { ApiError, errors } from '../errors.js';
import { METRICS } from '../metrics.js';
import { inlineTimeoutMs, sosBudget } from '../sos/budget.js';
import { type Caller, requireCaller } from '../sos/caller.js';
import {
  findByIdempotencyKey,
  findOpenSubmission,
  getSubmissionById,
  persistSubmission,
  releaseInlineHold,
} from '../sos/persist.js';
import { httpStatusFor, openSubmissionError, receiptFor } from '../sos/receipt.js';
import { SosBody, SosHeaders, SosResponses } from '../sos/schemas.js';
import { validateContent, validateStatic } from '../sos/validate.js';

/** Retry-After for a 503 while the intake is unavailable: the app does not auto-retry anyway. */
export const UNAVAILABLE_RETRY_AFTER_S = 60;

/** Intake code stored on a real SOS when no real intake is configured (submissions.intake_code is required). */
const REAL_INTAKE_FALLBACK_CODE = 'real';

interface RequestState {
  /** Monotonic start, for the time budget and the latency histogram. */
  startedAt: number;
  caller?: Caller;
  /** Set once the caller is known; demo requests stay out of operational metrics (PRD §6.3). */
  demo: boolean;
}

const requestState = new WeakMap<FastifyRequest, RequestState>();

function stateOf(req: FastifyRequest): RequestState {
  let st = requestState.get(req);
  if (!st) {
    st = { startedAt: performance.now(), demo: false };
    requestState.set(req, st);
  }
  return st;
}

/** A Postgres error can carry the failing row in `detail`; log only what cannot hold caller data. */
function safeErr(err: unknown): { errName?: string; errCode?: string } {
  const e = err as { name?: unknown; code?: unknown } | null;
  return {
    errName: typeof e?.name === 'string' ? e.name : undefined,
    errCode: typeof e?.code === 'string' ? e.code : undefined,
  };
}

export async function sosRoutes(app: PublicApp, ctx: AppContext): Promise<void> {
  const keys = deriveAuthKeys(ctx.config.auth.tokenSecret);
  const routing = createRoutingConfig(
    ctx.departments.all.map((d) => d.definition),
    ctx.config.maxMarginM,
    ctx.departments.referenceLayerHash,
  );

  app.post(
    '/v1/sos',
    {
      schema: {
        summary: 'Send an SOS',
        description:
          'The relay routes a real SOS by location. The name and callback number come from the account. ' +
          "A demo account's SOS (`demo` on GET /v1/me) always goes to the demo intake: no routing, never sent to dispatch. " +
          'Order of checks: access token (401), user block (403), headers and body (400), demo intake (410), ' +
          'replay (201/202), open SOS (409), usable location (400), phone block (403), coverage (422), ' +
          'rate limits (429, or 503 for the breaker), department availability (503), then persist and deliver. ' +
          "A 503 can also come after the SOS was saved, when Core refuses the relay's API key or delivery is paused " +
          'before the inline attempt: the SOS is then marked failed, will never be delivered, and a replay of the same ' +
          'Idempotency-Key returns 201 `failed`.',
        tags: ['sos'],
        security: [{ accessToken: [] }],
        headers: SosHeaders,
        body: SosBody,
        response: SosResponses,
      },
      onRequest: async (req) => {
        const st = stateOf(req);
        // Step 1.
        const caller = await requireCaller(ctx, keys, req);
        st.demo = caller.demo;
        // Step 2.
        if (await isBlocked(ctx.db, 'user', caller.userId, ctx.clock.now())) {
          req.log.info({ userId: caller.userId }, 'SOS refused: user blocked');
          throw errors.forbidden();
        }
        st.caller = caller;
      },
      onResponse: async (req) => {
        const st = requestState.get(req);
        if (st && !st.demo)
          ctx.metrics.observe(METRICS.sosLatency, (performance.now() - st.startedAt) / 1000);
      },
    },
    async (req, reply) => {
      try {
        return await handle(req, req.body, req.headers['idempotency-key'], reply);
      } catch (err) {
        if (err instanceof ApiError) throw err;
        // Replace the error so the shared handler cannot log a database detail holding caller data.
        req.log.error(safeErr(err), 'SOS request failed');
        throw new Error('SOS request failed');
      }
    },
  );

  async function handle(
    req: FastifyRequest,
    body: SosBody,
    idempotencyKey: string,
    reply: FastifyReply,
  ): Promise<FastifyReply> {
    const st = stateOf(req);
    const caller = st.caller;
    // onRequest always sets it or throws.
    if (!caller) throw new Error('SOS handler reached without a caller');

    // The account alone selects demo mode; body.intakeCode is ignored (PRD §18.8).
    const { demo } = caller;

    // Step 3 (the schema part already ran).
    const sos = validateStatic(body, demo);

    // Step 5. Without a usable demo intake a demo SOS is refused, never routed.
    const demoIntake = demo ? ctx.intakes.demo : undefined;
    if (demo && !demoIntake?.enabled) throw errors.gone();

    // Step 6: a replay sends nothing and answers with the current state.
    const prior = await findByIdempotencyKey(ctx.db, caller.userId, idempotencyKey);
    if (prior) return sendReplay(req.log, reply, prior);

    // Step 7.
    const open = await findOpenSubmission(ctx.db, caller.userId, demo);
    if (open) throw conflict(req.log, open, st.demo);

    const content = validateContent(sos, ctx.clock.now(), demo);

    // Step 8.
    const ph = phoneHash(ctx.config.phoneHashSecret, caller.phone);
    if (await isBlocked(ctx.db, 'phone', ph, ctx.clock.now())) {
      req.log.info({ userId: caller.userId }, 'SOS refused: phone number blocked');
      throw errors.forbidden();
    }

    // Steps 9, 10, 11 (with 6 and 7 repeated under the intake lock).
    // A real SOS is stored under the real intake's code (kept for old clients); its breaker counts per
    // routed department (src/sos/limits.ts).
    const outcome = await persistSubmission(ctx, {
      userId: caller.userId,
      phone: caller.phone,
      phoneHash: ph,
      idempotencyKey,
      intake: demoIntake
        ? { code: demoIntake.code, demo: true }
        : {
            code: ctx.intakes.all.find((i) => !i.demo)?.code ?? REAL_INTAKE_FALLBACK_CODE,
            demo: false,
            routing,
          },
      content,
      natureLabel: ctx.config.sosNatureText,
      ip: clientIp(req, ctx.config.clientIpHeader),
    });

    switch (outcome.kind) {
      case 'replay':
        return sendReplay(req.log, reply, outcome.row);
      case 'open':
        throw conflict(req.log, outcome.row, st.demo);
      case 'out_of_coverage':
        ctx.metrics.inc(METRICS.outOfCoverage, { grid3_state: outcome.grid3State });
        throw errors.outOfCoverage(ctx.config.fallbackEmergencyPhone);
      case 'limited': {
        const { rule, retryAfterSeconds } = outcome.hit;
        req.log.warn({ rule, demo: st.demo, retryAfterSeconds }, 'SOS refused: rate limit');
        if (!st.demo) {
          ctx.metrics.inc(METRICS.rateLimited, {
            rule,
            ...(rule === 'intake_breaker' && outcome.departmentId
              ? { department: outcome.departmentId }
              : {}),
          });
        }
        if (rule !== 'intake_breaker') throw errors.rateLimited(retryAfterSeconds);
        if (!st.demo) {
          const { intakeBreakerCount, intakeBreakerWindowS } = ctx.config.limits;
          // Not awaited: alerts never sit on the SOS request path (PRD §11.2).
          ctx.alerts
            .raise({
              severity: 'critical',
              code: ALERT_CODES.intakeBreaker,
              department: outcome.departmentId ?? undefined,
              message: `Burst breaker tripped for department ${outcome.departmentId}: ${intakeBreakerCount} SOS in ${intakeBreakerWindowS} s; its new SOS are refused with 503`,
            })
            .catch(() => {});
        }
        throw errors.unavailable(retryAfterSeconds, 'intake_busy');
      }
      case 'unavailable':
        req.log.warn(
          { department: outcome.departmentId, reason: outcome.reason },
          'SOS refused: department unavailable',
        );
        throw errors.unavailable(UNAVAILABLE_RETRY_AFTER_S);
      case 'created':
        req.log.info(
          { receiptId: outcome.row.id, reference: outcome.row.reference, demo: st.demo },
          'SOS accepted',
        );
        return deliverInline(req, reply, outcome.row, st);
    }
  }

  function sendReplay(log: FastifyBaseLogger, reply: FastifyReply, row: Submission): FastifyReply {
    stateOf(reply.request).demo = row.is_demo;
    log.info({ receiptId: row.id, reference: row.reference, status: row.status }, 'SOS replay');
    if (!row.is_demo)
      ctx.metrics.inc(METRICS.submissions, {
        outcome: 'replay',
        ...departmentField(row.department_id),
      });
    return reply.code(httpStatusFor(row.status)).send(receiptFor(row));
  }

  function conflict(log: FastifyBaseLogger, open: Submission, demo: boolean): ApiError {
    log.info({ receiptId: open.id, reference: open.reference }, 'SOS refused: one already open');
    if (!demo)
      ctx.metrics.inc(METRICS.submissions, {
        outcome: 'conflict',
        ...departmentField(open.department_id),
      });
    return openSubmissionError(open);
  }

  /** PRD §8.1 steps 2 and 3. Every path ends in an honest answer within the budget. */
  async function deliverInline(
    req: FastifyRequest,
    reply: FastifyReply,
    row: Submission,
    st: RequestState,
  ): Promise<FastifyReply> {
    const ids = { receiptId: row.id, reference: row.reference };
    const timeoutMs = inlineTimeoutMs(performance.now() - st.startedAt, sosBudget());
    let outcome: DeliveryOutcome | 'not_attempted' = 'not_attempted';
    if (timeoutMs !== undefined) {
      try {
        outcome = await attemptDelivery(ctx, row.id, { timeoutMs, inline: true });
      } catch (err) {
        // The row is committed as queued; whatever happened, the worker retries it with the same
        // Idempotency-Key, so Core cannot create a second call.
        req.log.error({ ...ids, ...safeErr(err) }, 'inline delivery attempt failed; left to the worker');
      }
    } else {
      req.log.warn(ids, 'no time left for an inline attempt; left to the worker');
      try {
        // A 202 must not promise delivery while nothing can move: see failIfPausedInline.
        if (await failIfPausedInline(ctx, row.id)) outcome = 'not_sent';
      } catch (err) {
        req.log.error({ ...ids, ...safeErr(err) }, 'could not check the pause; answering queued');
      }
    }

    switch (outcome) {
      case 'received':
      case 'failed':
        return reply.code(201).send(receiptFor(row, outcome));
      case 'not_sent':
        // Saved, but marked failed and never delivered: the caller must phone (PRD §8.1).
        throw errors.unavailable(UNAVAILABLE_RETRY_AFTER_S);
      case 'skipped': {
        // Someone else holds or already finished it: answer from what is stored now.
        let status: SubmissionStatus = 'queued';
        try {
          status = (await getSubmissionById(ctx.db, row.id))?.status ?? 'queued';
        } catch (err) {
          req.log.error({ ...ids, ...safeErr(err) }, 'could not re-read submission; answering queued');
        }
        if (status === 'queued' && !st.demo)
          ctx.metrics.inc(METRICS.submissions, {
            outcome: 'queued',
            ...departmentField(row.department_id),
          });
        return reply.code(httpStatusFor(status)).send(receiptFor(row, status));
      }
      case 'queued':
      case 'busy': // Only a capped (worker) attempt is ever busy; listed for completeness.
      case 'not_attempted':
        await releaseHold(req, row);
        if (!st.demo)
          ctx.metrics.inc(METRICS.submissions, {
            outcome: 'queued',
            ...departmentField(row.department_id),
          });
        return reply.code(202).send(receiptFor(row, 'queued'));
    }
  }

  /** See releaseInlineHold. Not fatal on failure: the hold runs out on its own within seconds. */
  async function releaseHold(req: FastifyRequest, row: Submission): Promise<void> {
    try {
      await releaseInlineHold(ctx.db, row.id, ctx.clock.now());
    } catch (err) {
      req.log.error(
        { receiptId: row.id, reference: row.reference, ...safeErr(err) },
        'could not release hold',
      );
    }
  }
}
