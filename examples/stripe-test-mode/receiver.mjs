// Local receiver for a run against a real Stripe account in test mode.
// Uses the built library exactly as an integrator would; the signing secret comes from the
// environment (set by run.sh from `stripe listen --print-secret`) and is never logged.
import { createServer } from "node:http";
import { appendFileSync } from "node:fs";
import { createDurableWebhookHandler, createMemoryPaymentStore } from "../../dist/src/index.js";

const secret = process.env.STRIPE_WEBHOOK_SECRET;
if (!secret) throw new Error("STRIPE_WEBHOOK_SECRET is not set");
const logFile = process.env.EVIDENCE_LOG ?? "receiver.jsonl";
const port = Number(process.env.PORT ?? 4242);
const handler = createDurableWebhookHandler(createMemoryPaymentStore());
const seen = new Map(); // paymentId -> last state, for the /states summary

const record = (entry) => appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");

createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/states") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(Object.fromEntries(seen)));
  }
  if (req.method !== "POST" || req.url !== "/webhook") {
    res.writeHead(404).end();
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  const event = JSON.parse(raw);
  try {
    const ack = await handler.handleStripeWebhook(raw, String(req.headers["stripe-signature"] ?? ""), secret);
    res.writeHead(202).end();
    record({ kind: "ack", eventId: event.id, type: event.type, duplicate: ack.duplicate });
    for (const r of await handler.drainPending()) {
      seen.set(r.paymentId, r.state);
      record({ kind: "applied", eventId: event.id, paymentId: r.paymentId, outcome: r.outcome, state: r.state });
    }
  } catch (err) {
    if (!res.headersSent) res.writeHead(400).end();
    record({ kind: "error", eventId: event.id, type: event.type, error: err instanceof Error ? err.message : String(err) });
  }
}).listen(port, () => record({ kind: "listening", port }));
