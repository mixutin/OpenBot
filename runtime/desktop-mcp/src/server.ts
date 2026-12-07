/**
 * OpenBot desktop-control MCP server (stdio).
 *
 * Gives an agent computer-use tools for the virtual desktop in its runtime container:
 * screenshot, click, move, drag, type, key, scroll, wait, cursor_position, open_url, screen_size.
 * Coordinates are always in screenshot space (longest side <= 1280 by default) and are mapped
 * back to real screen pixels here.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Desktop, optionsFromEnv } from "./desktop.js";
import { toScreen, toShot, wasClamped, type Point, type ScreenGeometry } from "./geometry.js";
import {
  BUTTONS,
  SCROLL_BUTTONS,
  chunkText,
  normalizeHoldKeys,
  normalizeKeys,
  normalizeUrl,
  optionalPoint,
  shapes,
} from "./schemas.js";

const VERSION = "0.1.0";

function text(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }] };
}

function errorResult(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: message }], isError: true };
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs a tool body and turns thrown errors into a readable tool error. Calls run one at a time
 * in the order they arrive, so parallel tool calls can't interleave mouse and keyboard input.
 */
function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  const run = queue.then(fn).catch((error: unknown) => errorResult(error));
  queue = run;
  return run;
}

function describePoint(point: Point, geometry: ScreenGeometry): string {
  const mapped = toScreen(point, geometry);
  const shot = toShot(mapped, geometry);
  const note = wasClamped(point, geometry) ? ` (clamped to ${shot.x},${shot.y} to stay on screen)` : "";
  return `${Math.round(point.x)},${Math.round(point.y)}${note}`;
}

function sizeLine(geometry: ScreenGeometry): string {
  return (
    `Screenshot space is ${geometry.shotWidth}x${geometry.shotHeight}; the real screen is ` +
    `${geometry.screenWidth}x${geometry.screenHeight} (scale ${geometry.scale.toFixed(4)}). ` +
    `Give coordinates in screenshot space.`
  );
}

export function createServer(desktop: Desktop): McpServer {
  const server = new McpServer({ name: "openbot-desktop", version: VERSION });

  server.registerTool(
    "screenshot",
    {
      title: "Take a screenshot",
      description:
        "Capture the whole desktop as a PNG. The image is scaled so its longest side is at most 1280 pixels; all other tools take coordinates in this screenshot's pixel space.",
      inputSchema: shapes.screenshot,
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const geometry = await desktop.geometry();
        const png = await desktop.screenshot(geometry);
        return {
          content: [
            { type: "image", data: png.toString("base64"), mimeType: "image/png" },
            { type: "text", text: sizeLine(geometry) },
          ],
        };
      }),
  );

  server.registerTool(
    "click",
    {
      title: "Click",
      description:
        "Move the mouse to (x, y) in screenshot space and click. Leave out x and y to click where the mouse is. Supports left, right and middle buttons, double-click, and holding modifier keys.",
      inputSchema: shapes.click,
    },
    ({ x, y, button, double, hold_keys }) =>
      guarded(async () => {
        const point = optionalPoint(x, y);
        const hold = normalizeHoldKeys(hold_keys);
        const geometry = await desktop.geometry();
        await desktop.click(point ? toScreen(point, geometry) : undefined, BUTTONS[button], double, hold);
        const where = point ? `at ${describePoint(point, geometry)}` : "at the current mouse position";
        const mods = hold.length > 0 ? ` holding ${hold.join("+")}` : "";
        return text(`${double ? "Double-clicked" : "Clicked"} ${button} ${where}${mods}.`);
      }),
  );

  server.registerTool(
    "move",
    {
      title: "Move the mouse",
      description: "Move the mouse to (x, y) in screenshot space without clicking (for hover menus and tooltips).",
      inputSchema: shapes.move,
    },
    ({ x, y }) =>
      guarded(async () => {
        const geometry = await desktop.geometry();
        await desktop.move(toScreen({ x, y }, geometry));
        return text(`Moved the mouse to ${describePoint({ x, y }, geometry)}.`);
      }),
  );

  server.registerTool(
    "drag",
    {
      title: "Drag",
      description: "Press a mouse button at `from`, move to `to` and release. Both points are in screenshot space.",
      inputSchema: shapes.drag,
    },
    ({ from, to, button }) =>
      guarded(async () => {
        const geometry = await desktop.geometry();
        await desktop.drag(toScreen(from, geometry), toScreen(to, geometry), BUTTONS[button]);
        return text(`Dragged from ${describePoint(from, geometry)} to ${describePoint(to, geometry)}.`);
      }),
  );

  server.registerTool(
    "type",
    {
      title: "Type text",
      description:
        "Type text at the current keyboard focus, as if on a keyboard. Unicode is supported; newlines press Return. Click the target field first.",
      inputSchema: shapes.type,
    },
    ({ text: input }) =>
      guarded(async () => {
        await desktop.type(chunkText(input));
        return text(`Typed ${Array.from(input).length} characters.`);
      }),
  );

  server.registerTool(
    "key",
    {
      title: "Press keys",
      description:
        'Press a key or key combination using xdotool syntax, for example "Return", "Escape", "ctrl+l", "ctrl+shift+t", "alt+F4". Separate combos with spaces to press them in order.',
      inputSchema: shapes.key,
    },
    ({ keys, repeat }) =>
      guarded(async () => {
        const combos = normalizeKeys(keys);
        await desktop.key(combos, repeat);
        return text(`Pressed ${combos.join(" ")}${repeat > 1 ? ` ${repeat} times` : ""}.`);
      }),
  );

  server.registerTool(
    "scroll",
    {
      title: "Scroll",
      description:
        "Scroll with the mouse wheel at (x, y) in screenshot space (or where the mouse is when x and y are left out).",
      inputSchema: shapes.scroll,
    },
    ({ x, y, direction, amount }) =>
      guarded(async () => {
        const point = optionalPoint(x, y);
        const geometry = await desktop.geometry();
        await desktop.scroll(point ? toScreen(point, geometry) : undefined, SCROLL_BUTTONS[direction], amount);
        const where = point ? ` at ${describePoint(point, geometry)}` : "";
        return text(`Scrolled ${direction} ${amount} ${amount === 1 ? "click" : "clicks"}${where}.`);
      }),
  );

  server.registerTool(
    "wait",
    {
      title: "Wait",
      description: "Wait for a number of seconds (up to 60), for example while a page loads. Take a screenshot afterwards.",
      inputSchema: shapes.wait,
      annotations: { readOnlyHint: true },
    },
    ({ seconds }) =>
      guarded(async () => {
        await new Promise((resolve) => setTimeout(resolve, Math.round(seconds * 1000)));
        return text(`Waited ${seconds} ${seconds === 1 ? "second" : "seconds"}.`);
      }),
  );

  server.registerTool(
    "cursor_position",
    {
      title: "Get the mouse position",
      description: "Report where the mouse is, in screenshot space.",
      inputSchema: shapes.cursor_position,
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const geometry = await desktop.geometry();
        const shot = toShot(await desktop.mouseLocation(), geometry);
        return text(`The mouse is at ${shot.x},${shot.y} in screenshot space.`);
      }),
  );

  server.registerTool(
    "open_url",
    {
      title: "Open a URL in the browser",
      description:
        "Open a web page in the desktop browser (a new tab if the browser is already open). Take a screenshot after it loads.",
      inputSchema: shapes.open_url,
    },
    ({ url }) =>
      guarded(async () => {
        const href = normalizeUrl(url);
        await desktop.openUrl(href);
        return text(`Opening ${href} in the browser. Wait a moment, then take a screenshot to see it.`);
      }),
  );

  server.registerTool(
    "screen_size",
    {
      title: "Get the screen size",
      description: "Report the screenshot size (the coordinate space every tool uses), the real screen size and the scale factor.",
      inputSchema: shapes.screen_size,
      annotations: { readOnlyHint: true },
    },
    () =>
      guarded(async () => {
        const geometry = await desktop.geometry();
        return {
          content: [{ type: "text", text: sizeLine(geometry) }],
          structuredContent: {
            width: geometry.shotWidth,
            height: geometry.shotHeight,
            screenWidth: geometry.screenWidth,
            screenHeight: geometry.screenHeight,
            scale: geometry.scale,
          },
        };
      }),
  );

  return server;
}

async function main(): Promise<void> {
  const server = createServer(new Desktop(optionsFromEnv()));
  await server.connect(new StdioServerTransport());
  const shutdown = () => {
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  process.stderr.write(`openbot-desktop MCP server failed to start: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
