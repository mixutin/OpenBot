/**
 * Terminal adapter: chat with the bot in your shell. Every line you type is a
 * direct message from "you". Handy for trying OpenBot without any chat
 * platform, and works the same on Windows, macOS and Linux.
 */
import readline from "node:readline";
import type { Adapter, MessageHandler } from "../core/types.js";

export interface ConsoleAdapterOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  userName?: string;
  botName?: string;
  /** Called when the user closes the input (Ctrl+D / Ctrl+Z, or typing /exit). */
  onClose?: () => void;
}

export class ConsoleAdapter implements Adapter {
  readonly platform = "console";
  readonly maxMessageLength = 4000;
  readonly formatting = "a plain terminal; light markdown (lists, `code`, ``` blocks) is fine, no tables or images";
  private rl: readline.Interface | undefined;
  private counter = 0;
  private busy = 0;

  constructor(private readonly opts: ConsoleAdapterOptions = {}) {}

  private write(text: string): void {
    (this.opts.output ?? process.stdout).write(text);
  }

  async start(handler: MessageHandler): Promise<void> {
    const input = this.opts.input ?? process.stdin;
    const userName = this.opts.userName ?? "you";
    const botName = this.opts.botName ?? "OpenBot";
    const rl = readline.createInterface({ input, output: this.opts.output ?? process.stdout, terminal: false });
    this.rl = rl;
    this.write(`Chatting with ${botName}. Type a message and press Enter. /help for commands, /exit to quit.\n> `);
    rl.on("line", (line) => {
      const text = line.trim();
      if (!text) {
        this.write("> ");
        return;
      }
      if (text === "/exit" || text === "/quit") {
        rl.close();
        return;
      }
      const id = String(++this.counter);
      this.busy++;
      void handler({
        platform: this.platform,
        id,
        conversationId: "terminal",
        author: { id: "local", name: userName },
        text,
        isDirect: true,
        mentionsBot: true,
        repliesToBot: false,
        timestamp: new Date(),
        respond: {
          send: async (chunk) => {
            this.write(`\n${botName}: ${chunk}\n`);
          },
          typing: async () => {
            this.write(".");
          },
        },
      })
        .catch((err: unknown) => this.write(`\n[error] ${(err as Error).message}\n`))
        .finally(() => {
          this.busy--;
          this.write("> ");
        });
    });
    rl.on("close", () => {
      this.rl = undefined;
      this.opts.onClose?.();
    });
  }

  /** Number of messages still being answered. */
  get pending(): number {
    return this.busy;
  }

  async stop(): Promise<void> {
    this.rl?.close();
    this.rl = undefined;
  }
}
