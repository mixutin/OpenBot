/**
 * Runtime settings: the `runtime` object of the config file, overridden by
 * OPENBOT_* environment variables.
 *
 *   { "runtime": { "image": "...", "memoryMb": 4096, "cpus": 2, "pidsLimit": 1024,
 *                  "shmMb": 1024, "serverUrl": "http://openbot:7420" } }
 */
import { z } from "zod";
import type { ServerConfig } from "../lib/config.js";

export const DEFAULT_RUNTIME_IMAGE = "openbot/agent-runtime:latest";
export const AGENT_NETWORK = "openbot-agents";

export interface RuntimeSettings {
  image: string;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  shmMb: number;
  /**
   * How agent containers reach this server (for /llm), e.g. http://openbot:7420.
   * Unset: worked out from the Docker setup.
   */
  serverUrl?: string;
}

const schema = z.object({
  image: z.string().min(1).optional(),
  memoryMb: z.coerce.number().int().min(256).max(1024 * 1024).optional(),
  cpus: z.coerce.number().min(0.1).max(512).optional(),
  pidsLimit: z.coerce.number().int().min(64).max(1_000_000).optional(),
  shmMb: z.coerce.number().int().min(64).max(64 * 1024).optional(),
  serverUrl: z.url({ protocol: /^https?$/ }).optional(),
});

export function loadRuntimeSettings(config: ServerConfig, env: NodeJS.ProcessEnv = process.env): RuntimeSettings {
  const fromFile = schema.safeParse(config.raw.runtime ?? {});
  const file = fromFile.success ? fromFile.data : {};
  const pick = (v: string | undefined) => (v === undefined || v === "" ? undefined : v);
  const fromEnv = schema.safeParse({
    image: pick(env.OPENBOT_RUNTIME_IMAGE),
    memoryMb: pick(env.OPENBOT_AGENT_MEMORY_MB),
    cpus: pick(env.OPENBOT_AGENT_CPUS),
    pidsLimit: pick(env.OPENBOT_AGENT_PIDS_LIMIT),
    shmMb: pick(env.OPENBOT_AGENT_SHM_MB),
    serverUrl: pick(env.OPENBOT_AGENT_SERVER_URL),
  });
  const over = fromEnv.success ? fromEnv.data : {};
  return {
    image: over.image ?? file.image ?? DEFAULT_RUNTIME_IMAGE,
    memoryMb: over.memoryMb ?? file.memoryMb ?? 4096,
    cpus: over.cpus ?? file.cpus ?? 2,
    pidsLimit: over.pidsLimit ?? file.pidsLimit ?? 1024,
    shmMb: over.shmMb ?? file.shmMb ?? 1024,
    serverUrl: (over.serverUrl ?? file.serverUrl)?.replace(/\/+$/, ""),
  };
}
