import Fastify, { type FastifyInstance } from "fastify";
import {
  applyCallback,
  enqueueMessage,
  getMessage,
  NotFoundError,
  RateLimitError,
  TemplateRenderError,
  verifyCallbackSignature,
  type CallbackEvent,
  type Channel,
} from "./lib/service";
import type { NotificationProvider } from "./lib/providers";

export interface AppOptions {
  provider: NotificationProvider;
  /** Shared secret used to verify provider status callbacks. */
  callbackSecret: string;
}

export function buildApp(opts: AppOptions): FastifyInstance {
  const app = Fastify({ logger: false });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof NotFoundError) {
      return reply.status(404).send({ error: err.message });
    }
    if (err instanceof RateLimitError) {
      return reply.status(429).send({ error: err.message });
    }
    if (err instanceof TemplateRenderError) {
      return reply.status(400).send({ error: err.message });
    }
    app.log.error(err);
    return reply.status(500).send({ error: "internal error" });
  });

  app.get("/health", async () => ({ ok: true }));

  /**
   * POST /v1/messages — enqueue a notification.
   * Header: x-tenant-id. Body: channel, to, and either templateKey+variables
   * or subject/body, plus an optional idempotencyKey.
   */
  app.post("/v1/messages", async (req, reply) => {
    const tenantId = Number(req.headers["x-tenant-id"]);
    if (!tenantId) return reply.status(400).send({ error: "x-tenant-id header is required" });
    const body = (req.body ?? {}) as Record<string, unknown>;
    const message = await enqueueMessage({
      tenantId,
      channel: String(body.channel) as Channel,
      toAddress: String(body.to ?? ""),
      templateKey: body.templateKey ? String(body.templateKey) : undefined,
      subject: body.subject ? String(body.subject) : undefined,
      body: body.body ? String(body.body) : undefined,
      variables: (body.variables as Record<string, string | number>) ?? undefined,
      idempotencyKey: body.idempotencyKey ? String(body.idempotencyKey) : undefined,
      maxAttempts: body.maxAttempts ? Number(body.maxAttempts) : undefined,
    });
    return reply.status(201).send({ message });
  });

  app.get("/v1/messages/:id", async (req) => {
    const { id } = req.params as { id: string };
    return { message: await getMessage(Number(id)) };
  });

  /**
   * POST /v1/callbacks/:provider — provider status webhook.
   * Requires header x-signature: hex HMAC-SHA256 of
   * "providerEventId.providerMessageId.eventType.occurredAt" with the
   * configured callback secret.
   */
  app.post("/v1/callbacks/:provider", async (req, reply) => {
    const { provider } = req.params as { provider: string };
    const ev = (req.body ?? {}) as CallbackEvent;
    const signature = String(req.headers["x-signature"] ?? "");
    if (!verifyCallbackSignature(opts.callbackSecret, ev, signature)) {
      return reply.status(401).send({ error: "invalid signature" });
    }
    const result = await applyCallback(provider, ev);
    return reply.status(200).send(result);
  });

  return app;
}
