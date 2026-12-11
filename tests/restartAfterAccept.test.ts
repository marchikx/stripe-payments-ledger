import { describe, expect, it } from "vitest";
import {
  createDurableWebhookHandler,
  createEventLedger,
  createMemoryPaymentStore,
  createPaymentStateMachine,
  createWebhookHandler,
  signStripePayload,
} from "../src/index.js";

const SECRET = "whsec_restart";

function paidEvent(id: string, paymentId: string): string {
  return JSON.stringify({ id, type: "payment_intent.succeeded", data: { object: { id: paymentId } } });
}

describe("restart between the 202 and processWork", () => {
  it("in-process handler: after a restart the accepted event cannot be applied or re-accepted", () => {
    const ledger = createEventLedger();
    const states = createPaymentStateMachine();
    const before = createWebhookHandler(ledger, states);
    const raw = paidEvent("evt_restart_1", "pi_restart_1");
    const ack = before.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
    expect(ack.status).toBe(202);

    // Process restarts: even if the ledger and states survived, the work queue lived in the old handler.
    const after = createWebhookHandler(ledger, states);
    expect(() => after.processWork(ack.workId)).toThrow(/Unknown work id/);
    // Stripe already got its 202, but a manual resend is refused too.
    expect(() => after.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET)).toThrow(/no work item/);
    expect(states.getState("pi_restart_1")).toBeUndefined();
  });

  it("durable handler, memory store: the queue does not outlive the process (the reason to use a database)", async () => {
    const before = createDurableWebhookHandler(createMemoryPaymentStore());
    const raw = paidEvent("evt_restart_2", "pi_restart_2");
    const ack = await before.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
    expect(ack).toMatchObject({ status: 202, duplicate: false });

    const after = createDurableWebhookHandler(createMemoryPaymentStore());
    expect(await after.drainPending()).toEqual([]);
    expect(await after.getState("pi_restart_2")).toBeUndefined();
  });

  it("durable handler, a store that survives: drainPending applies the accepted payment exactly once", async () => {
    const store = createMemoryPaymentStore();
    const raw = paidEvent("evt_restart_3", "pi_restart_3");
    const ack = await createDurableWebhookHandler(store).handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);

    const after = createDurableWebhookHandler(store);
    const results = await after.drainPending();
    expect(results).toEqual([{ workId: ack.workId, paymentId: "pi_restart_3", state: "paid", outcome: "applied" }]);
    expect(await after.drainPending()).toEqual([]);
    expect(await after.processWork(ack.workId)).toMatchObject({ state: "paid", outcome: "noop" });

    const again = await after.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
    expect(again).toEqual({ status: 202, workId: ack.workId, duplicate: true });
  });

  it("durable handler: an out-of-order refund stays pending and is applied after the payment", async () => {
    const store = createMemoryPaymentStore();
    const handler = createDurableWebhookHandler(store);
    const refund = JSON.stringify({ id: "evt_r", type: "charge.refunded", data: { object: { id: "ch_1", payment_intent: "pi_o", refunded: true } } });
    const paid = paidEvent("evt_p", "pi_o");
    await handler.handleStripeWebhook(refund, signStripePayload(refund, SECRET), SECRET);
    expect(await handler.drainPending()).toEqual([]);
    await handler.handleStripeWebhook(paid, signStripePayload(paid, SECRET), SECRET);

    const first = await handler.drainPending();
    expect(first.map((r) => r.outcome)).toEqual(["applied"]);
    const second = await handler.drainPending();
    expect(second.map((r) => [r.outcome, r.state])).toEqual([["applied", "refunded"]]);
  });
});
