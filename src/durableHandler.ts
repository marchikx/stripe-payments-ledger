import { randomUUID } from "node:crypto";
import type { PaymentState } from "./paymentStateMachine.js";
import {
  decideWork,
  OutOfOrderEventError,
  parseStripeEvent,
  verifyStripeSignature,
  type AcceptedEvent,
  type VerifyOptions,
  type WebhookAck,
  type WorkDecision,
  type WorkResult,
} from "./webhookHandler.js";

export type StoredWork = AcceptedEvent & { workId: string; processed: boolean };

/**
 * Where accepted events, their work items and payment states live.
 * `accept` and `apply` must each be atomic: that is what lets a restart, a retry or a second worker
 * run without losing or double-applying an event.
 */
export interface PaymentStore {
  /** Records the event with `workId`, or returns the work id it already has (`duplicate: true`). */
  accept(event: AcceptedEvent, workId: string): Promise<{ workId: string; duplicate: boolean }>;
  /**
   * Under a lock on the work item and the payment: if already processed, returns a noop; otherwise
   * calls `decide` with the current state, stores the decision and marks the work processed.
   * If `decide` throws, nothing is stored and the work stays pending.
   */
  apply(workId: string, decide: (current: PaymentState, work: StoredWork) => WorkDecision): Promise<WorkResult>;
  /** Work accepted but not yet processed, oldest first, skipping the first `offset` of them. */
  pendingWorkIds(limit: number, offset?: number): Promise<string[]>;
  getState(paymentId: string): Promise<PaymentState | undefined>;
}

export type DrainResult = WorkResult & { workId: string };

export type DurableWebhookHandler = {
  handleStripeWebhook(rawBody: string, signature: string, secret: string, options?: VerifyOptions): Promise<WebhookAck>;
  processWork(workId: string): Promise<WorkResult>;
  /**
   * Applies up to `limit` pending items, oldest first; run it on start-up and on a timer. Events that
   * arrived before the state they need (a refund before its payment) stay pending for the next pass and
   * are paged past, so they cannot starve newer work. Any other error does not stop the pass; the
   * errors are thrown together as an AggregateError once the pass is over.
   */
  drainPending(limit?: number): Promise<DrainResult[]>;
  getState(paymentId: string): Promise<PaymentState | undefined>;
};

export function createDurableWebhookHandler(store: PaymentStore = createMemoryPaymentStore()): DurableWebhookHandler {
  const processWork = (workId: string) => store.apply(workId, (current, work) => decideWork(current, work));
  return {
    async handleStripeWebhook(rawBody, signature, secret, options) {
      verifyStripeSignature(rawBody, signature, secret, options);
      const accepted = await store.accept(parseStripeEvent(rawBody), randomUUID());
      return { status: 202 as const, ...accepted };
    },
    processWork,
    async drainPending(limit = 100) {
      const results: DrainResult[] = [];
      const errors: unknown[] = [];
      const seen = new Set<string>();
      let leftPending = 0;
      while (results.length < limit) {
        const page = (await store.pendingWorkIds(limit, leftPending)).filter((id) => !seen.has(id));
        if (page.length === 0) break;
        for (const workId of page) {
          seen.add(workId);
          try {
            results.push({ workId, ...(await processWork(workId)) });
          } catch (err) {
            leftPending += 1;
            if (!(err instanceof OutOfOrderEventError)) errors.push(err);
          }
          if (results.length >= limit) break;
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, `${errors.length} pending work item(s) failed; the rest were applied`);
      }
      return results;
    },
    getState: (paymentId) => store.getState(paymentId),
  };
}

/** Keeps everything in this process: correct semantics, but a restart loses queued work. */
export function createMemoryPaymentStore(): PaymentStore {
  const byWorkId = new Map<string, StoredWork>();
  const workIdByEvent = new Map<string, string>();
  const states = new Map<string, PaymentState>();

  return {
    async accept(event, workId) {
      const existing = workIdByEvent.get(event.eventId);
      if (existing) return { workId: existing, duplicate: true };
      byWorkId.set(workId, { ...event, workId, processed: false });
      workIdByEvent.set(event.eventId, workId);
      return { workId, duplicate: false };
    },
    async apply(workId, decide) {
      const work = byWorkId.get(workId);
      if (!work) throw new Error(`Unknown work id: ${workId}`);
      const current = states.get(work.paymentId) ?? "created";
      if (work.processed) return { paymentId: work.paymentId, state: current, outcome: "noop" };
      const decision = decide(current, work);
      states.set(work.paymentId, decision.state);
      byWorkId.set(workId, { ...work, processed: true });
      return { paymentId: work.paymentId, state: decision.state, outcome: decision.outcome };
    },
    async pendingWorkIds(limit, offset = 0) {
      return [...byWorkId.values()].filter((w) => !w.processed).slice(offset, offset + limit).map((w) => w.workId);
    },
    async getState(paymentId) {
      return states.get(paymentId);
    },
  };
}
