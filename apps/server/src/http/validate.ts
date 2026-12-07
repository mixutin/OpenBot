/** Parse request input with zod; failures become 400 errors with a readable message. */
import type { z } from "zod";
import { badRequest } from "../lib/errors.js";

export function parse<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const res = schema.safeParse(data ?? {});
  if (res.success) return res.data;
  const issue = res.error.issues[0]!;
  const field = issue.path.map(String).join(".");
  throw badRequest(field && !issue.message.includes(field) ? `${field}: ${issue.message}` : issue.message);
}

/** { ok: true } for endpoints that only confirm success. */
export const OK = { ok: true } as const;
