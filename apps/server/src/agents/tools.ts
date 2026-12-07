/**
 * The "openbot" tools an agent gets in every run, served in-process through
 * the SDK's MCP server support. Workspace runs get the chat tools; phone
 * calls the member list plus call_member; outside chats (connectors, where
 * anyone may be writing) none: no directory of members, no phoning them.
 */
import { createSdkMcpServer, tool, type McpSdkServerConfigWithInstance, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { Agent, AgentActivity, Message } from "@openbot/shared";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { normalizeHandle } from "../lib/handles.js";
import type { ApprovalService } from "./approvals.js";
import type { ConversationReader } from "./conversation.js";

export const OPENBOT_MCP = "openbot";

export interface ToolContext {
  ctx: ServerContext;
  agent: Agent;
  runId: string;
  /** The person this run is for, if any. */
  userId: string | null;
  /** Workspace conversation; null for external runs. */
  channelId: string | null;
  /** An outside chat (Discord, Telegram, Slack connector): strangers may be writing. */
  outsideChat?: boolean;
  threadRootId: string | null;
  approvals: ApprovalService;
  reader: ConversationReader;
  signal: AbortSignal;
  /** An interim message was posted (the orchestrator checks it for agent mentions). */
  onPost?: (message: Message) => void;
  onActivity?: (activity: AgentActivity) => void;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** Can this run offer call_member at all? */
export function canCall(tc: Pick<ToolContext, "ctx" | "agent" | "outsideChat">): boolean {
  return Boolean(!tc.outsideChat && tc.agent.capabilities.phone && tc.ctx.phone?.configured());
}

export function buildOpenbotTools(tc: ToolContext): SdkMcpToolDefinition<any>[] {
  const tools: SdkMcpToolDefinition<any>[] = [];
  const { ctx, agent } = tc;
  const channelId = tc.channelId;
  if (tc.outsideChat) return tools;

  if (channelId) {
    tools.push(
      tool(
        "send_message",
        "Post a short interim message (progress update, question, partial result) to the current conversation while you keep working. Your final reply is posted automatically; don't repeat it here.",
        { text: z.string().min(1).max(8000).describe("Markdown text of the message") },
        async ({ text }) => {
          if (tc.signal.aborted) return fail("The run was stopped.");
          const message = ctx.messages.createAgentMessage(channelId, agent.id, tc.threadRootId, "complete", text.trim());
          tc.onPost?.(message);
          return ok("Posted.");
        },
      ),
      tool(
        "read_history",
        "Read earlier messages of the current conversation, newest page first. Pass `before` (a message id from a previous page) to go further back.",
        {
          before: z.string().max(64).optional().describe("Only messages older than this message id"),
          limit: z.number().int().min(1).max(50).optional().describe("How many messages (default 20)"),
          thread: z.string().max(64).optional().describe("Read this thread (its root message id) instead of the main conversation"),
        },
        async ({ before, limit, thread }) => {
          const threadRootId = thread ?? tc.threadRootId;
          if (thread) {
            const root = ctx.messages.getRow(thread);
            if (!root || root.channel_id !== channelId || root.thread_root_id !== null) return fail("That thread isn't in this conversation.");
          }
          const rows = tc.reader.messages(channelId, threadRootId, { beforeId: before, limit: limit ?? 20 });
          if (!rows.length) return ok("No earlier messages.");
          const lines = rows.map((r) => tc.reader.formatMessage(r, agent.id, { withId: true }));
          const more = rows.length === (limit ?? 20) ? `\n\nFor older messages call read_history with before="${rows[0]!.id}".` : "";
          return ok(`${lines.join("\n")}${more}`);
        },
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        "list_members",
        "List the people and AI agents in the current conversation, with their @handles, roles and titles.",
        {},
        async () => {
          const members = tc.reader.members(channelId);
          const lines = members.map((m) => {
            const callable = m.type === "user" && m.hasPhone && canCall(tc) ? " (can be phoned)" : "";
            return `- ${tc.reader.describeMember(m, agent.id)}${callable}`;
          });
          return ok(lines.join("\n") || "Nobody else is here.");
        },
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        "request_approval",
        "Ask a person to approve an action before you do it (deleting data, sending something on their behalf, spending money, anything hard to undo). Shows an Allow / Deny card in the conversation and waits for the answer.",
        {
          title: z.string().min(1).max(200).describe("What you want to do, in one short sentence"),
          detail: z.string().max(4000).optional().describe("Details: the command, file, recipients, amount..."),
          timeout_minutes: z.number().int().min(1).max(60).optional().describe("How long to wait (default 15)"),
        },
        async ({ title, detail, timeout_minutes }) => {
          const outcome = await tc.approvals.request({
            agentId: agent.id,
            userId: tc.userId,
            channelId,
            threadRootId: tc.threadRootId,
            runId: tc.runId,
            kind: "agent",
            title,
            detail,
            timeoutMs: (timeout_minutes ?? 15) * 60_000,
            signal: tc.signal,
          });
          if (outcome === "approved") return ok("Approved. Go ahead.");
          if (outcome === "denied") return ok("Denied. Don't do it; tell them you won't and ask what they'd prefer.");
          return ok("Nobody answered in time. Don't do it; say you're waiting for approval.");
        },
      ),
    );
  } else {
    tools.push(
      tool(
        "list_members",
        "List the people and AI agents in the OpenBot workspace you belong to, with their @handles and titles.",
        {},
        async () => {
          const people = ctx.users
            .list()
            .filter((u) => !u.disabled_at)
            .map((u) => `- ${u.name} (@${u.handle}): person${u.title ? `, ${u.title}` : ""}${u.phone && canCall(tc) ? " (can be phoned)" : ""}`);
          const agents = ctx.agents
            .list()
            .filter((a) => a.visibility === "workspace" || a.id === agent.id)
            .map((a) => `- ${a.name} (@${a.handle}): AI agent${a.title ? `, ${a.title}` : ""}${a.id === agent.id ? " (you)" : ""}`);
          return ok([...people, ...agents].join("\n"));
        },
        { annotations: { readOnlyHint: true } },
      ),
    );
  }

  if (canCall(tc)) {
    tools.push(
      tool(
        "call_member",
        "Phone a workspace member. Only when they asked you to call, or something is urgent and a chat message won't do. You talk with them by voice; the call summary comes back to the conversation.",
        {
          handle: z.string().min(1).max(40).describe("The person's @handle"),
          reason: z.string().min(1).max(500).describe("Why you are calling; said first when they pick up"),
          context: z.string().max(4000).optional().describe("What you need to know during the call"),
        },
        async ({ handle, reason, context }) => {
          const phone = ctx.phone;
          if (!phone?.configured()) return fail("Phone calls aren't set up in this workspace.");
          const person = ctx.users.getByHandle(normalizeHandle(handle));
          if (!person || person.disabled_at) return fail(`There is no person @${normalizeHandle(handle)} in this workspace.`);
          if (channelId && !ctx.channels.isMember(channelId, { type: "user", id: person.id })) {
            return fail(`${person.name} isn't in this conversation. You can only call people who are here.`);
          }
          if (!person.phone) return fail(`${person.name} hasn't added a phone number to their profile.`);
          const askedThemselves = tc.userId === person.id;
          if (ctx.config.mode === "enterprise" && !askedThemselves) {
            const outcome = await tc.approvals.request({
              agentId: agent.id,
              userId: person.id,
              channelId,
              threadRootId: tc.threadRootId,
              runId: tc.runId,
              kind: "call",
              title: `${agent.name} wants to phone you: ${reason}`,
              timeoutMs: 5 * 60_000,
              signal: tc.signal,
            });
            if (outcome !== "approved") return ok(`${person.name} didn't agree to a call (${outcome}). Don't call; write to them instead.`);
          }
          tc.onActivity?.({ id: `${tc.runId}-call`, kind: "call", label: `Calling ${person.name}`, at: new Date().toISOString() });
          try {
            const call = await phone.placeCall({ agentId: agent.id, userId: person.id, reason, context, channelId: channelId ?? undefined });
            return ok(`Calling ${person.name} now (call ${call.id}, status ${call.status}).`);
          } catch (err) {
            return fail(`The call couldn't be placed: ${(err as Error).message}`);
          }
        },
      ),
    );
  }
  return tools;
}

/** The in-process MCP server for one run (an instance can only serve one query). */
export function openbotMcpServer(tc: ToolContext): { server: McpSdkServerConfigWithInstance; toolNames: string[] } {
  const tools = buildOpenbotTools(tc);
  return {
    server: createSdkMcpServer({ name: OPENBOT_MCP, version: tc.ctx.version, tools, alwaysLoad: true }),
    toolNames: tools.map((t) => `mcp__${OPENBOT_MCP}__${t.name}`),
  };
}
