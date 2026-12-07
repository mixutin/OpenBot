/** canUseTool: sandboxed local agents ask before leaving their folder; outside chats can't read Claude Code's own files. */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import type { CanUseTool } from "@anthropic-ai/claude-agent-sdk";
import type { ApprovalRequest } from "../../src/agents/approvals.js";
import { fileToolPaths, pathOutside, touchesProtected } from "../../src/agents/tool-paths.js";
import { startAgentServer, type AgentTestServer } from "./fakes.js";

const opts = () => ({ signal: new AbortController().signal }) as Parameters<CanUseTool>[2];

describe("tool paths", () => {
  test("relative paths, ~ and glob patterns are resolved", () => {
    const o = { cwd: "/home/agent/work", home: "/home/agent", pathModule: path.posix, realpath: false };
    assert.deepEqual(fileToolPaths("Read", { file_path: "notes.md" }, o), ["/home/agent/work/notes.md"]);
    assert.deepEqual(fileToolPaths("Read", { file_path: "~/.claude/x.jsonl" }, o), ["/home/agent/.claude/x.jsonl"]);
    assert.deepEqual(fileToolPaths("Glob", { pattern: "../.claude/**/*.jsonl" }, o), ["/home/agent/work", "/home/agent/.claude"]);
    assert.deepEqual(fileToolPaths("Grep", { pattern: "x" }, o), ["/home/agent/work"]);
    assert.deepEqual(fileToolPaths("Bash", { command: "ls" }, o), []);
    assert.equal(pathOutside("Glob", { pattern: "/etc/*" }, "/home/agent/work", o), "/etc");
    assert.equal(touchesProtected("Grep", { pattern: "x", path: "/home/agent" }, ["/home/agent/.claude"], o), true, "a search above it walks into it");
    assert.equal(touchesProtected("Read", { file_path: "/home/agent/work/a" }, ["/home/agent/.claude"], o), false);
  });
});

describe("sandboxed local agents", () => {
  let s: AgentTestServer;
  let work: string;
  let outside: string;
  const asked: ApprovalRequest[] = [];
  let canUseTool: CanUseTool;

  before(async () => {
    s = await startAgentServer({ mode: "individual" });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-tools-"));
    work = path.join(root, "work");
    outside = path.join(root, "secret.key");
    fs.mkdirSync(work);
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(work, "link"));
    s.runtimes.cwd = work;
    s.runtimes.env = { CLAUDE_CONFIG_DIR: path.join(root, "claude") };
    s.services.approvals.request = async (req) => {
      asked.push(req);
      return "denied";
    };
    const owner = await s.addUser({ name: "Owner", handle: "owner", role: "owner" });
    const agent = s.context.agents.create({ name: "Local", handle: "local", ownerId: owner.id, runtime: "local" });
    const dm = await s.api("POST", "/api/channels", { cookie: owner.cookie, body: { kind: "dm", members: [{ type: "agent", id: agent.id }] } });
    await s.api("POST", `/api/channels/${dm.body.id}/messages`, { cookie: owner.cookie, body: { text: "hi" } });
    await s.settle();
    canUseTool = s.query.calls.at(-1)!.options.canUseTool!;
  });
  after(() => s.cleanup());

  const decide = async (tool: string, input: Record<string, unknown>) => {
    const before = asked.length;
    const result = await canUseTool(tool, input, opts());
    return { behavior: result?.behavior, asked: asked.length > before };
  };

  test("file tools inside the folder go ahead", async () => {
    assert.deepEqual(await decide("Read", { file_path: path.join(work, "a.txt") }), { behavior: "allow", asked: false });
    assert.deepEqual(await decide("Write", { file_path: "new/file.txt", content: "x" }), { behavior: "allow", asked: false });
    assert.deepEqual(await decide("Glob", { pattern: "**/*.ts" }), { behavior: "allow", asked: false });
  });

  test("file tools outside the folder need approval, even without a blocked path from Claude Code", async () => {
    assert.deepEqual(await decide("Read", { file_path: outside }), { behavior: "deny", asked: true });
    assert.deepEqual(await decide("Write", { file_path: path.join(os.homedir(), ".bashrc"), content: "x" }), { behavior: "deny", asked: true });
    assert.deepEqual(await decide("Edit", { file_path: "../secret.key", old_string: "a", new_string: "b" }), { behavior: "deny", asked: true });
    assert.deepEqual(await decide("Grep", { pattern: "x", path: "/" }), { behavior: "deny", asked: true });
    assert.deepEqual(await decide("Read", { file_path: path.join(work, "link") }), { behavior: "deny", asked: true }, "links are followed");
    assert.match(asked.at(-1)!.title, /outside its folder/);
  });

  test("unknown tools and unsandboxed commands need approval", async () => {
    assert.deepEqual(await decide("SandboxNetworkAccess", { host: "evil.example" }), { behavior: "deny", asked: true });
    assert.equal(asked.at(-1)!.detail, "evil.example");
    assert.deepEqual(await decide("Bash", { command: "cat ~/.ssh/id_rsa", dangerouslyDisableSandbox: true }), { behavior: "deny", asked: true });
    assert.deepEqual(await decide("Bash", { command: "ls" }), { behavior: "allow", asked: false });
    assert.deepEqual(await decide("WebFetch", { url: "https://example.com" }), { behavior: "allow", asked: false });
    assert.deepEqual(await decide("mcp__github__list_issues", {}), { behavior: "allow", asked: false });
  });
});

describe("outside chats", () => {
  let s: AgentTestServer;
  before(async () => {
    s = await startAgentServer({ mode: "enterprise" });
  });
  after(() => s.cleanup());

  test("can't read Claude Code's session transcripts", async () => {
    const owner = await s.addUser({ name: "Owner", handle: "own", role: "admin" });
    const agent = s.context.agents.create({ name: "Bridge", ownerId: owner.id, runtime: "docker", capabilities: { shell: false } });
    await s.context.runner.runExternal({
      agentId: agent.id,
      conversationKey: "telegram:1",
      author: { platform: "Telegram", id: "u1", name: "Stranger" },
      prompt: "hi",
      formatting: "plain text",
    });
    assert.equal(s.runtimes.launches.at(-1)!.surface, "external");
    assert.deepEqual(s.query.calls.at(-1)!.options.allowedTools, [], "no member directory or phoning from an outside chat");
    const canUseTool = s.query.calls.at(-1)!.options.canUseTool!;
    for (const [tool, input] of [
      ["Read", { file_path: "/home/agent/.claude/projects/-home-agent-work/1.jsonl" }],
      ["Read", { file_path: "~/.claude.json" }],
      ["Glob", { pattern: "~/.claude/projects/**/*.jsonl" }],
      ["Glob", { pattern: "../.claude/**" }],
      ["Grep", { pattern: "password", path: "/home/agent" }],
    ] as const) {
      assert.equal((await canUseTool(tool, input, opts()))?.behavior, "deny", `${tool} ${JSON.stringify(input)}`);
    }
    assert.equal((await canUseTool("Read", { file_path: "/home/agent/work/readme.md" }, opts()))?.behavior, "allow");

    // An unverified phone caller: talk only.
    await s.context.runner.runExternal({
      agentId: agent.id,
      conversationKey: "phone:1",
      author: { platform: "phone", id: "+358400000000", name: "Caller" },
      prompt: "hi",
      formatting: "spoken",
      noTools: true,
    });
    const talkOnly = s.query.calls.at(-1)!.options;
    assert.deepEqual(talkOnly.tools, []);
    assert.deepEqual(talkOnly.mcpServers, {});
    assert.deepEqual(talkOnly.allowedTools, []);
    assert.equal((await talkOnly.canUseTool!("Read", { file_path: "/home/agent/work/a" }, opts()))?.behavior, "deny");

    // Workspace runs of the same agent are not limited.
    const dm = await s.api("POST", "/api/channels", { cookie: owner.cookie, body: { kind: "dm", members: [{ type: "agent", id: agent.id }] } });
    await s.api("POST", `/api/channels/${dm.body.id}/messages`, { cookie: owner.cookie, body: { text: "hi" } });
    for (let i = 0; i < 3; i++) await s.services.orchestrator.idle();
    await new Promise((r) => setTimeout(r, 30));
    const workspace = s.query.calls.at(-1)!.options.canUseTool!;
    assert.equal((await workspace("Read", { file_path: "/home/agent/.claude/x.jsonl" }, opts()))?.behavior, "allow");
  });
});
