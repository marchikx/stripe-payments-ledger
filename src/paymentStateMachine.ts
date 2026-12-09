export type PaymentState =
  | "created"
  | "requires_action"
  | "paid"
  | "failed"
  | "partially_refunded"
  | "refunded"
  | "disputed";

export type PaymentTransitionEvent =
  | "payment.requires_action"
  | "payment.paid"
  | "payment.failed"
  | "payment.partially_refunded"
  | "payment.refunded"
  | "payment.disputed";

const transitions: Record<
  PaymentState,
  Partial<Record<PaymentTransitionEvent, PaymentState>>
> = {
  created: {
    "payment.requires_action": "requires_action",
    "payment.paid": "paid",
    "payment.failed": "failed",
  },
  requires_action: {
    "payment.paid": "paid",
    "payment.failed": "failed",
  },
  paid: {
    "payment.partially_refunded": "partially_refunded",
    "payment.refunded": "refunded",
    "payment.disputed": "disputed",
  },
  // Each further partial refund is its own event; the payment stays partially refunded
  // until Stripe reports the whole amount returned.
  partially_refunded: {
    "payment.partially_refunded": "partially_refunded",
    "payment.refunded": "refunded",
    "payment.disputed": "disputed",
  },
  // A PaymentIntent returns to requires_payment_method after a failed attempt, so a later
  // retry can still succeed or require 3DS.
  failed: {
    "payment.requires_action": "requires_action",
    "payment.paid": "paid",
  },
  refunded: {},
  disputed: {},
};

export class IllegalPaymentTransitionError extends Error {
  constructor(
    public readonly paymentId: string,
    public readonly from: PaymentState,
    public readonly event: string
  ) {
    super(
      `Illegal transition for payment ${paymentId}: ${from} + ${event}`
    );
    this.name = "IllegalPaymentTransitionError";
  }
}

export const TARGET_STATE: Record<PaymentTransitionEvent, PaymentState> = {
  "payment.requires_action": "requires_action",
  "payment.paid": "paid",
  "payment.failed": "failed",
  "payment.partially_refunded": "partially_refunded",
  "payment.refunded": "refunded",
  "payment.disputed": "disputed",
};

export function canTransition(from: PaymentState, event: PaymentTransitionEvent): boolean {
  return transitions[from][event] !== undefined;
}

export type PaymentStateMachine = {
  transition: (paymentId: string, event: PaymentTransitionEvent) => PaymentState;
  getState: (paymentId: string) => PaymentState | undefined;
  listPayments: () => Map<string, PaymentState>;
};

export function createPaymentStateMachine(): PaymentStateMachine {
  const states = new Map<string, PaymentState>();

  return {
    transition(paymentId, event) {
      const current = states.get(paymentId) ?? "created";
      const next = transitions[current][event];
      if (next === undefined) {
        throw new IllegalPaymentTransitionError(paymentId, current, event);
      }
      states.set(paymentId, next);
      return next;
    },

    getState(paymentId) {
      return states.get(paymentId);
    },

    listPayments() {
      return new Map(states);
    },
  };
}

/**
 * Maps by event type only. charge.refunded always maps to a full refund here;
 * use resolveStripeTransition, which also reads the Charge, to tell partial from full.
 */
export function mapStripeEventToTransition(
  stripeType: string
): PaymentTransitionEvent | null {
  switch (stripeType) {
    case "payment_intent.requires_action":
      return "payment.requires_action";
    case "payment_intent.succeeded":
      return "payment.paid";
    case "payment_intent.payment_failed":
      return "payment.failed";
    case "charge.refunded":
      return "payment.refunded";
    case "charge.dispute.created":
      return "payment.disputed";
    default:
      return null;
  }
}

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
export function resolveStripeTransition(
  stripeType: string,
  object: ChargeRefundFields = {}
): PaymentTransitionEvent | null {
  const event = mapStripeEventToTransition(stripeType);
  if (event !== "payment.refunded") return event;
  if (object.refunded === false) return "payment.partially_refunded";
  // Without the flag, compare with what was captured: a charge captured for less than authorised
  // is fully refunded once the captured amount is returned.
  const captured = typeof object.amount_captured === "number" ? object.amount_captured : object.amount;
  if (
    object.refunded === undefined &&
    typeof captured === "number" &&
    typeof object.amount_refunded === "number" &&
    object.amount_refunded < captured
  ) {
    return "payment.partially_refunded";
  }
  return event;
}
