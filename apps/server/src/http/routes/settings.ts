/** Workspace settings (admins). Secrets are write-only. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../../auth/guards.js";
import type { ServerContext } from "../../context.js";
import { parse } from "../validate.js";

const patchSchema = z.object({
  workspaceName: z.string().trim().min(1, "Enter a workspace name.").max(80, "Workspace names can be up to 80 characters.").optional(),
  defaultModel: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:\-[\]]{0,99}$/, "Enter a model id, like claude-opus-5-5.")
    .optional(),
  agentHopLimit: z.number().int().min(0, "The hop limit can't be negative.").max(20, "The hop limit can be at most 20.").optional(),
  anthropicApiKey: z.string().max(500).optional(),
  phone: z
    .object({
      provider: z.enum(["none", "twilio", "telnyx"]).optional(),
      number: z
        .string()
        .trim()
        .regex(/^(\+[1-9]\d{6,14})?$/, "Enter the phone number in international format, like +358401234567.")
        .optional(),
      accountSid: z.string().max(200).optional(),
      authToken: z.string().max(500).optional(),
      apiKey: z.string().max(500).optional(),
    })
    .optional(),
});

export function settingsRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/settings", async (request) => {
    requireAdmin(request);
    return ctx.settings.get();
  });

  app.patch("/api/settings", async (request) => {
    requireAdmin(request);
    return ctx.settings.update(parse(patchSchema, request.body));
  });
}
