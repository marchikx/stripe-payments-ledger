import { describe, expect, it } from "vitest";
import { createDurableWebhookHandler, createMemoryPaymentStore, signStripePayload, type PaymentStore } from "../src/index.js";

const SECRET = "whsec_drain";
const paid = (id: string, pi: string) =>
  JSON.stringify({ id, type: "payment_intent.succeeded", data: { object: { id: pi } } });
const orphanRefund = (id: string, pi: string) =>
  JSON.stringify({ id, type: "charge.refunded", data: { object: { id: `ch_${id}`, payment_intent: pi, refunded: true } } });

async function send(handler: ReturnType<typeof createDurableWebhookHandler>, raw: string) {
  return handler.handleStripeWebhook(raw, signStripePayload(raw, SECRET), SECRET);
}

describe("drainPending is not blocked by work that cannot be applied yet", () => {
  it("refunds whose payment never arrived do not starve a newer payment", async () => {
    const handler = createDurableWebhookHandler(createMemoryPaymentStore());
    for (let i = 0; i < 5; i += 1) await send(handler, orphanRefund(`evt_orphan_${i}`, `pi_missing_${i}`));
    await send(handler, paid("evt_new", "pi_new"));

    const results = await handler.drainPending(2);

    expect(results).toEqual([expect.objectContaining({ paymentId: "pi_new", outcome: "applied" })]);
    expect(await handler.getState("pi_new")).toBe("paid");
  });

  it("one item that fails for another reason does not stop the rest, and the error still surfaces", async () => {
    const inner = createMemoryPaymentStore();
    let broken = "";
    const store: PaymentStore = {
      ...inner,
      apply: (workId, decide) => (workId === broken ? Promise.reject(new Error("db hiccup")) : inner.apply(workId, decide)),
    };
    const handler = createDurableWebhookHandler(store);
    broken = (await send(handler, paid("evt_a", "pi_a"))).workId;
    await send(handler, paid("evt_b", "pi_b"));

    const err = await handler.drainPending().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).errors.map((e: Error) => e.message)).toEqual(["db hiccup"]);
    expect(await handler.getState("pi_b")).toBe("paid");
  });
});
