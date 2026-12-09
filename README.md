# stripe-payments-ledger — accept now, apply later

[![CI](https://github.com/marchikx/stripe-payments-ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/marchikx/stripe-payments-ledger/actions/workflows/ci.yml)

**Problem it attacks:** Stripe webhooks processed on the request thread → timeouts, events applied twice, tangled retries.  
**Shape:** verify signature → append idempotent ledger → return **202** + `workId` → `processWork` applies payment state.

**See it:** button “Accept a payment” on https://marchikx.github.io/ops-hq-demo/

```bash
npm install && npm run verify
```

Exports `createWebhookHandler`, `createEventLedger`, `createPaymentStateMachine`, memory `LedgerStore` / `WorkStore`, and fixtures under `fixtures/`.

**Scope:** everything here is in process memory. The ledger, payment states, the work queue inside `createWebhookHandler` and its event-id dedupe all live in `Map`s, so a restart loses queued work and the record of events already seen. `LedgerStore` / `WorkStore` are the interfaces a database-backed store would implement; the handler does not take them yet. Run one process, or put the queue and dedupe in a shared store before scaling out.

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

## Failure notes

Each note covers one failure on the payment path: how to reproduce it, the test, the fix, and what was left out.

- [Partial refund marked as a full refund](docs/failure-notes/partial-refund-marked-full.md)

MIT — see [LICENSE](LICENSE).
