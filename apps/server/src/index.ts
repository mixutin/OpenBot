/** Library entry point: use OpenBot's pieces from your own code. */
export { Bot, type BotStats, type Decision } from "./core/bot.js";
export { ClaudeCodeBrain, BrainError, workDirFor, type QueryFn } from "./core/claude.js";
export {
  configSchema,
  loadConfig,
  parseConfig,
  enabledAdapters,
  ConfigError,
  SAFE_TOOLS,
  type Config,
  type ConfigInput,
} from "./core/config.js";
export { chunkMessage, truncate } from "./core/chunk.js";
export { buildSystemPrompt, buildUserPrompt } from "./core/prompt.js";
export { SessionStore, type PersonaMode, type SessionRecord } from "./core/sessions.js";
export { RateLimiter, Semaphore, KeyedMutex, QueueFullError } from "./core/limits.js";
export { Logger, log, registerSecret } from "./core/logger.js";
export { defaultDataDir, defaultUserConfigPath } from "./core/paths.js";
export { createAdapter, ADAPTER_NAMES, type AdapterName } from "./adapters/index.js";
export { ConsoleAdapter } from "./adapters/console.js";
export { createBot, startBot } from "./app.js";
export type * from "./core/types.js";
