/**
 * LLM proxy module: Fastify routes under /llm/* plus the per-run token
 * registry (ctx.llm). Loaded by the runtime module, which issues the tokens.
 */
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../context.js";
import type { ServerExtension } from "../index.js";
import { DEFAULT_UPSTREAM, LlmProxy } from "./proxy.js";
import { RunTokens } from "./tokens.js";

export { LlmProxy, DEFAULT_UPSTREAM, MAX_REQUEST_BYTES } from "./proxy.js";
export { RunTokens, tokenFromHeaders, type RunIdentity } from "./tokens.js";
export { recordUsage, SseReader, UsageCollector, type Usage } from "./usage.js";

export interface LlmService {
  tokens: RunTokens;
  proxy: LlmProxy;
}

declare module "../context.js" {
  interface ServerContext {
    /** Present once the LLM proxy is registered. */
    llm?: LlmService;
  }
}

/** Create the proxy and its routes once; later calls return the existing service. */
export function setupLlm(ctx: ServerContext, app: FastifyInstance): LlmService {
  if (ctx.llm) return ctx.llm;
  const log = ctx.log.child("llm");
  const tokens = new RunTokens();
  const proxy = new LlmProxy({
    db: ctx.db,
    log,
    tokens,
    apiKey: () => ctx.settings.anthropicApiKey(),
    upstream: () => ctx.config.anthropicBaseUrl || DEFAULT_UPSTREAM,
    // The admin's per-reply limit (agents/runner.ts MAX_BUDGET_SETTING), enforced here too.
    runBudgetUsd: () => {
      const v = ctx.settings.getValue<number | null>("agentMaxBudgetUsd", null);
      return typeof v === "number" && v > 0 ? v : null;
    },
    onUsage: (who, usage, cost) =>
      log.debug(`agent ${who.agentId} run ${who.runId}: ${usage.model} in=${usage.inputTokens} out=${usage.outputTokens} ~$${cost}`),
  });
  ctx.llm = { tokens, proxy };
  ctx.onClose(() => proxy.close());

  // Bodies stream straight through: no parsing, so Fastify's body limit doesn't apply.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_request, _payload, done) => done(null));
    scope.route({
      method: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      url: "/llm/*",
      handler: async (request, reply) => {
        reply.hijack();
        const path = request.raw.url!.replace(/^\/llm(?=\/|$)/, "") || "/";
        await proxy.handle(request.raw, reply.raw, path);
      },
    });
  });
  return ctx.llm;
}

export const register: ServerExtension = (ctx, app) => {
  setupLlm(ctx, app);
};
