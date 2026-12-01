export interface OutboundMessage {
  id: number;
  channel: "email" | "sms" | "push";
  toAddress: string;
  subject: string | null;
  body: string;
}

export interface ProviderSendResult {
  providerMessageId: string;
}

export interface NotificationProvider {
  readonly name: string;
  send(message: OutboundMessage): Promise<ProviderSendResult>;
}

/** Development provider: "sends" by logging and returns a synthetic id. */
export class LogProvider implements NotificationProvider {
  readonly name = "log";
  private counter = 0;

  async send(message: OutboundMessage): Promise<ProviderSendResult> {
    this.counter += 1;
    console.log(
      `[relaypost:log] ${message.channel} to ${message.toAddress}: ${message.body.slice(0, 80)}`,
    );
    return { providerMessageId: `log-${message.id}-${this.counter}` };
  }
}

/**
 * Deterministic provider for tests and demos: can be told to fail the next N
 * sends, fail forever, or delay, and records every call it receives.
 */
export class FakeProvider implements NotificationProvider {
  readonly name: string;
  readonly calls: OutboundMessage[] = [];
  private failuresRemaining: number;
  private readonly failForever: boolean;
  private readonly delayMs: number;
  private counter = 0;

  constructor(
    opts: {
      name?: string;
      failTimes?: number;
      failForever?: boolean;
      delayMs?: number;
    } = {},
  ) {
    this.name = opts.name ?? "fake";
    this.failuresRemaining = opts.failTimes ?? 0;
    this.failForever = opts.failForever ?? false;
    this.delayMs = opts.delayMs ?? 0;
  }

  async send(message: OutboundMessage): Promise<ProviderSendResult> {
    this.calls.push(message);
    if (this.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.delayMs));
    }
    if (this.failForever || this.failuresRemaining > 0) {
      if (this.failuresRemaining > 0) this.failuresRemaining -= 1;
      throw new Error("provider temporarily unavailable");
    }
    this.counter += 1;
    return { providerMessageId: `fake-${message.id}-${this.counter}` };
  }
}
