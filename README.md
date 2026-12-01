# Relaypost

A multi-channel **notification service** (email, SMS, push) built with
**TypeScript, Fastify, and PostgreSQL**. Tenants enqueue notifications through
one API, from templates or inline bodies; a worker delivers them through
pluggable providers; providers report delivery back through signed webhooks.

Notification infrastructure fails in predictable ways: clients retry and
double-send, providers retry webhooks and double-report, recipients get
texted at 3 AM, and a flaky provider silently drops the message that mattered.
Relaypost is built around those four failure modes, and its test suite proves
each behavior against a real PostgreSQL server.

## What it guarantees

- **No duplicate sends from client retries.** Every enqueue accepts an
  idempotency key, unique per tenant. Retrying, even concurrently, returns
  the original message: 10 parallel sends with one key create exactly 1 row.
- **Exactly-once status application.** Provider callbacks are deduplicated on
  the provider's own event id under a unique constraint; only the first
  delivery of a webhook applies the status transition. 8 concurrent copies of
  the same callback record 1 event and apply 1 transition.
- **Signed webhooks.** Callbacks must carry an HMAC-SHA256 signature over the
  event payload; a forged signature gets a 401 and records nothing.
- **Retries with exponential backoff.** A failed send is retried at 30s, 60s,
  120s... up to a per-message max attempts, then marked FAILED with the last
  error kept. Workers claim due messages with `FOR UPDATE SKIP LOCKED`, so
  concurrent workers never send the same message twice.
- **Recipient preferences.** Per-recipient, per-channel opt-outs produce a
  SUPPRESSED message (recorded for audit, never sent). Quiet hours in the
  recipient's own timezone defer delivery: a message enqueued at 23:30 EST
  with quiet hours 22:00-07:00 is scheduled for exactly 07:00 EST, including
  across the midnight wrap.
- **Strict templates.** `{{variable}}` rendering fails loudly on a missing
  variable instead of sending a half-blank notification.
- **Per-tenant rate limits** on the enqueue API (429 past the limit).

## API

```
POST /v1/messages            header: x-tenant-id
  { channel, to, templateKey, variables, idempotencyKey }
  or { channel, to, subject, body, idempotencyKey }
GET  /v1/messages/:id
POST /v1/callbacks/:provider header: x-signature (HMAC-SHA256 hex of
  "providerEventId.providerMessageId.eventType.occurredAt")
GET  /health
```

Message lifecycle: `QUEUED -> SENDING -> SENT -> DELIVERED`, with `FAILED`
(after retries, or on a bounced/failed callback) and `SUPPRESSED` (opt-out)
as terminal states.

## Verified behavior (integration tests, real PostgreSQL 16)

14 tests, all passing, run twice including a clean rebuild
(`rm -rf node_modules && npm install`):

- Template rendering end to end over HTTP, and a 400 on a missing variable.
- 10 parallel same-key sends create exactly 1 message.
- Rate limit: the 4th send in a minute to a tenant limited to 3 returns 429.
- Opt-out suppression: message recorded as SUPPRESSED, provider never called.
- Quiet hours: unit tests for the midnight wrap plus an end-to-end deferral
  to the exact quiet-end instant; the message sends once that instant passes.
- Backoff schedule 30/60/120s; a provider failing twice then succeeding ends
  SENT with 3 attempts; a provider failing forever ends FAILED at max attempts.
- Two concurrent workers over 5 due messages send each exactly once.
- Callbacks: signed `delivered` applies once and a sequential retry is a
  duplicate; 8 concurrent identical callbacks record 1 event; a forged
  signature is a 401 with nothing recorded; `bounced` marks the message FAILED.
- Live smoke test: seeded tenant, template SMS enqueued over HTTP, picked up
  by the polling worker and marked SENT.

## Layout

- `src/lib/service.ts` — enqueue (idempotency, preferences, quiet hours,
  rate limit), the delivery worker, and callback verification/application.
- `src/lib/providers.ts` — the provider interface, a log provider for local
  development, and a deterministic fake provider used by the tests.
- `src/lib/templates.ts` — strict `{{variable}}` rendering.
- `src/lib/schema.ts` — DDL, including the idempotency and callback-dedupe
  unique indexes.
- `src/server.ts` — the Fastify app (routes and error mapping).
- `tests/` — Vitest integration tests against real PostgreSQL (Fastify
  `inject`, no HTTP port needed).

## Run it

```bash
# PostgreSQL 16 reachable over the local Unix socket (or set DATABASE_URL)
npm install
DATABASE_URL=postgres://root@/relaypost_dev?host=/var/run/postgresql npm run migrate
DATABASE_URL=postgres://root@/relaypost_dev?host=/var/run/postgresql npm run seed
CALLBACK_SECRET=choose-a-secret npm run dev   # API + polling worker on :3200
npm test                                      # uses relaypost_test (see vitest.config.ts)
```

## Honest limits

- No real email/SMS/push provider is wired up: production delivery needs
  provider credentials (SES, Twilio, FCM...), which this repo does not have.
  The provider interface, the log provider, and the deterministic fake
  provider are real; a production adapter is a small class against that
  interface, but it has not been run against a live provider here.
- The callback signature scheme (HMAC over the dot-joined event fields) is
  this service's own documented scheme, not any specific provider's webhook
  format; a real provider adapter must translate its native format.
- Tenants are identified by a bare `x-tenant-id` header: there is no API-key
  authentication, no tenant onboarding flow, and rate limiting is a simple
  fixed window counted from the messages table.
- The worker is a 5-second polling loop in the API process, not a separate
  deployable; at real scale it should be its own process (the SKIP LOCKED
  claiming already makes that safe).
- No delivery analytics, no template versioning or approval flow, no
  unsubscribe link handling, no per-message scheduling beyond quiet hours.
