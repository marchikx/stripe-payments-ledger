export type PaymentState = "created" | "requires_action" | "paid" | "failed" | "partially_refunded" | "refunded" | "disputed";
export type PaymentTransitionEvent = "payment.requires_action" | "payment.paid" | "payment.failed" | "payment.partially_refunded" | "payment.refunded" | "payment.disputed";
export declare class IllegalPaymentTransitionError extends Error {
    readonly paymentId: string;
    readonly from: PaymentState;
    readonly event: string;
    constructor(paymentId: string, from: PaymentState, event: string);
}
export declare const TARGET_STATE: Record<PaymentTransitionEvent, PaymentState>;
export declare function canTransition(from: PaymentState, event: PaymentTransitionEvent): boolean;
export type PaymentStateMachine = {
    transition: (paymentId: string, event: PaymentTransitionEvent) => PaymentState;
    getState: (paymentId: string) => PaymentState | undefined;
    listPayments: () => Map<string, PaymentState>;
};
export declare function createPaymentStateMachine(): PaymentStateMachine;
/**
 * Maps by event type only. charge.refunded always maps to a full refund here;
 * use resolveStripeTransition, which also reads the Charge, to tell partial from full.
 */
export declare function mapStripeEventToTransition(stripeType: string): PaymentTransitionEvent | null;
type ChargeRefundFields = {
    refunded?: unknown;
    amount?: unknown;
    amount_captured?: unknown;
    amount_refunded?: unknown;
};
/**
 * Like mapStripeEventToTransition, but reads the event object where the type alone is ambiguous.
 * Stripe sends charge.refunded for partial refunds too; the Charge's `refunded` flag is true only
 * once the whole amount is returned. Objects without refund fields keep the old full-refund meaning.
 */
export declare function resolveStripeTransition(stripeType: string, object?: ChargeRefundFields): PaymentTransitionEvent | null;
export {};
