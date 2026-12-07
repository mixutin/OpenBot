/**
 * Where Claude Code's built-in file tools would read or write, so the runner
 * can decide on them itself instead of trusting Claude Code's own prompts
 * (which don't flag every access outside the working folder).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Built-in tools that take a file or folder path. */
export const FILE_TOOLS = new Set(["Read", "Write", "Edit", "MultiEdit", "NotebookEdit", "Glob", "Grep"]);
/** Tools that search below a folder (a root above a protected folder reaches into it). */
const SEARCH_TOOLS = new Set(["Glob", "Grep"]);

type PathModule = typeof path.posix;

export interface PathOptions {
  /** The run's working folder; relative paths start there. */
  cwd: string;
  /** Home folder for "~" (default: this computer's). */
  home?: string;
  /** path.posix for paths inside a container; the host's path module otherwise. */
  pathModule?: PathModule;
  /** Follow links on this computer (local runtimes). Default true. */
  realpath?: boolean;
}

/** The part of a glob pattern before its first wildcard segment. */
function globBase(pattern: string, p: PathModule): string {
  const parts = pattern.split(/[\\/]/);
  const fixed: string[] = [];
  for (const part of parts) {
    if (/[*?[\]{}]/.test(part)) break;
    fixed.push(part);
  }
  if (!fixed.length) return ".";
  const joined = fixed.join(p.sep);
  return joined === "" ? p.sep : joined;
}

/** Resolve links of the longest existing prefix (new files don't exist yet). */
function realpathNearest(target: string): string {
  let current = target;
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/** Absolute paths a file tool call would touch (empty for other tools). */
export function fileToolPaths(toolName: string, input: Record<string, unknown>, opts: PathOptions): string[] {
  if (!FILE_TOOLS.has(toolName)) return [];
  const p = opts.pathModule ?? path;
  const home = opts.home ?? os.homedir();
  const raw: string[] = [];
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  if (toolName === "NotebookEdit") raw.push(str(input.notebook_path) ?? "");
  else if (toolName === "Glob" || toolName === "Grep") {
    const root = str(input.path) ?? opts.cwd;
    raw.push(root);
    const pattern = toolName === "Glob" ? str(input.pattern) : undefined;
    if (pattern) raw.push(p.resolve(expandHome(root, home, p), expandHome(globBase(pattern, p), home, p)));
  } else raw.push(str(input.file_path) ?? "");
  return raw
    .filter(Boolean)
    .map((r) => p.resolve(opts.cwd, expandHome(r, home, p)))
    .map((r) => (opts.realpath === false ? r : realpathNearest(r)));
}

function expandHome(value: string, home: string, p: PathModule): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return p.join(home, value.slice(2));
  return value;
}

/** child is folder or inside it. */
export function isInside(child: string, folder: string, p: PathModule = path): boolean {
  const rel = p.relative(folder, child);
  return rel === "" || (!rel.startsWith("..") && !p.isAbsolute(rel));
}

/** The first path of a file tool call that lies outside `folder` (resolved the same way), or null. */
export function pathOutside(toolName: string, input: Record<string, unknown>, folder: string, opts: PathOptions): string | null {
  const p = opts.pathModule ?? path;
  const base = opts.realpath === false ? folder : realpathNearest(folder);
  return fileToolPaths(toolName, input, opts).find((t) => !isInside(t, base, p)) ?? null;
}

/**
 * Whether a file tool call reaches into one of `protectedPaths`: a path in one
 * of them, or a search rooted above one.
 */
export function touchesProtected(toolName: string, input: Record<string, unknown>, protectedPaths: string[], opts: PathOptions): boolean {
  const p = opts.pathModule ?? path;
  const targets = fileToolPaths(toolName, input, opts);
  const resolved = protectedPaths.map((d) => (opts.realpath === false ? d : realpathNearest(d)));
  return targets.some((t) => resolved.some((d) => isInside(t, d, p) || (SEARCH_TOOLS.has(toolName) && isInside(d, t, p))));
}
