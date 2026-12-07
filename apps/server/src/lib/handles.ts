/** Mention handles: lowercase, shared namespace for people and agents. */
import { AVATAR_COLORS, toHandle } from "@openbot/shared";

export const HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,30}[a-z0-9])?$/;

/** Words that mean "everyone" in chat apps; kept free for future use. */
export const RESERVED_HANDLES = new Set(["here", "channel", "everyone", "all"]);

export function normalizeHandle(value: string): string {
  return value.trim().replace(/^@/, "").toLowerCase();
}

/** Returns an error message, or null when the handle is acceptable. */
export function handleProblem(handle: string): string | null {
  if (!HANDLE_PATTERN.test(handle)) {
    return "Handles use 1-32 lowercase letters, numbers, dots, dashes or underscores, and start and end with a letter or number.";
  }
  if (RESERVED_HANDLES.has(handle)) return `@${handle} is reserved. Choose another handle.`;
  return null;
}

/** Make a handle from a name and pick the first free variant: "ana", "ana-2", ... */
export function uniqueHandle(base: string, isTaken: (handle: string) => boolean, fallback = "user"): string {
  let root = toHandle(base);
  if (root === "agent" && fallback !== "agent" && !/agent/i.test(base)) root = fallback;
  root = root.replace(/[._-]+$/, "").slice(0, 28) || fallback;
  if (RESERVED_HANDLES.has(root)) root = `${root}-1`;
  if (!isTaken(root)) return root;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${root}-${i}`;
    if (!isTaken(candidate)) return candidate;
  }
  throw new Error("Could not find a free handle.");
}

// The design palette without its neutral grey, which is kept for placeholders.
const COLORS = AVATAR_COLORS.filter((c) => c !== "#6B7480");

/** Stable avatar color for an id. */
export function avatarColorFor(id: string): string {
  let h = 0;
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return COLORS[h % COLORS.length]!;
}
