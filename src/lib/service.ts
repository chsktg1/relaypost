import { createHmac, timingSafeEqual } from "node:crypto";
import { pool } from "./db";
import { renderTemplate, TemplateRenderError } from "./templates";
import type { NotificationProvider } from "./providers";
import { localToUtc, utcToLocalParts } from "./tz";

export type Channel = "email" | "sms" | "push";
export type MessageStatus =
  | "QUEUED"
  | "SENDING"
  | "SENT"
  | "DELIVERED"
  | "FAILED"
  | "SUPPRESSED";

export interface Message {
  id: number;
  tenantId: number;
  channel: Channel;
  toAddress: string;
  subject: string | null;
  body: string;
  status: MessageStatus;
  idempotencyKey: string | null;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: Date;
  provider: string | null;
  providerMessageId: string | null;
  lastError: string | null;
}

export class NotFoundError extends Error {
  constructor(message = "not found") {
    super(message);
    this.name = "NotFoundError";
  }
}

export class RateLimitError extends Error {
  constructor(message = "rate limit exceeded") {
    super(message);
    this.name = "RateLimitError";
  }
}

export { TemplateRenderError };

function rowToMessage(r: Record<string, unknown>): Message {
  return {
    id: Number(r.id),
    tenantId: Number(r.tenant_id),
    channel: r.channel as Channel,
    toAddress: String(r.to_address),
    subject: (r.subject as string | null) ?? null,
    body: String(r.body),
    status: r.status as MessageStatus,
    idempotencyKey: (r.idempotency_key as string | null) ?? null,
    attempts: Number(r.attempts),
    maxAttempts: Number(r.max_attempts),
    nextAttemptAt: new Date(r.next_attempt_at as string),
    provider: (r.provider as string | null) ?? null,
    providerMessageId: (r.provider_message_id as string | null) ?? null,
    lastError: (r.last_error as string | null) ?? null,
  };
}

const SELECT_MSG = `
  SELECT id, tenant_id, channel, to_address, subject, body, status,
         idempotency_key, attempts, max_attempts, next_attempt_at, provider,
         provider_message_id, last_error
  FROM messages`;

export interface EnqueueRequest {
  tenantId: number;
  channel: Channel;
  toAddress: string;
  templateKey?: string;
  subject?: string;
  body?: string;
  variables?: Record<string, string | number>;
  idempotencyKey?: string;
  maxAttempts?: number;
  /** Evaluation instant for quiet hours; defaults to now. Exposed for tests. */
  now?: Date;
}

interface PreferenceRow {
  email_opt_out: boolean;
  sms_opt_out: boolean;
  push_opt_out: boolean;
  quiet_start: string | null;
  quiet_end: string | null;
  timezone: string;
}

/**
 * If `now` falls inside the recipient's quiet hours, return the UTC instant
 * at which quiet hours end (the next local quiet_end). Otherwise null.
 * Quiet hours may wrap midnight (e.g. 22:00-07:00).
 */
export function quietHoursEnd(pref: PreferenceRow, now: Date): Date | null {
  if (!pref.quiet_start || !pref.quiet_end) return null;
  const [sh, sm] = pref.quiet_start.split(":").map(Number);
  const [eh, em] = pref.quiet_end.split(":").map(Number);
  const local = utcToLocalParts(pref.timezone, now);
  const nowMinutes = local.hour * 60 + local.minute;
  const startMinutes = sh * 60 + sm;
  const endMinutes = eh * 60 + em;
  const wraps = startMinutes > endMinutes;
  const inQuiet = wraps
    ? nowMinutes >= startMinutes || nowMinutes < endMinutes
    : nowMinutes >= startMinutes && nowMinutes < endMinutes;
  if (!inQuiet) return null;
  // Quiet ends today at quiet_end if we are before it, else tomorrow.
  const endToday = localToUtc(pref.timezone, local.year, local.month, local.day, eh, em);
  if (endToday.getTime() > now.getTime()) return endToday;
  const tomorrow = new Date(Date.UTC(local.year, local.month - 1, local.day + 1));
  return localToUtc(
    pref.timezone,
    tomorrow.getUTCFullYear(),
    tomorrow.getUTCMonth() + 1,
    tomorrow.getUTCDate(),
    eh,
    em,
  );
}

/**
 * Enqueue a notification. Idempotent per (tenant, idempotency key): a retry
 * returns the original message instead of creating a duplicate. Opted-out
 * recipients produce a SUPPRESSED message (recorded, never sent). During a
 * recipient's quiet hours the message is QUEUED with next_attempt_at set to
 * the end of quiet hours.
 */
export async function enqueueMessage(req: EnqueueRequest): Promise<Message> {
  const now = req.now ?? new Date();

  if (req.idempotencyKey) {
    const existing = await pool.query(
      `${SELECT_MSG} WHERE tenant_id = $1 AND idempotency_key = $2`,
      [req.tenantId, req.idempotencyKey],
    );
    if (existing.rowCount && existing.rowCount > 0) {
      return rowToMessage(existing.rows[0]);
    }
  }

  const tenant = await pool.query(
    `SELECT rate_limit_per_minute FROM tenants WHERE id = $1`,
    [req.tenantId],
  );
  if (tenant.rowCount === 0) throw new NotFoundError("tenant not found");
  const limit = Number(tenant.rows[0].rate_limit_per_minute);
  const recent = await pool.query(
    `SELECT count(*)::int AS n FROM messages
     WHERE tenant_id = $1 AND created_at > now() - interval '1 minute'`,
    [req.tenantId],
  );
  if (Number(recent.rows[0].n) >= limit) throw new RateLimitError();

  let subject = req.subject ?? null;
  let body = req.body ?? null;
  if (req.templateKey) {
    const tpl = await pool.query(
      `SELECT subject, body FROM templates
       WHERE tenant_id = $1 AND key = $2 AND channel = $3`,
      [req.tenantId, req.templateKey, req.channel],
    );
    if (tpl.rowCount === 0) throw new NotFoundError("template not found");
    const vars = req.variables ?? {};
    subject = tpl.rows[0].subject ? renderTemplate(String(tpl.rows[0].subject), vars) : null;
    body = renderTemplate(String(tpl.rows[0].body), vars);
  }
  if (body === null) throw new TemplateRenderError("either templateKey or body is required");

  let status: MessageStatus = "QUEUED";
  let nextAttemptAt = now;
  const prefRes = await pool.query(
    `SELECT email_opt_out, sms_opt_out, push_opt_out, quiet_start, quiet_end, timezone
     FROM recipient_preferences WHERE tenant_id = $1 AND address = $2`,
    [req.tenantId, req.toAddress],
  );
  if (prefRes.rowCount && prefRes.rowCount > 0) {
    const pref = prefRes.rows[0] as PreferenceRow;
    const optedOut =
      (req.channel === "email" && pref.email_opt_out) ||
      (req.channel === "sms" && pref.sms_opt_out) ||
      (req.channel === "push" && pref.push_opt_out);
    if (optedOut) {
      status = "SUPPRESSED";
    } else {
      const quietEnd = quietHoursEnd(pref, now);
      if (quietEnd) nextAttemptAt = quietEnd;
    }
  }

  try {
    const inserted = await pool.query(
      `INSERT INTO messages
         (tenant_id, channel, to_address, subject, body, status, idempotency_key,
          max_attempts, next_attempt_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id, tenant_id, channel, to_address, subject, body, status,
         idempotency_key, attempts, max_attempts, next_attempt_at, provider,
         provider_message_id, last_error`,
      [
        req.tenantId,
        req.channel,
        req.toAddress,
        subject,
        body,
        status,
        req.idempotencyKey ?? null,
        req.maxAttempts ?? 3,
        nextAttemptAt.toISOString(),
      ],
    );
    return rowToMessage(inserted.rows[0]);
  } catch (err) {
    if ((err as { code?: string }).code === "23505" && req.idempotencyKey) {
      const winner = await pool.query(
        `${SELECT_MSG} WHERE tenant_id = $1 AND idempotency_key = $2`,
        [req.tenantId, req.idempotencyKey],
      );
      if (winner.rowCount && winner.rowCount > 0) return rowToMessage(winner.rows[0]);
    }
    throw err;
  }
}

const BASE_BACKOFF_SECONDS = 30;

/** Exponential backoff after the given (1-based) failed attempt. */
export function backoffSeconds(attempt: number): number {
  return BASE_BACKOFF_SECONDS * 2 ** (attempt - 1);
}

/**
 * Claim and send due messages. Claiming uses FOR UPDATE SKIP LOCKED, so
 * concurrent workers never send the same message twice. A failed send is
 * retried with exponential backoff until max_attempts, then FAILED.
 * Returns the number of messages this call sent successfully.
 */
export async function processDue(
  provider: NotificationProvider,
  batchSize = 10,
): Promise<number> {
  const claimed = await pool.query(
    `UPDATE messages SET status = 'SENDING', updated_at = now()
     WHERE id IN (
       SELECT id FROM messages
       WHERE status = 'QUEUED' AND next_attempt_at <= now()
       ORDER BY next_attempt_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     RETURNING id, tenant_id, channel, to_address, subject, body, status,
       idempotency_key, attempts, max_attempts, next_attempt_at, provider,
       provider_message_id, last_error`,
    [batchSize],
  );

  let sent = 0;
  for (const row of claimed.rows) {
    const msg = rowToMessage(row);
    try {
      const result = await provider.send({
        id: msg.id,
        channel: msg.channel,
        toAddress: msg.toAddress,
        subject: msg.subject,
        body: msg.body,
      });
      await pool.query(
        `UPDATE messages SET status = 'SENT', attempts = attempts + 1,
           provider = $2, provider_message_id = $3, last_error = NULL,
           updated_at = now()
         WHERE id = $1`,
        [msg.id, provider.name, result.providerMessageId],
      );
      sent += 1;
    } catch (err) {
      const attempts = msg.attempts + 1;
      const message = err instanceof Error ? err.message : String(err);
      if (attempts >= msg.maxAttempts) {
        await pool.query(
          `UPDATE messages SET status = 'FAILED', attempts = $2, last_error = $3,
             provider = $4, updated_at = now()
           WHERE id = $1`,
          [msg.id, attempts, message, provider.name],
        );
      } else {
        await pool.query(
          `UPDATE messages SET status = 'QUEUED', attempts = $2, last_error = $3,
             provider = $4,
             next_attempt_at = now() + ($5 || ' seconds')::interval,
             updated_at = now()
           WHERE id = $1`,
          [msg.id, attempts, message, provider.name, String(backoffSeconds(attempts))],
        );
      }
    }
  }
  return sent;
}

/** The exact string a provider signs for a status callback. */
export function callbackSigningPayload(ev: {
  providerEventId: string;
  providerMessageId: string;
  eventType: string;
  occurredAt: string;
}): string {
  return [ev.providerEventId, ev.providerMessageId, ev.eventType, ev.occurredAt].join(".");
}

export function signCallback(
  secret: string,
  ev: { providerEventId: string; providerMessageId: string; eventType: string; occurredAt: string },
): string {
  return createHmac("sha256", secret).update(callbackSigningPayload(ev)).digest("hex");
}

export function verifyCallbackSignature(
  secret: string,
  ev: { providerEventId: string; providerMessageId: string; eventType: string; occurredAt: string },
  signature: string,
): boolean {
  const expected = signCallback(secret, ev);
  if (expected.length !== signature.length) return false;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

export interface CallbackEvent {
  providerEventId: string;
  providerMessageId: string;
  eventType: "delivered" | "bounced" | "failed";
  occurredAt: string;
}

export interface CallbackResult {
  duplicate: boolean;
  applied: boolean;
}

/**
 * Record and apply a provider status callback exactly once: the event row is
 * inserted under a unique (provider, provider_event_id) constraint, and only
 * the caller that wins the insert applies the status transition. Provider
 * retries of the same webhook are acknowledged as duplicates.
 */
export async function applyCallback(
  providerName: string,
  ev: CallbackEvent,
): Promise<CallbackResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      `INSERT INTO delivery_events
         (provider, provider_event_id, provider_message_id, event_type, occurred_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (provider, provider_event_id) DO NOTHING
       RETURNING id`,
      [providerName, ev.providerEventId, ev.providerMessageId, ev.eventType, ev.occurredAt],
    );
    if (inserted.rowCount === 0) {
      await client.query("COMMIT");
      return { duplicate: true, applied: false };
    }
    const msg = await client.query(
      `SELECT id, status FROM messages
       WHERE provider = $1 AND provider_message_id = $2 FOR UPDATE`,
      [providerName, ev.providerMessageId],
    );
    if (msg.rowCount === 0) {
      await client.query("ROLLBACK");
      throw new NotFoundError("no message for provider_message_id");
    }
    const current = String(msg.rows[0].status);
    let applied = false;
    if (ev.eventType === "delivered" && current === "SENT") {
      await client.query(
        `UPDATE messages SET status = 'DELIVERED', updated_at = now() WHERE id = $1`,
        [msg.rows[0].id],
      );
      applied = true;
    } else if (
      (ev.eventType === "bounced" || ev.eventType === "failed") &&
      current === "SENT"
    ) {
      await client.query(
        `UPDATE messages SET status = 'FAILED', last_error = $2, updated_at = now()
         WHERE id = $1`,
        [msg.rows[0].id, `provider reported ${ev.eventType}`],
      );
      applied = true;
    }
    await client.query(
      `UPDATE delivery_events SET applied = $3
       WHERE provider = $1 AND provider_event_id = $2`,
      [providerName, ev.providerEventId, applied],
    );
    await client.query("COMMIT");
    return { duplicate: false, applied };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function getMessage(id: number): Promise<Message> {
  const res = await pool.query(`${SELECT_MSG} WHERE id = $1`, [id]);
  if (res.rowCount === 0) throw new NotFoundError("message not found");
  return rowToMessage(res.rows[0]);
}
