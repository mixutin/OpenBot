# Research: claude-in-containers

_Collected 2026-12-07 by research agents. Verify prices before relying on them._

## Recommendation

Run the Agent SDK on the central Node server and start one long-lived Docker container per agent. Launch Claude Code inside that container through Options.spawnClaudeCodeProcess using `docker exec -i`. sdk.d.ts says this hook exists to "run Claude Code in VMs, containers, or remote environments". The CLI then runs inside the isolation boundary, which is what Anthropic's secure-deployment page assumes. canUseTool, hooks, in-process createSdkMcpServer tools, the SessionStore mirror and partial-message streaming all stay on the host, carried over the exec's stdin/stdout. No official doc shows a `docker exec` example, so treat this as a supported hook with an undocumented recipe, and keep the option of a small in-container runner reached over WebSocket (option B). The hosting docs do document that pattern.

The API key never enters the container. Set ANTHROPIC_BASE_URL to a host-side proxy, reached either on an internal Docker network or through a Unix socket relayed to localhost with `--network none`. Give the container a per-agent opaque ANTHROPIC_AUTH_TOKEN, which Claude Code sends as `Authorization: Bearer`. The proxy checks that token, removes it and adds the real `x-api-key`. This also gives you per-agent cost accounting.

Use one streaming-input query (an AsyncIterable<SDKUserMessage>, or Query.streamInput) per active agent conversation, with includePartialMessages: true so text deltas reach the web UI. Close the query after an idle timeout or a turn budget and bring it back later with `resume` plus a SessionStore. The docs call this the hybrid pattern, and it also limits the documented memory growth of long sessions.

Default model: `claude-opus-5-5`. Nothing newer exists in the Opus line. `claude-fable-5-2` is a separate, more expensive tier above it.

Licensing and auth across the requested modes:
- Enterprise or internal mode: the organisation's own Claude Console API key, or Bedrock, Google Cloud's Agent Platform or Foundry credentials, used by its own authorised users. This is explicitly allowed.
- Individual or local mode in the desktop app: no Docker. The SDK spawns the bundled binary on the user's PC, with sandbox settings on macOS, Linux and WSL2 (native Windows has no sandbox). The user supplies their own API key. Signing in to the unmodified Claude Code binary with their own subscription, through Anthropic's own login flow, is a gray area: see the uncertainties.
- Never share one subscription between several people, and never collect or proxy claude.ai credentials or OAuth tokens in the server.

## Options

### A. SDK on host, CLI inside a per-agent container via spawnClaudeCodeProcess + `docker exec -i` (recommended for enterprise mode)

**How it works:** At agent creation the server runs `docker run -d` with a long-lived hardened container: cap-drop ALL, no-new-privileges, read-only root, tmpfs, memory/cpu/pids limits, a non-root user and a /workspace volume. The image contains the Claude Code native binary at the same version the SDK bundles. query({prompt: asyncIterable, options:{ pathToClaudeCodeExecutable: '/usr/local/bin/claude', cwd: '/workspace', env: {...minimal}, spawnClaudeCodeProcess: (o) => spawn('docker', ['exec','-i','-w', o.cwd ?? '/workspace', ...envFlags(filtered o.env), containerId, '/usr/local/bin/claude', ...o.args], {stdio:['pipe','pipe','pipe']}) }}). The ChildProcess returned by Node's spawn already satisfies SpawnedProcess (stdin, stdout, killed, exitCode, kill, on/once/off for 'exit' and 'error'). Inside the container: ANTHROPIC_BASE_URL points at the host proxy, ANTHROPIC_AUTH_TOKEN carries a per-agent token, settingSources: [], CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, and DISABLE_AUTOUPDATER or DISABLE_UPDATES is set.

**Costs:** Per hosting docs: start from 1 GiB RAM, 5 GiB disk and 1 CPU per agent. A minimal container runs roughly $0.05/hour, and token cost usually dominates infrastructure 'by an order of magnitude or more'. Opus 5.5 is $4 / input MTok and $20 / output MTok (models overview page, read 2026-12-07). Batch is 50% off. Cache reads cost 5% of base input on Opus 5.5.

**Pros:** The CLI, its Bash tool and its stdio MCP servers all run inside the container, matching Anthropic's statement that 'Claude Code (or your Agent SDK application) runs inside the isolation boundary'. canUseTool approvals, hooks, createSdkMcpServer tools (chat, post-message and similar), SessionStore, interrupt/setModel/setPermissionMode and stream_event deltas all run in the central server process, with no extra RPC layer to build. Secrets stay on the host. One SDK version controls everything.

**Cons:** Not shown in the official docs, so you depend on the stdio protocol keeping working over `docker exec`. Pitfalls you must handle: (1) SpawnOptions.command is the host path of the bundled binary, so replace it with the in-container path. (2) SpawnOptions.env defaults to the full host process.env (Options.env 'replaces the subprocess environment'), so whitelist it, or host secrets leak through `-e`. (3) Killing the `docker exec` client may leave the in-container process running, so on exit run `docker exec <id> pkill claude` or `docker restart`/`docker kill`, and run with `--init`. (4) The in-container CLI must be 2.1.326 or newer for the default mcpServersDelivery 'initialize'; the bundled CLI is 2.1.337, so pin the image to 2.1.337. (5) Transcripts are written inside the container under ~/.claude/projects, so mount a volume or use SessionStore. (6) prewarm() needs options.cwd to exist inside the container. (7) Custom spawners emit a plain 'exit' with no stderr tail, so log stderr yourself.

### B. SDK + thin runner inside each container, server talks to it over WebSocket/HTTP

**How it works:** Each container runs a small Node runner that calls query() locally, with the bundled binary (SDK optionalDependencies such as @anthropic-ai/claude-agent-sdk-linux-x64). It exposes a WebSocket that the central server uses to push user messages and receive SDKMessages. canUseTool, hooks and host tools are forwarded over that socket, or given to the agent as a remote MCP server (type 'http') hosted by the central server.

**Costs:** The same container and token costs as A, plus Node runtime memory per container.

**Pros:** This is the documented hosting pattern ('The container exposes an HTTP or WebSocket endpoint and maps each active session to a long-lived query'), with Dockerfiles in the claude-cookbooks hosting folder. No reliance on stdio over docker exec. Works the same on remote hosts and Kubernetes. Lifecycle is clearer.

**Cons:** You have to design an RPC protocol for permissions and approvals, tools and streaming. In-process createSdkMcpServer tools now live in the container, so server-side tools need an HTTP MCP endpoint plus auth. More code to maintain.

### C. Individual / local mode (desktop app, no organisation, no Docker required)

**How it works:** The Electron or desktop app embeds the same server code and calls query() directly, so the SDK spawns its bundled binary on the user's Linux, Windows or macOS machine. Each agent gets its own cwd and its own CLAUDE_CONFIG_DIR. Isolation comes from Options.sandbox = { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, network: { allowedDomains: [...] } }, which uses bubblewrap on Linux/WSL2 and Seatbelt on macOS. If Docker is present, mode A can be offered as an option.

**Costs:** No infrastructure cost. Token cost goes to the user's own API key.

**Pros:** No server, organisation or Docker needed. Same code path as enterprise mode. sandbox-runtime gives OS-level filesystem and network limits with 'very low' overhead.

**Cons:** The sandbox is 'Not supported' on native Windows (only WSL2), so Windows users without WSL or Docker get permission rules only. Agents share the host kernel. Subscription login inside a third-party app is restricted (see uncertainties), so an API key should be the default auth.

### D. Anthropic Managed Agents (not self-hosted)

**How it works:** Anthropic hosts the agent loop. Your app sends events through the client SDK or REST API, and tools run in an Anthropic cloud sandbox or a self-hosted sandbox.

**Costs:** Not researched. Token pricing applies; check the Managed Agents pricing pages before relying on it.

**Pros:** No container orchestration to build.

**Cons:** Does not meet the 'run it completely locally' requirement. It is a different API from @anthropic-ai/claude-agent-sdk, so the work done so far would be redone.

## Implementation notes

Package: @anthropic-ai/claude-agent-sdk 0.3.337 (installed at /home/user/OpenBot/node_modules/@anthropic-ai/claude-agent-sdk). It bundles Claude Code CLI 2.1.337 (manifest.json buildDate 2026-12-04) through optionalDependencies @anthropic-ai/claude-agent-sdk-{linux-x64,linux-arm64,linux-x64-musl,linux-arm64-musl,darwin-*,win32-*}. Peer deps: @anthropic-ai/sdk >=0.93.0, @modelcontextprotocol/sdk ^1.29.0, zod ^4. Node >=18.14. Licence: Commercial Terms.

Exact types from sdk.d.ts:
- `export declare function query(_params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options; }): Query;`
- `spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;` Doc: 'Use this to run Claude Code in VMs, containers, or remote environments... options contains: command, args, cwd, env, signal'.
- `interface SpawnOptions { command: string; args: string[]; cwd?: string; env: { [envVar: string]: string | undefined }; signal: AbortSignal }`. The signal fires only after stdin EOF plus a ~2 s grace period.
- `interface SpawnedProcess { stdin: Writable; stdout: Readable; readonly killed: boolean; readonly exitCode: number | null; readonly signalCode?: NodeJS.Signals | null; kill(signal: NodeJS.Signals): boolean; on/once/off('exit', (code: number|null, signal: NodeJS.Signals|null)=>void); on/once/off('error', (error: Error)=>void) }`
- `pathToClaudeCodeExecutable?: string` ('Uses the built-in executable if not specified').
- `env?: { [envVar: string]: string | undefined }`. When omitted, the subprocess inherits process.env; when set, it replaces the environment. CLAUDE_AGENT_SDK_CLIENT_APP='my-app/1.0.0' adds a User-Agent tag. Also available: executable?: 'bun'|'deno'|'node', executableArgs, extraArgs: Record<string,string|null>.
- `sandbox?: SandboxSettings`, where `SandboxSettings = z.infer<ReturnType<typeof PublishedSandboxSettingsSchema>>`. Fields: enabled, failIfUnavailable, autoAllowBashIfSandboxed, allowUnsandboxedCommands, network { allowedDomains, deniedDomains, strictAllowlist, allowManagedDomainsOnly, allowUnixSockets (macOS only), allowAllUnixSockets, allowLocalBinding (macOS), allowMachLookup, httpProxyPort, socksProxyPort, tlsTerminate {caCertPath, caKeyPath} }, filesystem { allowWrite, denyWrite, ... }, enableWeakerNestedSandbox (Linux, for unprivileged Docker containers that cannot mount /proc).
- `type McpServerConfig = McpStdioServerConfig | McpSSEServerConfig | McpHttpServerConfig | McpSdkServerConfigWithInstance`
  - stdio: `{ type?: 'stdio'; command: string; args?: string[]; env?: Record<string,string>; timeout?: number; alwaysLoad?: boolean }`
  - sse: `{ type: 'sse'; url: string; headers?: Record<string,string>; tools?: McpServerToolPolicy[]; timeout?: number; alwaysLoad?: boolean }`
  - http: `{ type: 'http'; url: string; headers?: Record<string,string>; tools?: McpServerToolPolicy[]; timeout?: number; alwaysLoad?: boolean }`
  - sdk: `{ type: 'sdk'; name: string; timeout?: number } & { instance: McpServer }`
  - Also present: `McpClaudeAIProxyServerConfig { type: 'claudeai-proxy'; url; id; timeout? }` (status only).
  - `mcpServersDelivery?: 'argv' | 'initialize'` (default 'initialize', which needs CLI >=2.1.326 and keeps headers and env off argv).
- `createSdkMcpServer(_options: { name: string; version?: string; instructions?: string; tools?: Array<SdkMcpToolDefinition<any>>; alwaysLoad?: boolean; ...timeout }): McpSdkServerConfigWithInstance`
- `tool<Schema extends AnyZodRawShape>(name: string, description: string, inputSchema: Schema, handler: (args: InferShape<Schema>, extra: unknown) => Promise<CallToolResult>, extras?: { annotations?: ToolAnnotations; searchHint?: string; alwaysLoad?: boolean }): SdkMcpToolDefinition<Schema>`
- `SDKUserMessage = { type: 'user'; message: MessageParam; parent_tool_use_id: string | null; isSynthetic?: boolean; tool_use_result?: unknown; priority?: 'now'|'next'|'later'; origin?: SDKMessageOrigin; uuid?; shouldQuery?: boolean; timestamp?: string; client_composed?: true; ... }`. Minimal form from the docs: `{ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }`.
- Query methods (interface Query extends AsyncGenerator<SDKMessage, void>): interrupt(), setPermissionMode(mode), setMcpPermissionModeOverride(server, mode), setModel(model?), setMaxThinkingTokens(n, display?), applyFlagSettings(settings), updateSettings(source, settings), initializationResult(), reinitialize(), supportedCommands(), supportedModels(), supportedAgents(), mcpServerStatus(), getContextUsage(), readFile(path), reloadPlugins(), reloadSkills(), reloadOutputStyles(), accountInfo(), rewindFiles(userMessageId), seedReadState(), reconnectMcpServer(name), toggleMcpServer(name, enabled), readMcpResource(server, uri), setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>, streamInput(stream: AsyncIterable<SDKUserMessage>), stopTask(taskId), backgroundTasks(toolUseId?), close(). Also available: startup() and prewarm()/claim() to pre-warm processes. With a container spawner, prewarm requires options.cwd to exist inside the container.
- `includePartialMessages?: boolean` produces `SDKPartialAssistantMessage = { type: 'stream_event'; event: BetaRawMessageStreamEvent; parent_tool_use_id: string | null; uuid: UUID; session_id: string; ttft_ms?: number; user_message_uuid?: string; user_message_uuids?: string[] }`. Text deltas: `if (m.type==='stream_event' && m.event.type==='content_block_delta' && m.event.delta.type==='text_delta') m.event.delta.text`. Tool-input deltas are `input_json_delta.partial_json`. Stream events cover the main session only; subagent token deltas are not forwarded.
- `CanUseTool = (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal; suggestions?: PermissionUpdate[]; blockedPath?: string; mcpServer?: { name: string; source: string }; decisionReason?: string; title?: string; ... }) => Promise<PermissionResult>`, with `PermissionResult = { behavior: 'allow'; updatedInput?; updatedPermissions?; toolUseID?; decisionClassification? } | { behavior: 'deny'; message: string; interrupt?: boolean; toolUseID?; ... }`.
- The `model` option's JSDoc examples ('claude-sonnet-5', 'claude-opus-4-8', 'claude-fable-5') are out of date. Use IDs from the models page.

Docs facts:
- Hosting: 'One agent session maps to one subprocess'. Patterns are ephemeral, long-running (TS: streamInput(), startup(), prewarm()), hybrid (resume + SessionStore; 'the store is required for this pattern'), and multi-agent container.
- Multi-tenant isolation: settingSources: [], env CLAUDE_CODE_DISABLE_AUTO_MEMORY=1, a per-tenant CLAUDE_CONFIG_DIR, and an explicit cwd.
- Known limitations: no session timeout (use maxTurns) and memory grows over long sessions ('recycle subprocesses periodically').
- The SDK needs outbound HTTPS to api.anthropic.com.
- Secure deployment: 'In all of these configurations, Claude Code (or your Agent SDK application) runs inside the isolation boundary'. The page gives a hardened example: `docker run --cap-drop ALL --security-opt no-new-privileges --security-opt seccomp=... --read-only --tmpfs /tmp:rw,noexec,nosuid,size=100m --tmpfs /home/agent:rw,noexec,nosuid,size=500m --network none --memory 2g --cpus 2 --pids-limit 600 --user 1000:1000 -v code:/workspace:ro -v /var/run/proxy.sock:/var/run/proxy.sock:ro agent-image`.
- Proxy options: ANTHROPIC_BASE_URL ('only for sampling API requests'; the proxy sees plaintext) or HTTP_PROXY/HTTPS_PROXY (CONNECT tunnel, opaque without TLS interception). Suggested proxies: Envoy credential_injector, mitmproxy, Squid, LiteLLM. Stronger isolation: gVisor (`--runtime=runsc`) or Firecracker with vsock.
- Env vars: ANTHROPIC_API_KEY (sent as X-Api-Key; always used in -p when present), ANTHROPIC_AUTH_TOKEN (Authorization: Bearer; ranks above API_KEY), ANTHROPIC_BASE_URL (a non-Anthropic host disables Remote Control and changes tool-search behaviour unless ENABLE_TOOL_SEARCH is set), ANTHROPIC_CUSTOM_HEADERS ('Name: Value', newline-separated; CLI >=2.1.227), CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`; subscription), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, DISABLE_AUTOUPDATER and DISABLE_UPDATES. Precedence: cloud provider > ANTHROPIC_AUTH_TOKEN > ANTHROPIC_API_KEY > apiKeyHelper > CLAUDE_CODE_OAUTH_TOKEN > profiles > /login.
- Installing in a container: native `curl -fsSL https://claude.ai/install.sh | bash -s 2.1.337` (installs to ~/.local/bin/claude); npm `npm install -g @anthropic-ai/claude-code@<ver>` (needs Node 22+, pulls the same native binary through per-platform optional deps); or the signed apt/dnf/apk repos at downloads.claude.ai (package `claude-code`). Alpine needs `bash` and `curl`. Alternatively, copy the SDK's own platform package binary (@anthropic-ai/claude-agent-sdk-linux-x64@0.3.337) so the versions match exactly.
- MCP: 'The SDK doesn't open a browser or run an interactive OAuth flow'. A server without a token reports `needs-auth`; 'complete the OAuth flow in your own application and pass the resulting access token in the server's headers'. Tool names follow mcp__<server>__<tool>. Use allowedTools wildcards such as 'mcp__github__*'. acceptEdits does not auto-approve MCP tools. Timeouts: MCP_TIMEOUT (30 s), MCP_TOOL_TIMEOUT, CLAUDE_CODE_MCP_STARTUP_WAIT_MS. Per-agent servers go through options.mcpServers at start, or Query.setMcpServers() at runtime.
- Streaming input: 'Choose streaming input for an application that holds a conversation with Claude, such as a chat interface'. Single-shot plus resume suits serverless. interrupt() ends the turn with error_during_execution. Messages sent mid-turn are folded in, with ordering controlled by `priority`.
- Models (platform.claude.com models overview, read 2026-12-07): claude-fable-5-2 ($8/$40), claude-opus-5-5 ($4/$20, default effort medium, 1M context, 128K output), claude-sonnet-5-5 ($2/$10), claude-haiku-5-5 (from $0.10/$0.50). Claude Mythos 5.2 has limited availability. claude-opus-5-5 is the newest Opus.

## Uncertainties

- No official doc shows `docker exec -i` as the spawnClaudeCodeProcess implementation. The hook is typed and documented for 'containers', but stdio framing through docker exec, killing the process inside the container, and stderr handling need testing. Do a spike before committing; option B is the documented fallback.
- Policy tension for subscription login in individual mode. The SDK overview says: 'Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key authentication methods...'. The legal page says the restriction does not 'prevent an end user from signing in to the unmodified Claude Code binary with their own Claude subscription, including where a platform hosts Claude Code', and also that 'developers may not collect, store, or intermediate Claude.ai credentials or session tokens — sign-in to a Claude account must complete through Anthropic's own flow'. A desktop app that drives the user's own CLI login through the SDK on their own PC is not clearly covered. Default to API keys, and treat 'use my Claude Code login' as an opt-in that runs Anthropic's own `claude auth login` with no token handling by the app, or ask Anthropic sales first.
- Sharing one subscription across several people is not allowed. Consumer Terms: 'You may not share your Account login information, Anthropic API key, or Account credentials with anyone else. You also may not make your Account available to anyone else.' Legal page: 'Advertised usage limits for Pro, Max, and Ultra plans assume ordinary, individual usage of Claude Code and the Agent SDK', and developers may not 'route requests through Free, Pro, Max, or Ultra plan credentials on behalf of their users'. In enterprise mode, a shared server running many people's agents must use a Console API key or a cloud provider. Team/Enterprise seats belong to individual people, and I found no clause allowing a seat to drive a shared server.
- Using the company's own API key for its own employees is explicitly allowed ('configuring an API key in a ... secrets manager, or machine image for use by the customer's own authorized users ... billed to the key owner'). If the open-source project is ever offered as a hosted service to outside users, the 'may not pay for, resell, or intermediate Claude usage on their end users' behalf' condition applies.
- ANTHROPIC_BASE_URL pointing at a custom proxy disables Remote Control and changes MCP tool-search behaviour (a gateway with ENABLE_TOOL_SEARCH unset turns it off). I did not read the exact ENABLE_TOOL_SEARCH values from mcp.md#tool-search-through-a-gateway.
- The env-vars page was only partly read (the first 100k characters). Descriptions for CLAUDE_CONFIG_DIR, HTTPS_PROXY and NODE_EXTRA_CA_CERTS were not quoted from it, although their behaviour is described on the authentication and secure-deployment pages.
- The task asked for the web-fetch agent through the Agent tool, but that tool was not available in this session, so WebFetch was used directly. Managed Agents pricing was not researched.

## Sources

- /home/user/OpenBot/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts (v0.3.337; lines ~246 CanUseTool, 680 createSdkMcpServer, 1315-1515 MCP configs, 1841 env, 2045 includePartialMessages, 2185 pathToClaudeCodeExecutable, 2426 sandbox, 2692 spawnClaudeCodeProcess, 3048 prewarm note, 3253 Query, 3698 query, 6318 SDKPartialAssistantMessage, 7288 SDKUserMessage, 10735 SpawnedProcess, 10787 SpawnOptions, 11022 tool)
- /home/user/OpenBot/node_modules/@anthropic-ai/claude-agent-sdk/manifest.json (bundled CLI 2.1.337, built 2026-12-04)
- https://code.claude.com/docs/en/agent-sdk/hosting
- https://code.claude.com/docs/en/agent-sdk/secure-deployment
- https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode
- https://code.claude.com/docs/en/agent-sdk/streaming-output
- https://code.claude.com/docs/en/agent-sdk/mcp
- https://code.claude.com/docs/en/agent-sdk/overview
- https://code.claude.com/docs/en/legal-and-compliance
- https://code.claude.com/docs/en/authentication
- https://code.claude.com/docs/en/env-vars
- https://code.claude.com/docs/en/setup
- https://platform.claude.com/docs/en/about-claude/models/overview
- https://www.anthropic.com/legal/consumer-terms (effective Oct 8, 2025)
- https://claudeissues.com/issue/14464-spawn-enoent-when-using-pathtoclaudecodeexecutable-in-docker-container
- https://github.com/anthropics/claude-cookbooks/tree/main/claude_agent_sdk/hosting
