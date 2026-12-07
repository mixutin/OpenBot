/**
 * Turns Claude Code tool calls into short, human-readable work-trail steps:
 * "Reading src/app.ts", "Running npm test", "Clicking at 512, 300".
 */
import type { AgentActivity } from "@openbot/shared";
import { newId } from "../lib/ids.js";

type Kind = AgentActivity["kind"];

/** Keep the trail stored on a message compact. */
export const MAX_STORED_ACTIVITY = 60;

const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : undefined);

function clip(text: string, max = 80): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** Show paths relative to the agent's working folder. */
function shortPath(path: string, cwd?: string): string {
  if (cwd && path.startsWith(cwd.endsWith("/") ? cwd : `${cwd}/`)) return path.slice(cwd.replace(/\/$/, "").length + 1) || path;
  return path;
}

function hostAndPath(url: string): string {
  try {
    const u = new URL(url);
    return clip(u.host + (u.pathname === "/" ? "" : u.pathname), 70);
  } catch {
    return clip(url, 70);
  }
}

export function activity(kind: Kind, label: string, detail?: string): AgentActivity {
  return { id: newId(), kind, label, ...(detail ? { detail } : {}), at: new Date().toISOString() };
}

/** Desktop-control tools (the runtime's computer-use MCP server). Matched by the tool's short name. */
function describeDesktop(tool: string, input: Record<string, unknown>): { kind: Kind; label: string } | undefined {
  const x = num(input.x) ?? num((input.coordinate as unknown[] | undefined)?.[0]);
  const y = num(input.y) ?? num((input.coordinate as unknown[] | undefined)?.[1]);
  const at = x !== undefined && y !== undefined ? ` at ${x}, ${y}` : "";
  const t = tool.toLowerCase();
  if (t.includes("screenshot")) return { kind: "desktop", label: "Looking at the screen" };
  if (t.includes("double")) return { kind: "desktop", label: `Double-clicking${at}` };
  if (t.includes("right")) return { kind: "desktop", label: `Right-clicking${at}` };
  if (t.includes("click")) return { kind: "desktop", label: `Clicking${at}` };
  if (t.includes("move")) return { kind: "desktop", label: `Moving the pointer${at}` };
  if (t.includes("drag")) return { kind: "desktop", label: `Dragging${at}` };
  if (t.includes("type")) {
    const text = str(input.text);
    return { kind: "desktop", label: text ? `Typing “${clip(text, 40)}”` : "Typing" };
  }
  if (t.includes("key") || t.includes("press")) {
    const key = str(input.key) ?? str(input.keys) ?? (Array.isArray(input.keys) ? input.keys.join("+") : undefined);
    return { kind: "desktop", label: key ? `Pressing ${clip(key, 30)}` : "Pressing a key" };
  }
  if (t.includes("scroll")) {
    const dir = str(input.direction);
    return { kind: "desktop", label: dir ? `Scrolling ${dir}` : "Scrolling" };
  }
  if (t.includes("open") || t.includes("launch")) {
    const what = str(input.url) ?? str(input.app) ?? str(input.name);
    return { kind: "desktop", label: what ? `Opening ${clip(what, 50)}` : "Opening an app" };
  }
  return undefined;
}

/** A work-trail step for one tool call. */
export function describeToolUse(name: string, rawInput: unknown, cwd?: string): AgentActivity {
  const input = (rawInput && typeof rawInput === "object" ? rawInput : {}) as Record<string, unknown>;
  const path = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path);
  switch (name) {
    case "Read":
      return activity("file", `Reading ${path ? shortPath(path, cwd) : "a file"}`);
    case "Write":
      return activity("file", `Writing ${path ? shortPath(path, cwd) : "a file"}`);
    case "Edit":
    case "MultiEdit":
      return activity("file", `Editing ${path ? shortPath(path, cwd) : "a file"}`);
    case "NotebookEdit":
      return activity("file", `Editing ${path ? shortPath(path, cwd) : "a notebook"}`);
    case "Bash": {
      const command = str(input.command);
      const description = str(input.description);
      return activity("shell", command ? `Running ${clip(command, 70)}` : "Running a command", description ? clip(description, 120) : undefined);
    }
    case "BashOutput":
      return activity("shell", "Checking command output");
    case "KillShell":
    case "KillBash":
      return activity("shell", "Stopping a command");
    case "Glob": {
      const pattern = str(input.pattern);
      return activity("search", pattern ? `Finding files matching ${clip(pattern, 50)}` : "Finding files");
    }
    case "Grep": {
      const pattern = str(input.pattern);
      return activity("search", pattern ? `Searching for “${clip(pattern, 50)}”` : "Searching files");
    }
    case "WebSearch": {
      const query = str(input.query);
      return activity("search", query ? `Searching the web for “${clip(query, 60)}”` : "Searching the web");
    }
    case "WebFetch": {
      const url = str(input.url);
      return activity("fetch", url ? `Opening ${hostAndPath(url)}` : "Opening a web page");
    }
    case "TodoWrite":
      return activity("tool", "Updating the task list");
    case "Task":
    case "Agent": {
      const description = str(input.description);
      return activity("tool", description ? `Delegating: ${clip(description, 60)}` : "Delegating to a helper");
    }
  }

  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) {
    const [, server, tool] = mcp as unknown as [string, string, string];
    if (server === "openbot") {
      switch (tool) {
        case "send_message":
          return activity("message", "Posted an update");
        case "read_history":
          return activity("tool", "Reading earlier messages");
        case "list_members":
          return activity("tool", "Checking who's in the conversation");
        case "call_member": {
          const handle = str(input.handle);
          return activity("call", handle ? `Calling @${handle.replace(/^@/, "")}` : "Placing a phone call");
        }
        case "request_approval": {
          const title = str(input.title);
          return activity("approval", "Asking for approval", title ? clip(title, 120) : undefined);
        }
      }
    }
    // Computer-use style tools take the action as an argument: computer({ action: "left_click", coordinate }).
    const isDesktop = /desktop|computer/i.test(server) || /desktop|computer/i.test(tool);
    const desktop = describeDesktop(isDesktop ? (str(input.action) ?? tool) : tool, input);
    if (desktop) return activity(desktop.kind, desktop.label);
    return activity("mcp", `Using ${tool.replace(/_/g, " ")}`, server);
  }
  return activity("tool", `Using ${name}`);
}
