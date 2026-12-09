import { describe, expect, it } from "vitest";
import { createEventLedger, createPaymentStateMachine, createWebhookHandler, OutOfOrderEventError, signStripePayload, } from "../src/index.js";
const secret = ["whsec", "test", "secret"].join("_");
function event(id, type, object) {
    return JSON.stringify({ id, type, data: { object } });
}
// Stripe sends charge.refunded for partial refunds too. The Charge object says how much:
// `refunded` is true only once the whole amount has been returned.
function chargeRefunded(id, paymentIntent, amount, amountRefunded) {
    return event(id, "charge.refunded", {
        id: `ch_${paymentIntent}`,
        object: "charge",
        payment_intent: paymentIntent,
        amount,
        amount_refunded: amountRefunded,
        refunded: amountRefunded >= amount,
    });
}
function setup() {
    const sm = createPaymentStateMachine();
    const handler = createWebhookHandler(createEventLedger(), sm);
    const deliver = (raw) => handler.handleStripeWebhook(raw, signStripePayload(raw, secret), secret);
    const pay = (paymentIntent) => handler.processWork(deliver(event(`evt_pay_${paymentIntent}`, "payment_intent.succeeded", { id: paymentIntent })).workId);
    return { sm, handler, deliver, pay };
}
describe("partial refunds (charge.refunded with amount_refunded < amount)", () => {
    it("does not mark a payment fully refunded after a partial refund", () => {
        const { sm, handler, deliver, pay } = setup();
        pay("pi_partial");
        const result = handler.processWork(deliver(chargeRefunded("evt_r1", "pi_partial", 49900, 5000)).workId);
        expect(result).toMatchObject({ state: "partially_refunded", outcome: "applied" });
        expect(sm.getState("pi_partial")).toBe("partially_refunded");
    });
    it("still allows a dispute after a partial refund", () => {
        const { sm, handler, deliver, pay } = setup();
        pay("pi_dispute");
        handler.processWork(deliver(chargeRefunded("evt_r2", "pi_dispute", 49900, 5000)).workId);
        const dispute = deliver(event("evt_d", "charge.dispute.created", { id: "dp_1", payment_intent: "pi_dispute" }));
        expect(handler.processWork(dispute.workId)).toMatchObject({ state: "disputed", outcome: "applied" });
        expect(sm.getState("pi_dispute")).toBe("disputed");
    });
    it("moves to refunded once the remaining amount is returned", () => {
        const { sm, handler, deliver, pay } = setup();
        pay("pi_two_step");
        handler.processWork(deliver(chargeRefunded("evt_r3", "pi_two_step", 49900, 5000)).workId);
        handler.processWork(deliver(chargeRefunded("evt_r4", "pi_two_step", 49900, 20000)).workId);
        expect(sm.getState("pi_two_step")).toBe("partially_refunded");
        const last = handler.processWork(deliver(chargeRefunded("evt_r5", "pi_two_step", 49900, 49900)).workId);
        expect(last).toMatchObject({ state: "refunded", outcome: "applied" });
    });
    it("ignores a late partial-refund event that lands after the full refund", () => {
        const { sm, handler, deliver, pay } = setup();
        pay("pi_late");
        const early = deliver(chargeRefunded("evt_r6", "pi_late", 49900, 5000));
        handler.processWork(deliver(chargeRefunded("evt_r7", "pi_late", 49900, 49900)).workId);
        expect(handler.processWork(early.workId)).toMatchObject({ state: "refunded", outcome: "ignored_stale" });
        expect(sm.getState("pi_late")).toBe("refunded");
    });
    it("defers a partial refund that arrives before the success event", () => {
        const { sm, handler, deliver, pay } = setup();
        const refund = deliver(chargeRefunded("evt_r8", "pi_early", 49900, 5000));
        expect(() => handler.processWork(refund.workId)).toThrow(OutOfOrderEventError);
        pay("pi_early");
        expect(handler.processWork(refund.workId)).toMatchObject({ state: "partially_refunded", outcome: "applied" });
        expect(sm.getState("pi_early")).toBe("partially_refunded");
    });
    it("without a refunded flag, compares against the captured amount, not the authorised one", () => {
        const { sm, handler, deliver, pay } = setup();
        pay("pi_captured");
        // Authorised 499.00, captured 300.00, all 300.00 refunded: that is a full refund.
        const raw = event("evt_r9", "charge.refunded", { id: "ch_c", payment_intent: "pi_captured", amount: 49900, amount_captured: 30000, amount_refunded: 30000 });
        expect(handler.processWork(deliver(raw).workId)).toMatchObject({ state: "refunded", outcome: "applied" });
        expect(sm.getState("pi_captured")).toBe("refunded");
    });
    it("without a refunded flag, still sees a partial refund by amounts", () => {
        const { handler, deliver, pay } = setup();
        pay("pi_amounts");
        const raw = event("evt_r10", "charge.refunded", { id: "ch_a", payment_intent: "pi_amounts", amount: 49900, amount_refunded: 5000 });
        expect(handler.processWork(deliver(raw).workId)).toMatchObject({ state: "partially_refunded" });
    });
});
