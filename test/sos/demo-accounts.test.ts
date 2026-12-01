/** Demo accounts (PRD §18.8, §6.3): the account's flag alone selects the demo intake. */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildAdminApp } from '../../src/admin/app.js';
import { SECOND } from '../../src/clock.js';
import { parseIntakes } from '../../src/intakes.js';
import { runDeliveryPass } from '../../src/jobs/deliveryWorker.js';
import { runStatusPollerPass } from '../../src/jobs/statusPoller.js';
import { METRICS } from '../../src/metrics.js';
import { getSubmission, ok, scriptedCore } from '../delivery/fixtures.js';
import {
  closeTestDb,
  DEMO_INTAKE_CODE,
  resetDb,
  TEST_DEPARTMENT_ID,
  TEST_INTAKE_CODE,
  testConfig,
  testIntakes,
  unusedCore,
} from '../helpers/context.js';
import { ADDRESS, caller, type Harness, harness, isoAgo, postSos, submissionCount } from './helpers.js';

let h: Harness | undefined;
beforeEach(() => resetDb());
afterEach(async () => {
  await h?.app.close();
  h = undefined;
});
afterAll(() => closeTestDb());

/** London: outside every department. */
const abroad = (hh: Harness) => ({
  lat: 51.5072,
  lon: -0.1276,
  accuracyM: 20,
  capturedAt: isoAgo(hh.ctx, SECOND),
  source: 'gps',
});

async function setDemo(hh: Harness, method: 'POST' | 'DELETE', userId: string) {
  const admin = await buildAdminApp(hh.ctx);
  try {
    return await admin.inject({
      method,
      url: `/admin/v1/users/${userId}/demo`,
      headers: { authorization: `Bearer ${testConfig().adminToken}` },
    });
  } finally {
    await admin.close();
  }
}

describe('a demo account’s SOS', () => {
  it('is accepted from outside every department, on the demo intake, and never reaches Core', async () => {
    h = await harness({ core: unusedCore() });
    const d = await caller(h);
    expect((await setDemo(h, 'POST', d.user.id)).statusCode).toBe(200);

    const res = await d.send({ intakeCode: undefined, location: abroad(h) });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('received');
    expect(await getSubmission(h.ctx.db, res.body.receiptId)).toMatchObject({
      is_demo: true,
      intake_code: DEMO_INTAKE_CODE,
      department_id: null,
      routed_how: null,
      routed_outside_m: null,
      routing_version: null,
      lat: 51.5072,
      lon: -0.1276,
    });
    expect(h.metrics.incs).toEqual([]);
    expect(h.metrics.observations).toEqual([]);
  });

  it('may be address-only', async () => {
    h = await harness({ core: unusedCore() });
    const d = await caller(h, { demo: true });
    const res = await postSos(h.app, { token: d.token(), body: { address: ADDRESS } });
    expect(res.status).toBe(201);
    expect(await getSubmission(h.ctx.db, res.body.receiptId)).toMatchObject({
      is_demo: true,
      address: ADDRESS,
      lat: null,
    });
  });

  it('still needs a location or an address', async () => {
    h = await harness({ core: unusedCore() });
    const d = await caller(h, { demo: true });
    const res = await postSos(h.app, { token: d.token(), body: {} });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('address_required');
    // A demo account stays out of operational metrics even when refused.
    expect(h.metrics.observations).toEqual([]);
  });

  it.each([
    ['no intake code', undefined],
    ['the real intake code', TEST_INTAKE_CODE],
    ['an unknown intake code', 'NO-SUCH-INTAKE'],
    ['the demo intake code', DEMO_INTAKE_CODE],
  ])('goes to the demo intake inside coverage with %s', async (_name, intakeCode) => {
    h = await harness({ core: unusedCore() });
    const d = await caller(h, { demo: true });
    const res = await d.send({ intakeCode });
    expect(res.status).toBe(201);
    expect(await getSubmission(h.ctx.db, res.body.receiptId)).toMatchObject({
      is_demo: true,
      intake_code: DEMO_INTAKE_CODE,
      department_id: null,
    });
  });

  it('walks received, dispatched, closed without Core and records no strike', async () => {
    h = await harness({ core: unusedCore() });
    const d = await caller(h, { demo: true });
    const res = await d.send({ location: abroad(h) });
    const status = async () => (await getSubmission(h!.ctx.db, res.body.receiptId)).status;
    const pass = async (seconds: number) => {
      h!.ctx.clock.advance(seconds * SECOND);
      await runDeliveryPass(h!.ctx);
      await runStatusPollerPass(h!.ctx);
    };

    expect(await status()).toBe('received');
    await pass(31);
    expect(await status()).toBe('dispatched');
    await pass(60);
    expect(await status()).toBe('closed');
    expect(await h.ctx.db.selectFrom('strikes').selectAll().execute()).toEqual([]);
  });

  it('is limited apart from real SOS', async () => {
    h = await harness({ core: scriptedCore(ok()), limits: { sosPerUserPer24h: 1 } });
    const d = await caller(h);
    expect((await d.send()).status).toBe(201);
    await setDemo(h, 'POST', d.user.id);

    // Neither the used-up real limit nor the open real SOS holds back the demo one.
    const demo = await d.send();
    expect(demo.status).toBe(201);
    expect((await d.send()).status).toBe(409);
    await h.ctx.db.updateTable('submissions').set({ status: 'closed' }).execute();
    expect((await d.send()).status).toBe(429);
  });

  it.each([
    ['switched off', parseIntakes([{ ...demoIntakeInput(), enabled: false }])],
    ['not configured', parseIntakes([testIntakes().get(TEST_INTAKE_CODE)])],
  ])('is a 410, never routed, when the demo intake is %s', async (_name, intakes) => {
    h = await harness({ core: unusedCore() });
    h.ctx.intakes = intakes;
    const d = await caller(h, { demo: true });
    const res = await d.send();
    expect(res.status).toBe(410);
    expect(res.body.error.code).toBe('intake_disabled');
    expect(await submissionCount(h)).toBe(0);
  });
});

function demoIntakeInput() {
  return testIntakes().get(DEMO_INTAKE_CODE)!;
}

describe('an unflagged account', () => {
  it('is routed normally even when it names the demo intake', async () => {
    const core = scriptedCore(ok());
    h = await harness({ core });
    const res = await (await caller(h)).send({ intakeCode: DEMO_INTAKE_CODE });
    expect(res.status).toBe(201);
    expect(core.calls).toHaveLength(1);
    expect(await getSubmission(h.ctx.db, res.body.receiptId)).toMatchObject({
      is_demo: false,
      intake_code: TEST_INTAKE_CODE,
      department_id: TEST_DEPARTMENT_ID,
      routed_how: 'inside',
    });
  });

  it('is out of coverage abroad, and needs a location, with the demo intake code too', async () => {
    h = await harness({ core: unusedCore() });
    const d = await caller(h);
    const outside = await d.send({ intakeCode: DEMO_INTAKE_CODE, location: abroad(h) });
    expect(outside.status).toBe(422);
    const addressOnly = await postSos(h.app, {
      token: d.token(),
      body: { intakeCode: DEMO_INTAKE_CODE, address: ADDRESS },
    });
    expect(addressOnly.status).toBe(400);
    expect(addressOnly.body.error.code).toBe('location_required');
    expect(h.metrics.count(METRICS.outOfCoverage)).toBe(1);
    expect(await submissionCount(h)).toBe(0);
  });

  it('is routed again once the flag is cleared, and the demo SOS does not stand in for it', async () => {
    const core = scriptedCore(ok());
    h = await harness({ core });
    const d = await caller(h, { demo: true });
    const key = randomUUID();
    const demo = await d.send({}, { key });
    expect((await setDemo(h, 'DELETE', d.user.id)).statusCode).toBe(200);

    // A replay still answers with the demo receipt.
    expect((await d.send({}, { key })).body.receiptId).toBe(demo.body.receiptId);
    const real = await d.send();
    expect(real.status).toBe(201);
    expect(real.body.receiptId).not.toBe(demo.body.receiptId);
    expect(core.calls).toHaveLength(1);
  });
});

describe('the demo flag on the public API', () => {
  it.each(['POST', 'DELETE'] as const)('has no %s route', async (method) => {
    h = await harness();
    const d = await caller(h);
    const res = await h.app.inject({
      method,
      url: `/admin/v1/users/${d.user.id}/demo`,
      headers: { authorization: `Bearer ${testConfig().adminToken}` },
    });
    expect(res.statusCode).toBe(404);
  });

  it('cannot be set at sign-up', async () => {
    h = await harness();
    const res = await h.app.inject({
      method: 'POST',
      url: '/v1/auth/signup',
      headers: { 'idempotency-key': randomUUID(), 'x-real-ip': '203.0.113.9' },
      payload: {
        fullName: 'Ada Okafor',
        phone: '+2348031234567',
        password: 'correct horse battery staple',
        device: { platform: 'android', appVersion: '1', installId: randomUUID() },
        demo: true,
      },
    });
    expect(res.statusCode).toBe(400);
    expect(await h.ctx.db.selectFrom('users').selectAll().execute()).toEqual([]);
  });

  it('cannot be set by an SOS body', async () => {
    h = await harness({ core: unusedCore() });
    const res = await (await caller(h)).send({ demo: true });
    expect(res.status).toBe(400);
    expect(await submissionCount(h)).toBe(0);
  });
});
