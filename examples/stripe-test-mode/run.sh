#!/usr/bin/env bash
# One run against a real Stripe account in TEST mode: real events, real signatures, the library's
# durable handler. Needs the Stripe CLI logged in (`stripe login`) and `npm run build` done.
# Writes evidence/<timestamp>.jsonl; no keys or secrets are written anywhere.
set -euo pipefail
export MSYS_NO_PATHCONV=1   # Git Bash on Windows would rewrite /v1/... into a file path
cd "$(dirname "$0")"
mkdir -p evidence
stamp=$(date -u +%Y-%m-%dT%H-%M-%SZ)
export EVIDENCE_LOG="evidence/run-$stamp.jsonl"
export PORT=4242
id() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))'; }
step() { echo "{\"at\":\"$(date -u +%FT%TZ)\",\"kind\":\"step\",\"what\":\"$1\"}" >> "$EVIDENCE_LOG"; echo "== $1"; }

export STRIPE_WEBHOOK_SECRET=$(stripe listen --print-secret)
node receiver.mjs & RECEIVER=$!
stripe listen --forward-to "localhost:$PORT/webhook" \
  --events payment_intent.succeeded,payment_intent.payment_failed,charge.refunded,charge.dispute.created \
  > evidence/listen-$stamp.log 2>&1 & LISTEN=$!
# `stripe listen` prints the signing secret; drop that line so the log can be published.
trap 'kill $RECEIVER $LISTEN 2>/dev/null || true; sed -i "/whsec_/d" "evidence/listen-$stamp.log"' EXIT
sleep 8   # let `stripe listen` connect before the first event

step "1. card payment of EUR 20.00 succeeds"
PI=$(stripe post /v1/payment_intents -d amount=2000 -d currency=eur -d payment_method=pm_card_visa -d confirm=true -d "automatic_payment_methods[enabled]=true" -d "automatic_payment_methods[allow_redirects]=never" | id)
sleep 6
step "2. partial refund EUR 5.00 of $PI"
stripe post /v1/refunds -d payment_intent="$PI" -d amount=500 > /dev/null
sleep 6
step "3. refund of the remaining EUR 15.00 of $PI"
stripe post /v1/refunds -d payment_intent="$PI" -d amount=1500 > /dev/null
sleep 6
step "4. Stripe delivers the first payment event again (resend)"
EVT=$(stripe get /v1/events -d type=payment_intent.succeeded -d limit=1 | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).data[0].id))')
stripe events resend "$EVT" > /dev/null
sleep 6
step "5. a card payment that is declined"
stripe post /v1/payment_intents -d amount=1200 -d currency=eur -d payment_method=pm_card_chargeDeclined -d confirm=true -d "automatic_payment_methods[enabled]=true" -d "automatic_payment_methods[allow_redirects]=never" > /dev/null 2>&1 || true
sleep 6
step "6. a payment that the cardholder disputes"
stripe post /v1/payment_intents -d amount=3000 -d currency=eur -d payment_method=pm_card_createDispute -d confirm=true -d "automatic_payment_methods[enabled]=true" -d "automatic_payment_methods[allow_redirects]=never" > /dev/null
sleep 12
step "final states"
curl -s "localhost:$PORT/states" | tee -a "$EVIDENCE_LOG"; echo
echo "evidence: $EVIDENCE_LOG"
