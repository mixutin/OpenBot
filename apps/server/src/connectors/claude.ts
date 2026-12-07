/**
 * The AI backend: Claude Code, driven through the Claude Agent SDK.
 *
 * Every reply runs Claude Code headless with a locked-down configuration:
 * - only the read-only web tools (WebSearch, WebFetch) exist; no shell, no file access,
 * - permission mode "dontAsk" plus a canUseTool guard deny anything else,
 * - none of the operator's own Claude Code settings, CLAUDE.md, hooks, plugins or MCP servers load,
 * - the working folder is an empty folder inside OpenBot's data folder.
 * Chat users are strangers, so the bot must never be able to touch the host.
 */
import fs from "node:fs";
import path from "node:path";
import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "./config.js";
import type { Logger } from "../lib/logger.js";
import type { Brain, BrainAnswer, BrainRequest } from "./types.js";

export class BrainError extends Error {
  override name = "BrainError";
  constructor(
    message: string,
    /** Short machine-readable reason, e.g. "timeout", "budget", "max_turns", "auth", "error". */
    readonly reason: string,
  ) {
    super(message);
  }
}

/** Signature of the SDK's `query`, so tests can inject a fake. */
export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

export interface ClaudeCodeBrainOptions {
  config: Config["claude"];
  /** Empty folder Claude Code runs in. */
  workDir: string;
  log: Logger;
  queryFn?: QueryFn;
}

const AUTH_HINT =
  "Claude Code is not signed in. Set ANTHROPIC_API_KEY, or run `claude` once and sign in, then restart OpenBot.";

export class ClaudeCodeBrain implements Brain {
  private readonly queryFn: QueryFn;

  constructor(private readonly opts: ClaudeCodeBrainOptions) {
    this.queryFn = opts.queryFn ?? (query as unknown as QueryFn);
    fs.mkdirSync(opts.workDir, { recursive: true });
  }

  /** Options passed to the SDK. Exposed for tests and `openbot doctor`. */
  buildOptions(req: Pick<BrainRequest, "systemPrompt" | "resumeSessionId">, abortController: AbortController): Options {
    const c = this.opts.config;
    const allowed = new Set<string>(c.tools);
    const options: Options = {
      model: c.model,
      effort: c.effort,
      thinking: { type: "adaptive" },
      systemPrompt: req.systemPrompt,
      // The base tool set: only what the config allows (default: WebSearch, WebFetch).
      tools: [...allowed],
      allowedTools: [...allowed],
      permissionMode: "dontAsk",
      canUseTool: async (toolName) =>
        allowed.has(toolName)
          ? { behavior: "allow" }
          : { behavior: "deny", message: `The ${toolName} tool is not available in this chat bot.` },
      // Do not load the operator's ~/.claude settings, project CLAUDE.md, hooks or MCP servers.
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      cwd: this.opts.workDir,
      maxTurns: c.maxTurns,
      abortController,
      persistSession: true,
      stderr: (data: string) => this.opts.log.debug("claude:", data.trimEnd()),
    };
    if (c.maxBudgetUsdPerReply > 0) options.maxBudgetUsd = c.maxBudgetUsdPerReply;
    if (c.fallbackModel) options.fallbackModel = c.fallbackModel;
    if (c.executablePath) options.pathToClaudeCodeExecutable = c.executablePath;
    if (req.resumeSessionId) options.resume = req.resumeSessionId;
    return options;
  }

  async ask(req: BrainRequest): Promise<BrainAnswer> {
    try {
      return await this.run(req);
    } catch (err) {
      // A saved session can disappear (data folder wiped, Claude Code upgraded).
      // Retry once as a fresh conversation rather than failing the user.
      if (req.resumeSessionId && !(err instanceof BrainError && (err.reason === "timeout" || err.reason === "aborted" || err.reason === "auth"))) {
        this.opts.log.warn(`Could not resume session ${req.resumeSessionId}; starting a new one.`, (err as Error).message);
        return await this.run({ ...req, resumeSessionId: undefined });
      }
      throw err;
    }
  }

  private async run(req: BrainRequest): Promise<BrainAnswer> {
    const abortController = new AbortController();
    const timeoutMs = this.opts.config.timeoutSeconds * 1000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      abortController.abort();
    }, timeoutMs);
    timer.unref?.();
    const onAbort = () => abortController.abort();
    if (req.signal?.aborted) abortController.abort();
    req.signal?.addEventListener("abort", onAbort, { once: true });

    let sessionId: string | undefined;
    let lastAssistantText = "";
    try {
      const stream = this.queryFn({ prompt: req.prompt, options: this.buildOptions(req, abortController) });
      for await (const message of stream) {
        if ("session_id" in message && typeof message.session_id === "string" && message.session_id) {
          sessionId = message.session_id;
        }
        if (message.type === "assistant" && message.parent_tool_use_id === null) {
          const text = message.message.content
            .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
            .map((b) => b.text)
            .join("");
          if (text.trim()) lastAssistantText = text;
          if (message.error === "authentication_failed" || message.error === "billing_error") {
            throw new BrainError(AUTH_HINT, "auth");
          }
        }
        if (message.type === "result") {
          if (message.subtype === "success") {
            if (message.is_error) {
              const text = message.result || "Claude Code returned an error.";
              const reason = /auth|log ?in|api key|credential/i.test(text) ? "auth" : "error";
              throw new BrainError(reason === "auth" ? `${AUTH_HINT} (${text})` : text, reason);
            }
            return { text: message.result.trim(), sessionId, costUsd: message.total_cost_usd };
          }
          // Out of turns or budget: use whatever the model managed to say, if anything.
          const reason =
            message.subtype === "error_max_turns" ? "max_turns" : message.subtype === "error_max_budget_usd" ? "budget" : "error";
          if ((reason === "max_turns" || reason === "budget") && lastAssistantText.trim()) {
            return { text: lastAssistantText.trim(), sessionId, costUsd: message.total_cost_usd };
          }
          const details = message.errors?.join("; ") || message.subtype;
          throw new BrainError(`Claude Code stopped: ${details}`, reason);
        }
      }
      throw new BrainError("Claude Code ended without an answer.", "error");
    } catch (err) {
      if (timedOut) throw new BrainError(`No answer within ${this.opts.config.timeoutSeconds} seconds.`, "timeout");
      if (req.signal?.aborted) throw new BrainError("Request cancelled.", "aborted");
      if (err instanceof BrainError) throw err;
      const msg = (err as Error)?.message ?? String(err);
      if (/auth|log ?in|api key|credential|401/i.test(msg)) throw new BrainError(`${AUTH_HINT} (${msg})`, "auth");
      throw new BrainError(msg, "error");
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onAbort);
    }
  }
}

/** The empty folder Claude Code runs in, inside the data folder. */
export function workDirFor(dataDir: string): string {
  return path.join(dataDir, "workspace");
}
