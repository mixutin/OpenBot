/** GET /api/usage: token usage per day, person, agent and model, with cost estimates. Members see their own. */
import type { UsageRow } from "@openbot/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../../auth/guards.js";
import type { ServerContext } from "../../context.js";
import { badRequest } from "../../lib/errors.js";
import { estimateCostUsd } from "../../lib/pricing.js";
import { isAdmin } from "../../users/store.js";
import { parse } from "../validate.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Dates use the form YYYY-MM-DD.");
const query = z.object({ from: day.optional(), to: day.optional() });

interface Row {
  day: string;
  user_id: string;
  agent_id: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  requests: number;
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export function usageRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/usage", async (request): Promise<UsageRow[]> => {
    const me = requireUser(request);
    const q = parse(query, request.query);
    const to = q.to ?? isoDay(Date.now());
    const from = q.from ?? isoDay(Date.parse(to) - 29 * 86_400_000);
    if (from > to) throw badRequest("The start date must be on or before the end date.");
    const rows = isAdmin(me)
      ? ctx.db.all<Row>("SELECT * FROM usage_daily WHERE day BETWEEN ? AND ? ORDER BY day, model", from, to)
      : ctx.db.all<Row>("SELECT * FROM usage_daily WHERE day BETWEEN ? AND ? AND user_id = ? ORDER BY day, model", from, to, me.id);
    return rows.map((r) => {
      const tokens = {
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheWriteTokens: r.cache_write_tokens,
      };
      return {
        day: r.day,
        userId: r.user_id || null,
        agentId: r.agent_id || null,
        model: r.model,
        ...tokens,
        requests: r.requests,
        costUsd: estimateCostUsd(r.model, tokens),
      };
    });
  });
}
