# stripe-payments-ledger — accept now, apply later

[![CI](https://github.com/marchikx/stripe-payments-ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/marchikx/stripe-payments-ledger/actions/workflows/ci.yml)

**Problem it attacks:** Stripe webhooks processed on the request thread → timeouts, events applied twice, tangled retries.  
**Shape:** verify signature → append idempotent ledger → return **202** + `workId` → `processWork` applies payment state.

**See it:** button “Accept a payment” on https://marchikx.github.io/ops-hq-demo/

```bash
npm install && npm run verify
```

Exports `createWebhookHandler`, `createEventLedger`, `createPaymentStateMachine`, memory `LedgerStore` / `WorkStore`, and fixtures under `fixtures/`.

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

MIT · Hire: https://github.com/marchikx/marchikx/issues/new?template=hire.md
