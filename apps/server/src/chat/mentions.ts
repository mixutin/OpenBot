/** Resolve @handles in text to people and agents. */
import { extractMentions, type MemberRef } from "@openbot/shared";
import type { Db } from "../db/index.js";

export function resolveMentions(db: Db, text: string): MemberRef[] {
  const out: MemberRef[] = [];
  for (const handle of extractMentions(text)) {
    const user = db.get<{ id: string }>("SELECT id FROM users WHERE handle = ? AND disabled_at IS NULL", handle);
    if (user) {
      out.push({ type: "user", id: user.id });
      continue;
    }
    const agent = db.get<{ id: string }>("SELECT id FROM agents WHERE handle = ? AND deleted_at IS NULL", handle);
    if (agent) out.push({ type: "agent", id: agent.id });
  }
  return out;
}
