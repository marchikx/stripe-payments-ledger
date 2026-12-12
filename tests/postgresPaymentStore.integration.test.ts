import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDurableWebhookHandler, PostgresPaymentStore, signStripePayload } from "../src/index.js";

const url = process.env.TEST_DATABASE_URL;
const SECRET = "whsec_pg";

function event(id: string, type: string, object: Record<string, unknown>): string {
  return JSON.stringify({ id, type, data: { object } });
}

describe.skipIf(!url)("PostgresPaymentStore (real Postgres)", () => {
  let pool: pg.Pool;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 10 });
    await new PostgresPaymentStore(pool).migrate();
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE stripe_events, payment_states");
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("a restart between the 202 and processWork: a new process finds the work and applies it once", async () => {
    const raw = event("evt_pg_1", "payment_intent.succeeded", { id: "pi_pg_1" });
    const ack = await createDurableWebhookHandler(new PostgresPaymentStore(pool))
      .handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
    expect(ack).toMatchObject({ status: 202, duplicate: false });

    // The "restarted" process: its own pool and store, same database.
    const pool2 = new pg.Pool({ connectionString: url, max: 2 });
    try {
      const after = createDurableWebhookHandler(new PostgresPaymentStore(pool2));
      expect(await after.drainPending()).toEqual([{ workId: ack.workId, paymentId: "pi_pg_1", state: "paid", outcome: "applied" }]);
      expect(await after.drainPending()).toEqual([]);
      expect(await after.getState("pi_pg_1")).toBe("paid");
      const again = await after.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
      expect(again).toEqual({ status: 202, workId: ack.workId, duplicate: true });
    } finally {
      await pool2.end();
    }
  });

  it("the same event delivered 5 times at once gets one work item", async () => {
    const handler = createDurableWebhookHandler(new PostgresPaymentStore(pool));
    const raw = event("evt_pg_2", "payment_intent.succeeded", { id: "pi_pg_2" });
    const acks = await Promise.all(
      Array.from({ length: 5 }, () => handler.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET)),
    );
    expect(new Set(acks.map((a) => a.workId)).size).toBe(1);
    expect(acks.filter((a) => !a.duplicate)).toHaveLength(1);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM stripe_events WHERE event_id = 'evt_pg_2'");
    expect(rows[0].n).toBe(1);
  });

  it("10 workers processing the same work item apply it once", async () => {
    const handler = createDurableWebhookHandler(new PostgresPaymentStore(pool));
    const raw = event("evt_pg_3", "payment_intent.succeeded", { id: "pi_pg_3" });
    const ack = await handler.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
    const results = await Promise.all(Array.from({ length: 10 }, () => handler.processWork(ack.workId)));
    expect(results.filter((r) => r.outcome === "applied")).toHaveLength(1);
    expect(results.every((r) => r.state === "paid")).toBe(true);
  });

  it("a partial refund, then the rest, on separate workers: partially_refunded, then refunded", async () => {
    const handler = createDurableWebhookHandler(new PostgresPaymentStore(pool));
    const send = (raw: string) => handler.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
    await send(event("evt_pg_4a", "payment_intent.succeeded", { id: "pi_pg_4" }));
    await send(event("evt_pg_4b", "charge.refunded", { id: "ch_4", payment_intent: "pi_pg_4", refunded: false, amount: 5000, amount_refunded: 2000 }));
    await send(event("evt_pg_4c", "charge.refunded", { id: "ch_4", payment_intent: "pi_pg_4", refunded: true, amount: 5000, amount_refunded: 5000 }));
    const states = (await handler.drainPending()).map((r) => r.state);
    expect(states).toEqual(["paid", "partially_refunded", "refunded"]);
  });

  it("an out-of-order refund is left pending, not lost or marked done", async () => {
    const handler = createDurableWebhookHandler(new PostgresPaymentStore(pool));
    const raw = event("evt_pg_5", "charge.refunded", { id: "ch_5", payment_intent: "pi_pg_5", refunded: true });
    await handler.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
    expect(await handler.drainPending()).toEqual([]);
    const { rows } = await pool.query("SELECT processed FROM stripe_events WHERE event_id = 'evt_pg_5'");
    expect(rows[0].processed).toBe(false);
    expect(await handler.getState("pi_pg_5")).toBeUndefined();
  });

  it("refunds whose payment never arrived do not starve a newer payment", async () => {
    const handler = createDurableWebhookHandler(new PostgresPaymentStore(pool));
    const send = (raw: string) => handler.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
    for (let i = 0; i < 5; i += 1) {
      await send(event(`evt_pg_orphan_${i}`, "charge.refunded", { id: `ch_o${i}`, payment_intent: `pi_gone_${i}`, refunded: true }));
    }
    await send(event("evt_pg_new", "payment_intent.succeeded", { id: "pi_pg_new" }));

    const results = await handler.drainPending(2);

    expect(results.map((r) => [r.paymentId, r.outcome])).toEqual([["pi_pg_new", "applied"]]);
  });
});
