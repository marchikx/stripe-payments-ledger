import type { PaymentState, PaymentTransitionEvent } from "./paymentStateMachine.js";
import type { PaymentStore, StoredWork } from "./durableHandler.js";

/** Minimal surface of `pg.Pool` / `pg.PoolClient`, so this module has no runtime dependency on `pg`. */
export type Queryable = {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[]; rowCount?: number | null }>;
};
export type PoolLike = Queryable & { connect(): Promise<Queryable & { release(): void }> };

export const PAYMENT_STORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id    text PRIMARY KEY,
  work_id     text NOT NULL UNIQUE,
  stripe_type text NOT NULL,
  payment_id  text NOT NULL,
  transition  text,
  payload     jsonb NOT NULL,
  processed   boolean NOT NULL DEFAULT false,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS stripe_events_pending_idx ON stripe_events (accepted_at) WHERE NOT processed;
CREATE TABLE IF NOT EXISTS payment_states (
  payment_id text PRIMARY KEY,
  state      text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
`;

type EventRow = {
  event_id: string;
  work_id: string;
  stripe_type: string;
  payment_id: string;
  transition: string | null;
  payload: Record<string, unknown>;
  processed: boolean;
};

function toWork(row: EventRow): StoredWork {
  return {
    workId: row.work_id,
    eventId: row.event_id,
    stripeType: row.stripe_type,
    paymentId: row.payment_id,
    transition: row.transition as PaymentTransitionEvent | null,
    payload: row.payload,
    processed: row.processed,
  };
}

/**
 * The event, its work item and the payment state are rows in Postgres. `accept` is one INSERT with
 * ON CONFLICT on the Stripe event id; `apply` runs in a transaction holding row locks on the work item
 * and the payment, so concurrent workers and redeliveries cannot apply an event twice.
 */
export class PostgresPaymentStore implements PaymentStore {
  constructor(private readonly pool: PoolLike) {}

  async migrate(): Promise<void> {
    await this.pool.query(PAYMENT_STORE_SCHEMA_SQL);
  }

  async accept(event: Parameters<PaymentStore["accept"]>[0], workId: string) {
    const inserted = await this.pool.query<{ work_id: string }>(
      `INSERT INTO stripe_events (event_id, work_id, stripe_type, payment_id, transition, payload)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING work_id`,
      [event.eventId, workId, event.stripeType, event.paymentId, event.transition, JSON.stringify(event.payload)],
    );
    if (inserted.rows[0]) return { workId: inserted.rows[0].work_id, duplicate: false };
    const existing = await this.pool.query<{ work_id: string }>(
      "SELECT work_id FROM stripe_events WHERE event_id = $1",
      [event.eventId],
    );
    return { workId: existing.rows[0].work_id, duplicate: true };
  }

  async apply(workId: string, decide: Parameters<PaymentStore["apply"]>[1]) {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query<EventRow>("SELECT * FROM stripe_events WHERE work_id = $1 FOR UPDATE", [workId]);
      if (!found.rows[0]) throw new Error(`Unknown work id: ${workId}`);
      const work = toWork(found.rows[0]);
      await client.query(
        "INSERT INTO payment_states (payment_id, state) VALUES ($1, 'created') ON CONFLICT (payment_id) DO NOTHING",
        [work.paymentId],
      );
      const stateRow = await client.query<{ state: PaymentState }>(
        "SELECT state FROM payment_states WHERE payment_id = $1 FOR UPDATE",
        [work.paymentId],
      );
      const current = stateRow.rows[0].state;
      if (work.processed) {
        await client.query("COMMIT");
        return { paymentId: work.paymentId, state: current, outcome: "noop" as const };
      }
      const decision = decide(current, work);
      await client.query("UPDATE payment_states SET state = $2, updated_at = now() WHERE payment_id = $1", [work.paymentId, decision.state]);
      await client.query("UPDATE stripe_events SET processed = true WHERE work_id = $1", [workId]);
      await client.query("COMMIT");
      return { paymentId: work.paymentId, state: decision.state, outcome: decision.outcome };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async pendingWorkIds(limit: number, offset = 0): Promise<string[]> {
    const { rows } = await this.pool.query<{ work_id: string }>(
      "SELECT work_id FROM stripe_events WHERE NOT processed ORDER BY accepted_at, event_id LIMIT $1 OFFSET $2",
      [limit, offset],
    );
    return rows.map((r) => r.work_id);
  }

  async getState(paymentId: string): Promise<PaymentState | undefined> {
    const { rows } = await this.pool.query<{ state: PaymentState }>(
      "SELECT state FROM payment_states WHERE payment_id = $1",
      [paymentId],
    );
    return rows[0]?.state;
  }
}
