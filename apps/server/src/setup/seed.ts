/**
 * First-run data: the owner, #general and the "OpenBot" agent.
 * Individual mode seeds on start; enterprise mode seeds through POST /api/setup.
 */
import os from "node:os";
import { DEFAULT_MODEL, type AgentCapabilities, type RuntimeKind } from "@openbot/shared";
import { generatePassword, hashPassword } from "../auth/crypto.js";
import type { ServerContext } from "../context.js";
import { conflict } from "../lib/errors.js";
import type { UserRow } from "../users/store.js";

export const GENERAL_CHANNEL = "general";
export const LOCAL_OWNER_EMAIL = "owner@localhost";

function localUserName(): string {
  try {
    const name = os.userInfo().username.trim();
    return name || "Owner";
  } catch {
    return "Owner";
  }
}

/** Create #general, the OpenBot agent (in #general) and a DM between the owner and the agent. */
function seedWorkspace(ctx: ServerContext, owner: UserRow, runtime: RuntimeKind): void {
  const capabilities: AgentCapabilities =
    runtime === "docker"
      ? { desktop: true, web: true, shell: true, phone: false }
      : { desktop: false, web: true, shell: true, phone: false };
  const agent = ctx.agents.create({
    name: "OpenBot",
    handle: "openbot",
    title: "AI teammate",
    model: ctx.settings.getValue("defaultModel", DEFAULT_MODEL),
    effort: "medium",
    runtime,
    capabilities,
    visibility: "workspace",
    ownerId: owner.id,
  });
  ctx.channels.createRaw({
    kind: "channel",
    name: GENERAL_CHANNEL,
    topic: "Company-wide announcements and work-based matters",
    createdBy: owner.id,
    members: [
      { type: "user", id: owner.id },
      { type: "agent", id: agent.id },
    ],
  });
  ctx.channels.createRaw({
    kind: "dm",
    createdBy: owner.id,
    members: [
      { type: "user", id: owner.id },
      { type: "agent", id: agent.id },
    ],
  });
}

/** Individual mode: on first start, create the single owner and the starter workspace. */
export async function seedIndividual(ctx: ServerContext): Promise<boolean> {
  if (ctx.users.count() > 0) return false;
  // Nobody signs in with this password; the desktop app uses launch tokens.
  const passwordHash = await hashPassword(generatePassword() + generatePassword());
  ctx.db.transaction(() => {
    const owner = ctx.users.create({ email: LOCAL_OWNER_EMAIL, name: localUserName(), passwordHash, role: "owner" });
    seedWorkspace(ctx, owner, "local");
  });
  ctx.log.info("Created your workspace with #general and the OpenBot agent.");
  return true;
}

export interface SetupInput {
  workspaceName: string;
  name: string;
  email: string;
  password: string;
}

/** Enterprise mode: first-run setup. Only works while there are no users. */
export async function setupEnterprise(ctx: ServerContext, input: SetupInput): Promise<UserRow> {
  const passwordHash = await hashPassword(input.password);
  return ctx.db.transaction(() => {
    if (ctx.users.count() > 0) throw conflict("This workspace is already set up. Sign in instead.", "already_set_up");
    ctx.settings.setValue("workspaceName", input.workspaceName.trim());
    const owner = ctx.users.create({ email: input.email, name: input.name, passwordHash, role: "owner" });
    seedWorkspace(ctx, owner, "docker");
    return owner;
  });
}

/** Add a new person to #general (if it exists). */
export function joinDefaultChannels(ctx: ServerContext, userId: string): void {
  const general = ctx.channels.findByName(GENERAL_CHANNEL);
  if (general && !general.archived_at) {
    ctx.channels.addMembersRaw(general.id, [{ type: "user", id: userId }]);
  }
}
