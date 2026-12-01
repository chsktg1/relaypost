import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { pool } from "@/lib/db";
import { SCHEMA_SQL } from "@/lib/schema";
import { buildApp } from "@/server";
import { FakeProvider, type NotificationProvider, type OutboundMessage, type ProviderSendResult } from "@/lib/providers";
import {
  applyCallback,
  backoffSeconds,
  enqueueMessage,
  processDue,
  quietHoursEnd,
  signCallback,
} from "@/lib/service";

/** Lets a test swap the active provider without rebuilding the app. */
class DelegatingProvider implements NotificationProvider {
  readonly name = "fake";
  inner: FakeProvider = new FakeProvider();
  async send(message: OutboundMessage): Promise<ProviderSendResult> {
    return this.inner.send(message);
  }
}

const provider = new DelegatingProvider();
const SECRET = "test-secret";
let app: FastifyInstance;
let tenantId: number;

async function makeTenant(rateLimit = 100): Promise<number> {
  const res = await pool.query(
    `INSERT INTO tenants (name, rate_limit_per_minute) VALUES ('T', $1) RETURNING id`,
    [rateLimit],
  );
  return Number(res.rows[0].id);
}

beforeAll(async () => {
  await pool.query(SCHEMA_SQL);
  app = buildApp({ provider, callbackSecret: SECRET });
  await app.ready();
});

beforeEach(async () => {
  await pool.query(
    `TRUNCATE delivery_events, messages, recipient_preferences, templates, tenants
     RESTART IDENTITY CASCADE`,
  );
  provider.inner = new FakeProvider();
  tenantId = await makeTenant();
});

const postMessage = (body: Record<string, unknown>, tenant = tenantId) =>
  app.inject({
    method: "POST",
    url: "/v1/messages",
    headers: { "x-tenant-id": String(tenant) },
    payload: body,
  });

describe("enqueue and templates", () => {
  it("renders a template with variables and queues the message", async () => {
    await pool.query(
      `INSERT INTO templates (tenant_id, key, channel, body)
       VALUES ($1, 'order_shipped', 'sms', 'Hi {{name}}, order {{orderId}} shipped.')`,
      [tenantId],
    );
    const res = await postMessage({
      channel: "sms",
      to: "+15551234567",
      templateKey: "order_shipped",
      variables: { name: "Pat", orderId: "A123" },
    });
    expect(res.statusCode).toBe(201);
    const { message } = res.json() as { message: { body: string; status: string } };
    expect(message.body).toBe("Hi Pat, order A123 shipped.");
    expect(message.status).toBe("QUEUED");
  });

  it("rejects a template render with a missing variable", async () => {
    await pool.query(
      `INSERT INTO templates (tenant_id, key, channel, body)
       VALUES ($1, 'order_shipped', 'sms', 'Hi {{name}}, order {{orderId}} shipped.')`,
      [tenantId],
    );
    const res = await postMessage({
      channel: "sms",
      to: "+15551234567",
      templateKey: "order_shipped",
      variables: { name: "Pat" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("10 parallel sends with the same idempotency key create exactly one message", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        postMessage({
          channel: "email",
          to: "pat@example.com",
          body: "hello",
          idempotencyKey: "welcome-1",
        }),
      ),
    );
    const ids = new Set(
      responses.map((r) => (r.json() as { message: { id: number } }).message.id),
    );
    expect(ids.size).toBe(1);
    const count = await pool.query(
      `SELECT count(*)::int AS n FROM messages WHERE idempotency_key = 'welcome-1'`,
    );
    expect(count.rows[0].n).toBe(1);
  });

  it("enforces the per-tenant rate limit", async () => {
    const limited = await makeTenant(3);
    for (let i = 0; i < 3; i++) {
      const res = await postMessage({ channel: "email", to: "a@b.c", body: `m${i}` }, limited);
      expect(res.statusCode).toBe(201);
    }
    const fourth = await postMessage({ channel: "email", to: "a@b.c", body: "m4" }, limited);
    expect(fourth.statusCode).toBe(429);
  });
});

describe("preferences: opt-outs and quiet hours", () => {
  it("suppresses messages to an opted-out recipient and never sends them", async () => {
    await pool.query(
      `INSERT INTO recipient_preferences (tenant_id, address, sms_opt_out)
       VALUES ($1, '+15550000000', true)`,
      [tenantId],
    );
    const res = await postMessage({ channel: "sms", to: "+15550000000", body: "promo" });
    const { message } = res.json() as { message: { status: string } };
    expect(message.status).toBe("SUPPRESSED");
    const sent = await processDue(provider);
    expect(sent).toBe(0);
    expect(provider.inner.calls).toHaveLength(0);
  });

  it("computes quiet-hours end across midnight", () => {
    const pref = {
      email_opt_out: false,
      sms_opt_out: false,
      push_opt_out: false,
      quiet_start: "22:00",
      quiet_end: "07:00",
      timezone: "America/New_York",
    };
    // 2026-12-08T04:30Z = Dec 7, 23:30 EST: inside quiet hours.
    const end = quietHoursEnd(pref, new Date("2026-12-08T04:30:00.000Z"));
    expect(end?.toISOString()).toBe("2026-12-08T12:00:00.000Z"); // 07:00 EST
    // 2026-12-08T15:00Z = 10:00 EST: outside quiet hours.
    expect(quietHoursEnd(pref, new Date("2026-12-08T15:00:00.000Z"))).toBeNull();
    // 2026-12-08T06:30Z = Dec 8, 01:30 EST: inside, ends same local morning.
    const end2 = quietHoursEnd(pref, new Date("2026-12-08T06:30:00.000Z"));
    expect(end2?.toISOString()).toBe("2026-12-08T12:00:00.000Z");
  });

  it("defers a message during quiet hours until quiet hours end", async () => {
    await pool.query(
      `INSERT INTO recipient_preferences (tenant_id, address, quiet_start, quiet_end, timezone)
       VALUES ($1, '+15551111111', '22:00', '07:00', 'America/New_York')`,
      [tenantId],
    );
    const msg = await enqueueMessage({
      tenantId,
      channel: "sms",
      toAddress: "+15551111111",
      body: "your order shipped",
      now: new Date("2026-12-08T04:30:00.000Z"), // 23:30 EST, in quiet hours
    });
    expect(msg.status).toBe("QUEUED");
    expect(msg.nextAttemptAt.toISOString()).toBe("2026-12-08T12:00:00.000Z");
    expect(await processDue(provider)).toBe(0);
    await pool.query(
      `UPDATE messages SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [msg.id],
    );
    expect(await processDue(provider)).toBe(1);
    expect(provider.inner.calls).toHaveLength(1);
  });
});

describe("delivery worker", () => {
  it("retries with exponential backoff and eventually sends", async () => {
    expect(backoffSeconds(1)).toBe(30);
    expect(backoffSeconds(2)).toBe(60);
    expect(backoffSeconds(3)).toBe(120);
    provider.inner = new FakeProvider({ failTimes: 2 });
    const msg = await enqueueMessage({
      tenantId,
      channel: "email",
      toAddress: "pat@example.com",
      body: "receipt",
    });
    expect(await processDue(provider)).toBe(0);
    let row = await pool.query(`SELECT status, attempts FROM messages WHERE id = $1`, [msg.id]);
    expect(row.rows[0]).toMatchObject({ status: "QUEUED", attempts: 1 });
    await pool.query(
      `UPDATE messages SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [msg.id],
    );
    expect(await processDue(provider)).toBe(0);
    row = await pool.query(`SELECT status, attempts FROM messages WHERE id = $1`, [msg.id]);
    expect(row.rows[0]).toMatchObject({ status: "QUEUED", attempts: 2 });
    await pool.query(
      `UPDATE messages SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [msg.id],
    );
    expect(await processDue(provider)).toBe(1);
    row = await pool.query(
      `SELECT status, attempts, provider_message_id FROM messages WHERE id = $1`,
      [msg.id],
    );
    expect(row.rows[0].status).toBe("SENT");
    expect(row.rows[0].attempts).toBe(3);
    expect(row.rows[0].provider_message_id).toContain("fake-");
  });

  it("marks a message FAILED after max attempts", async () => {
    provider.inner = new FakeProvider({ failForever: true });
    const msg = await enqueueMessage({
      tenantId,
      channel: "email",
      toAddress: "pat@example.com",
      body: "receipt",
      maxAttempts: 2,
    });
    await processDue(provider);
    await pool.query(
      `UPDATE messages SET next_attempt_at = now() - interval '1 second' WHERE id = $1`,
      [msg.id],
    );
    await processDue(provider);
    const row = await pool.query(`SELECT status, attempts FROM messages WHERE id = $1`, [msg.id]);
    expect(row.rows[0]).toMatchObject({ status: "FAILED", attempts: 2 });
  });

  it("two concurrent workers never send the same message twice", async () => {
    provider.inner = new FakeProvider({ delayMs: 50 });
    for (let i = 0; i < 5; i++) {
      await enqueueMessage({
        tenantId,
        channel: "email",
        toAddress: "pat@example.com",
        body: `message ${i}`,
      });
    }
    const [a, b] = await Promise.all([processDue(provider, 5), processDue(provider, 5)]);
    expect(a + b).toBe(5);
    expect(provider.inner.calls).toHaveLength(5);
    const ids = provider.inner.calls.map((c) => c.id);
    expect(new Set(ids).size).toBe(5);
  });
});

describe("provider callbacks", () => {
  async function sentMessage(): Promise<{ id: number; providerMessageId: string }> {
    const msg = await enqueueMessage({
      tenantId,
      channel: "sms",
      toAddress: "+15551234567",
      body: "your code is 123456",
    });
    await processDue(provider);
    const row = await pool.query(
      `SELECT provider_message_id FROM messages WHERE id = $1`,
      [msg.id],
    );
    return { id: msg.id, providerMessageId: String(row.rows[0].provider_message_id) };
  }

  const callbackPayload = (providerMessageId: string, eventId: string) => ({
    providerEventId: eventId,
    providerMessageId,
    eventType: "delivered" as const,
    occurredAt: "2026-12-08T15:00:00.000Z",
  });

  it("applies a signed delivered callback exactly once, even when retried", async () => {
    const { id, providerMessageId } = await sentMessage();
    const payload = callbackPayload(providerMessageId, "evt-1");
    const signature = signCallback(SECRET, payload);
    const first = await app.inject({
      method: "POST",
      url: "/v1/callbacks/fake",
      headers: { "x-signature": signature },
      payload,
    });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ duplicate: false, applied: true });
    const second = await app.inject({
      method: "POST",
      url: "/v1/callbacks/fake",
      headers: { "x-signature": signature },
      payload,
    });
    expect(second.json()).toMatchObject({ duplicate: true, applied: false });
    const row = await pool.query(`SELECT status FROM messages WHERE id = $1`, [id]);
    expect(row.rows[0].status).toBe("DELIVERED");
    const events = await pool.query(`SELECT count(*)::int AS n FROM delivery_events`);
    expect(events.rows[0].n).toBe(1);
  });

  it("8 concurrent identical callbacks record one event and apply once", async () => {
    const { id, providerMessageId } = await sentMessage();
    const payload = callbackPayload(providerMessageId, "evt-race");
    const results = await Promise.all(
      Array.from({ length: 8 }, () => applyCallback("fake", payload)),
    );
    expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
    expect(results.filter((r) => r.applied)).toHaveLength(1);
    const events = await pool.query(`SELECT count(*)::int AS n FROM delivery_events`);
    expect(events.rows[0].n).toBe(1);
    const row = await pool.query(`SELECT status FROM messages WHERE id = $1`, [id]);
    expect(row.rows[0].status).toBe("DELIVERED");
  });

  it("rejects a forged callback signature and records nothing", async () => {
    const { providerMessageId } = await sentMessage();
    const payload = callbackPayload(providerMessageId, "evt-forged");
    const res = await app.inject({
      method: "POST",
      url: "/v1/callbacks/fake",
      headers: { "x-signature": "0".repeat(64) },
      payload,
    });
    expect(res.statusCode).toBe(401);
    const events = await pool.query(`SELECT count(*)::int AS n FROM delivery_events`);
    expect(events.rows[0].n).toBe(0);
  });

  it("marks a message FAILED on a bounced callback", async () => {
    const { id, providerMessageId } = await sentMessage();
    const payload = {
      providerEventId: "evt-bounce",
      providerMessageId,
      eventType: "bounced" as const,
      occurredAt: "2026-12-08T15:05:00.000Z",
    };
    const signature = signCallback(SECRET, payload);
    const res = await app.inject({
      method: "POST",
      url: "/v1/callbacks/fake",
      headers: { "x-signature": signature },
      payload,
    });
    expect(res.json()).toMatchObject({ duplicate: false, applied: true });
    const row = await pool.query(`SELECT status FROM messages WHERE id = $1`, [id]);
    expect(row.rows[0].status).toBe("FAILED");
  });
});
