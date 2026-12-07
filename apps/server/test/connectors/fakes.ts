/** Fakes for connector tests: an adapter that never touches the network and a recording runner. */
import type { ConnectorPlatform } from "@openbot/shared";
import type { AgentRunner, ExternalRequest, ExternalResult } from "../../src/agents/contracts.js";
import { ConnectorError, type Adapter, type AdapterFactory, type AdapterOptions, type IncomingMessage, type MessageHandler } from "../../src/connectors/types.js";

export class FakeAdapter implements Adapter {
  readonly maxMessageLength = 100;
  readonly formatting = "Fake markdown";
  accountName = "FakeBot#0001";
  handler: MessageHandler | undefined;
  started = 0;
  stopped = 0;
  constructor(
    readonly platform: ConnectorPlatform,
    readonly options: AdapterOptions,
  ) {}
  async start(handler: MessageHandler): Promise<void> {
    this.started++;
    const token = this.options.secrets.token ?? this.options.secrets.botToken ?? "";
    if (token.includes("bad")) throw new ConnectorError("Discord rejected the token");
    this.handler = handler;
  }
  async stop(): Promise<void> {
    this.stopped++;
  }
}

/** Collects every adapter it builds. */
export function fakeFactory(): { factory: AdapterFactory; adapters: FakeAdapter[] } {
  const adapters: FakeAdapter[] = [];
  return {
    adapters,
    factory: async (platform, options) => {
      const a = new FakeAdapter(platform, options);
      adapters.push(a);
      return a;
    },
  };
}

export class FakeRunner implements AgentRunner {
  calls: ExternalRequest[] = [];
  reply: (req: ExternalRequest) => Promise<ExternalResult> | ExternalResult = (req) => ({ text: `echo: ${req.author.name}` });
  async runExternal(req: ExternalRequest): Promise<ExternalResult> {
    this.calls.push(req);
    return this.reply(req);
  }
  stopAgent(): void {}
  activeRuns(): number {
    return 0;
  }
}

export interface Sent {
  sent: string[];
  typing: number;
  done: number;
}

/** A message as an adapter would deliver it, with a recording response handle. */
export function incoming(overrides: Partial<IncomingMessage> = {}): IncomingMessage & { log: Sent } {
  const log: Sent = { sent: [], typing: 0, done: 0 };
  return {
    platform: "discord",
    id: "m1",
    serverId: "900000000000000001",
    conversationId: "800000000000000001",
    author: { id: "123456789012345678", name: "Alice" },
    text: "hello",
    isDirect: false,
    mentionsBot: true,
    repliesToBot: false,
    respond: {
      send: async (text) => {
        log.sent.push(text);
      },
      typing: async () => {
        log.typing++;
      },
      done: async () => {
        log.done++;
      },
    },
    ...overrides,
    log,
  };
}

export const DISCORD_TOKEN = `${"A".repeat(26)}.${"b".repeat(6)}.${"c".repeat(38)}`;
export const ALICE = "123456789012345678";
export const BOB = "223456789012345678";
