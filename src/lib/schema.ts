export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tenants (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name                  TEXT NOT NULL,
  rate_limit_per_minute INTEGER NOT NULL DEFAULT 100,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS templates (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id  BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key        TEXT NOT NULL,
  channel    TEXT NOT NULL CHECK (channel IN ('email','sms','push')),
  subject    TEXT,
  body       TEXT NOT NULL,
  UNIQUE (tenant_id, key, channel)
);

-- One row per recipient address per tenant: channel opt-outs and quiet hours.
CREATE TABLE IF NOT EXISTS recipient_preferences (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  address       TEXT NOT NULL,
  timezone      TEXT NOT NULL DEFAULT 'America/New_York',
  email_opt_out BOOLEAN NOT NULL DEFAULT false,
  sms_opt_out   BOOLEAN NOT NULL DEFAULT false,
  push_opt_out  BOOLEAN NOT NULL DEFAULT false,
  quiet_start   TIME,
  quiet_end     TIME,
  UNIQUE (tenant_id, address)
);

CREATE TABLE IF NOT EXISTS messages (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id          BIGINT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel            TEXT NOT NULL CHECK (channel IN ('email','sms','push')),
  to_address         TEXT NOT NULL,
  subject            TEXT,
  body               TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'QUEUED'
                     CHECK (status IN ('QUEUED','SENDING','SENT','DELIVERED','FAILED','SUPPRESSED')),
  idempotency_key    TEXT,
  attempts           INTEGER NOT NULL DEFAULT 0,
  max_attempts       INTEGER NOT NULL DEFAULT 3,
  next_attempt_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  provider           TEXT,
  provider_message_id TEXT,
  last_error         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Retried sends with the same key return the original message, never a copy.
CREATE UNIQUE INDEX IF NOT EXISTS messages_idempotency
  ON messages (tenant_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS messages_due
  ON messages (next_attempt_at) WHERE status = 'QUEUED';

CREATE INDEX IF NOT EXISTS messages_provider_id
  ON messages (provider, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- Provider status callbacks, deduplicated by the provider's own event id so
-- a status transition is applied exactly once no matter how often the
-- provider retries the webhook.
CREATE TABLE IF NOT EXISTS delivery_events (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider            TEXT NOT NULL,
  provider_event_id   TEXT NOT NULL,
  provider_message_id TEXT NOT NULL,
  event_type          TEXT NOT NULL CHECK (event_type IN ('delivered','bounced','failed')),
  occurred_at         TIMESTAMPTZ NOT NULL,
  applied             BOOLEAN NOT NULL DEFAULT false,
  received_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_event_id)
);
`;
