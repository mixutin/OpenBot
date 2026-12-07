/**
 * Input schemas for the desktop tools, plus helpers that turn validated input into safe
 * xdotool arguments. Everything here is pure so it can be unit tested without a display.
 */
import { z } from "zod";

const coordinate = z
  .number()
  .finite()
  .describe("Pixels in screenshot space (the size reported by the latest screenshot). Out-of-range values are clamped.");

export const pointSchema = z.object({ x: coordinate, y: coordinate });

const KEY_TOKEN = /^[A-Za-z0-9_]+$/;
const MAX_COMBOS = 20;

const KEY_ALIASES: Record<string, string> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  control: "ctrl",
  ctrl: "ctrl",
  alt: "alt",
  option: "alt",
  shift: "shift",
  cmd: "super",
  command: "super",
  meta: "super",
  win: "super",
  windows: "super",
  super: "super",
  backspace: "BackSpace",
  del: "Delete",
  delete: "Delete",
  ins: "Insert",
  insert: "Insert",
  tab: "Tab",
  space: "space",
  spacebar: "space",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pgup: "Page_Up",
  page_up: "Page_Up",
  pagedown: "Page_Down",
  pgdn: "Page_Down",
  page_down: "Page_Down",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
};

/**
 * Validates and normalizes an xdotool key spec such as "ctrl+l", "Return" or "ctrl+shift+t Return"
 * (space-separated combos are pressed one after another). Common aliases (Enter, Esc, Cmd, ...)
 * are mapped to xdotool names; anything else passes through unchanged because keysyms are
 * case-sensitive ("a" and "A" differ).
 */
export function normalizeKeys(spec: string): string[] {
  const combos = spec.trim().split(/\s+/).filter((c) => c.length > 0);
  if (combos.length === 0) throw new Error('Give at least one key, for example "Return" or "ctrl+l".');
  if (combos.length > MAX_COMBOS) throw new Error(`Give at most ${MAX_COMBOS} key combos per call.`);
  return combos.map((combo) => {
    // A lone "+" is the plus key; otherwise "+" joins modifiers and keys.
    if (combo === "+") return "plus";
    const parts = combo.split("+");
    return parts
      .map((part) => {
        if (part === "") throw new Error(`"${combo}" has an empty key. Use "plus" for the + key.`);
        if (!KEY_TOKEN.test(part)) {
          throw new Error(
            `"${part}" is not a key name xdotool understands. Use names like "Return", "Tab", "a", "F5" or "ctrl+l".`,
          );
        }
        return KEY_ALIASES[part.toLowerCase()] ?? part;
      })
      .join("+");
  });
}

export const keySpecSchema = z
  .string()
  .min(1)
  .max(200)
  .describe('xdotool key syntax, for example "Return", "ctrl+l", "ctrl+shift+t" or "Tab Tab Return" for a sequence.');

const ALLOWED_URL_PROTOCOLS = new Set(["http:", "https:", "file:"]);

/**
 * Accepts http(s) and file URLs. A bare host gets a scheme: http:// for localhost and loopback
 * addresses (local dev servers), https:// otherwise. "host:port" is a host, not a scheme.
 */
export function normalizeUrl(input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new Error("Give a URL to open.");
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:[/?#]|$))/.test(trimmed);
  const isLocal = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\])(?:[:/?#]|$)/i.test(trimmed);
  const candidate = hasScheme ? trimmed : `${isLocal ? "http" : "https"}://${trimmed}`;
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new Error(`"${trimmed}" is not a valid URL. Use a full address such as https://example.com.`);
  }
  if (!ALLOWED_URL_PROTOCOLS.has(url.protocol)) {
    throw new Error(`URLs starting with "${url.protocol}" can't be opened. Use http, https or file URLs.`);
  }
  return url.href;
}

/** Splits text into chunks of at most `size` Unicode code points (never splits a surrogate pair). */
export function chunkText(text: string, size = 100): string[] {
  const points = Array.from(text);
  const chunks: string[] = [];
  for (let i = 0; i < points.length; i += size) chunks.push(points.slice(i, i + size).join(""));
  return chunks;
}

export const BUTTONS = { left: 1, middle: 2, right: 3 } as const;
export const SCROLL_BUTTONS = { up: 4, down: 5, left: 6, right: 7 } as const;

export const MAX_TYPE_LENGTH = 20_000;
export const MAX_WAIT_SECONDS = 60;

export const shapes = {
  screenshot: {},
  click: {
    x: coordinate.optional(),
    y: coordinate.optional(),
    button: z.enum(["left", "right", "middle"]).default("left"),
    double: z.boolean().default(false).describe("Double-click."),
    hold_keys: z
      .string()
      .max(100)
      .optional()
      .describe('Modifier keys to hold while clicking, for example "ctrl" or "shift" or "ctrl+shift".'),
  },
  move: { x: coordinate, y: coordinate },
  drag: {
    from: pointSchema.describe("Start point in screenshot space."),
    to: pointSchema.describe("End point in screenshot space."),
    button: z.enum(["left", "right", "middle"]).default("left"),
  },
  type: {
    text: z.string().min(1).max(MAX_TYPE_LENGTH).describe("Text to type at the keyboard focus. Newlines press Return."),
  },
  key: {
    keys: keySpecSchema,
    repeat: z.number().int().min(1).max(50).default(1).describe("How many times to press the whole sequence."),
  },
  scroll: {
    x: coordinate.optional(),
    y: coordinate.optional(),
    direction: z.enum(["up", "down", "left", "right"]),
    amount: z.number().int().min(1).max(50).default(3).describe("Number of wheel clicks."),
  },
  wait: {
    seconds: z.number().finite().min(0).max(MAX_WAIT_SECONDS).describe(`Seconds to wait (up to ${MAX_WAIT_SECONDS}).`),
  },
  cursor_position: {},
  open_url: {
    url: z.string().min(1).max(4096).describe("http, https or file URL. A bare host like example.com opens over https."),
  },
  screen_size: {},
} as const;

/** Checks that x and y are given together (or both left out). */
export function optionalPoint(x: number | undefined, y: number | undefined): { x: number; y: number } | undefined {
  if (x === undefined && y === undefined) return undefined;
  if (x === undefined || y === undefined) throw new Error("Give both x and y, or neither to use the current mouse position.");
  return { x, y };
}

/** Validates modifier keys to hold (for click), returning xdotool key names. */
export function normalizeHoldKeys(spec: string | undefined): string[] {
  if (spec === undefined || spec.trim() === "") return [];
  const combos = normalizeKeys(spec.replace(/\s+/g, "+"));
  return combos.flatMap((c) => c.split("+"));
}
