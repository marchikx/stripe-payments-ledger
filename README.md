# stripe-payments-ledger — accept now, apply later

[![CI](https://github.com/marchikx/stripe-payments-ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/marchikx/stripe-payments-ledger/actions/workflows/ci.yml) [![npm](https://img.shields.io/npm/v/stripe-payments-ledger.svg)](https://www.npmjs.com/package/stripe-payments-ledger)

```bash
npm install stripe-payments-ledger
```

**Problem:** Stripe webhooks processed on the request thread → timeouts, events applied twice, tangled retries.  
**Shape:** verify signature → store the event once → return **202** + `workId` → a worker applies the payment state.

**See it:** button “Accept a payment” on https://marchikx.github.io/ops-hq-demo/

```bash
npm ci
npm run verify          # typecheck, then tests (`make verify` runs the same)
```

The Postgres tests need a database and are skipped without one; CI runs them against Postgres 16:

```bash
TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/db npm run verify
```

## Two handlers

| | `createDurableWebhookHandler(store)` | `createWebhookHandler(ledger, states)` |
|---|---|---|
| Calls | async | sync |
| Where events, work and states live | a `PaymentStore`: `PostgresPaymentStore` or `createMemoryPaymentStore()` (default) | `Map`s inside the handler |
| Restart between the 202 and `processWork` | with Postgres the work is still there: `drainPending()` applies it once | the work is lost |
| Same event twice, several workers | one work item (`INSERT … ON CONFLICT`); `apply` locks the work row and the payment row, so it is applied once | one work item per process |

```ts
import pg from "pg";
import { createDurableWebhookHandler, PostgresPaymentStore } from "stripe-payments-ledger";

const store = new PostgresPaymentStore(new pg.Pool({ connectionString: process.env.DATABASE_URL }));
await store.migrate();                      // stripe_events, payment_states
const ledger = createDurableWebhookHandler(store);

// in the webhook route: verify, store, answer 202
const ack = await ledger.handleStripeWebhook(rawBody, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
// in a worker, on start-up and on a timer: apply what is pending, oldest first
await ledger.drainPending();
```

An event that arrives before the state it needs (a refund before its payment) stays pending and is applied on a later pass; the pass pages past it, so a refund whose payment never comes does not hold up newer events. If one item fails for another reason, the rest are still applied and the errors are thrown together as an `AggregateError`. `pg` is not a dependency: the store takes anything with `query()` and `connect()`.

Tested: [`tests/restartAfterAccept.test.ts`](tests/restartAfterAccept.test.ts) reproduces the restart (the in-process handler loses the payment; the memory store loses it too) and [`tests/postgresPaymentStore.integration.test.ts`](tests/postgresPaymentStore.integration.test.ts) shows a second process on the same database applying it once, 5 simultaneous deliveries making one work item, and 10 workers applying one item once.

**Scope:** the sync handler and the memory store keep everything in process memory; use them for one process and for tests. Handled, as payment states: `payment_intent.requires_action`, `.succeeded`, `.payment_failed`, `charge.refunded` (full or partial) and `charge.dispute.created`. Not covered: amounts and currency (states only), other Stripe objects (subscriptions, invoices, payouts), and retention of old `stripe_events` rows.

Also exported: `createEventLedger`, `createPaymentStateMachine`, `reconcile`, memory `LedgerStore` / `WorkStore`, and a fixture under `fixtures/`.

```mermaid
sequenceDiagram
  participant Stripe
  participant Handler
  participant Worker
  Stripe->>Handler: signed event
  Handler-->>Stripe: 202 workId
  Worker->>Handler: processWork
  Handler->>Handler: state transition
```

## Run against a real Stripe account (test mode)

The tests sign their own events. This run takes them from Stripe instead: real API calls in test mode, real event payloads and signatures forwarded by `stripe listen`, handled by `createDurableWebhookHandler` in [`examples/stripe-test-mode/receiver.mjs`](examples/stripe-test-mode/receiver.mjs). Script: [`examples/stripe-test-mode/run.sh`](examples/stripe-test-mode/run.sh) (needs `stripe login` and `npm run build`).

Run of 2026-12-12 ([log](examples/stripe-test-mode/evidence/run-2026-12-12T21-58-06Z.jsonl), [what `stripe listen` forwarded](examples/stripe-test-mode/evidence/listen-2026-12-12T21-58-06Z.log)):

| Step in Stripe | Event received | State after |
|---|---|---|
| EUR 20.00 card payment | `payment_intent.succeeded` | `paid` |
| Refund EUR 5.00 of it | `charge.refunded` | `partially_refunded` |
| Refund the other EUR 15.00 | `charge.refunded` | `refunded` |
| Stripe sends the first event again (`stripe events resend`) | same event id | 202, `duplicate: true`, not applied again |
| Declined card (`pm_card_chargeDeclined`) | `payment_intent.payment_failed` | `failed` |
| Payment the cardholder disputes (`pm_card_createDispute`) | `payment_intent.succeeded`, then `charge.dispute.created` | `paid`, then `disputed` |

Every delivery got 202 and every signature verified. Not exercised here: the Postgres store (CI covers it), live mode, and Stripe retrying a delivery that failed.

## Failure notes

Each note covers one failure on the payment path: how to reproduce it, the test, the fix, and what was left out.

- [Partial refund marked as a full refund](docs/failure-notes/partial-refund-marked-full.md)

MIT — see [LICENSE](LICENSE).
