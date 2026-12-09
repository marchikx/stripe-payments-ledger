# Partial refund marked as a full refund

## What breaks

Stripe sends `charge.refunded` for every refund, including partial ones. The ledger mapped that event type straight to `refunded`. A payment of 499.00 EUR with a 50.00 EUR refund was recorded as fully refunded. Anything that reads the ledger (revenue totals, access checks, order status) then treats 449.00 EUR of kept money as returned. A later dispute on that payment was also ignored, because `refunded` was a terminal state.

## How to reproduce

`tests/partialRefund.test.ts`. The first case accepts `payment_intent.succeeded`, then a `charge.refunded` whose Charge has `amount: 49900`, `amount_refunded: 5000`, `refunded: false`. Before the fix the state was `refunded`; the test expects `partially_refunded`. Run `npm run verify`.

## Why this fix

The event type alone cannot tell partial from full. The Charge object can: Stripe sets `refunded: true` only when the whole amount is returned. `resolveStripeTransition` reads that flag at accept time and stores the resolved transition on the work item. The worker then applies it like any other event, so redelivery, out-of-order deferral and stale-event handling keep working without new code paths. A new `partially_refunded` state allows further partial refunds, a final full refund, and disputes.

Without the flag, `amount_refunded` is compared with `amount_captured` (a charge captured for less than authorised is fully refunded at the captured amount). With no refund fields at all, the old meaning (full refund) is kept.

## Out of scope

- The ledger does not store refunded amounts. It records state, not balances; amounts belong in reconciliation against the Stripe API.
- `reconcile()` still matches on success events only. A refunded payment still counts as "paid" there.
- `charge.refund.updated` (a refund that later fails) is not mapped.
- `mapStripeEventToTransition` still maps by type only; it is documented as unable to tell partial from full.
