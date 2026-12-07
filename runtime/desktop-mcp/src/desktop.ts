/**
 * Thin wrappers around xdotool and ImageMagick acting on the virtual display.
 */
import { execFile, spawn } from "node:child_process";
import { DEFAULT_MAX_SIDE, computeGeometry, parseDisplayGeometry, parseMouseLocation, type Point, type ScreenGeometry } from "./geometry.js";

export interface DesktopOptions {
  display: string;
  maxSide: number;
  browser: string;
}

export function optionsFromEnv(env: NodeJS.ProcessEnv = process.env): DesktopOptions {
  const max = Number(env.OPENBOT_SCREENSHOT_MAX_SIDE ?? DEFAULT_MAX_SIDE);
  return {
    display: env.DISPLAY && env.DISPLAY.length > 0 ? env.DISPLAY : ":1",
    maxSide: Number.isFinite(max) && max >= 64 ? Math.floor(max) : DEFAULT_MAX_SIDE,
    browser: env.OPENBOT_BROWSER && env.OPENBOT_BROWSER.length > 0 ? env.OPENBOT_BROWSER : "firefox-esr",
  };
}

const COMMAND_TIMEOUT_MS = 20_000;

function childEnv(display: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DISPLAY: display,
    LANG: process.env.LANG && process.env.LANG.length > 0 ? process.env.LANG : "C.UTF-8",
  };
}

function run(command: string, args: string[], display: string, binary: true): Promise<Buffer>;
function run(command: string, args: string[], display: string, binary?: false): Promise<string>;
function run(command: string, args: string[], display: string, binary = false): Promise<Buffer | string> {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        env: childEnv(display),
        timeout: COMMAND_TIMEOUT_MS,
        maxBuffer: 64 * 1024 * 1024,
        encoding: binary ? "buffer" : "utf8",
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") {
            reject(new Error(`${command} is not installed in this environment, so the desktop tools can't run.`));
            return;
          }
          const detail = String(stderr ?? "").trim() || error.message;
          if (/Can't open display|cannot open display|Failed creating new xdo instance/i.test(detail)) {
            reject(
              new Error(
                `The desktop on display ${display} isn't running. It starts with the environment; if it was turned off (DESKTOP=0), only shell tools are available.`,
              ),
            );
            return;
          }
          reject(new Error(`${command} failed: ${detail}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export class Desktop {
  constructor(readonly options: DesktopOptions) {}

  private xdotool(args: string[]): Promise<string> {
    return run("xdotool", args, this.options.display);
  }

  async geometry(): Promise<ScreenGeometry> {
    const { width, height } = parseDisplayGeometry(await this.xdotool(["getdisplaygeometry"]));
    return computeGeometry(width, height, this.options.maxSide);
  }

  /** Captures the whole screen as PNG, scaled to the screenshot size. */
  async screenshot(geometry: ScreenGeometry): Promise<Buffer> {
    const args = ["-silent", "-window", "root"];
    if (geometry.shotWidth !== geometry.screenWidth || geometry.shotHeight !== geometry.screenHeight) {
      args.push("-resize", `${geometry.shotWidth}x${geometry.shotHeight}!`);
    }
    // 8 bits per channel keeps the PNG small; ImageMagick may otherwise write 16-bit.
    args.push("-depth", "8", "-strip", "png:-");
    const png = await run("import", args, this.options.display, true);
    if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) {
      throw new Error("The screenshot command did not return a PNG image. Try again in a moment.");
    }
    return png;
  }

  async mouseLocation(): Promise<Point> {
    return parseMouseLocation(await this.xdotool(["getmouselocation", "--shell"]));
  }

  async move(point: Point): Promise<void> {
    await this.xdotool(["mousemove", "--sync", String(point.x), String(point.y)]);
  }

  async click(point: Point | undefined, button: number, double: boolean, holdKeys: string[]): Promise<void> {
    const args: string[] = [];
    if (point) args.push("mousemove", "--sync", String(point.x), String(point.y));
    for (const key of holdKeys) args.push("keydown", key);
    args.push("click");
    if (double) args.push("--repeat", "2", "--delay", "80");
    args.push(String(button));
    for (const key of [...holdKeys].reverse()) args.push("keyup", key);
    await this.xdotool(args);
  }

  async drag(from: Point, to: Point, button: number): Promise<void> {
    const mid = { x: Math.round((from.x + to.x) / 2), y: Math.round((from.y + to.y) / 2) };
    await this.xdotool([
      "mousemove", "--sync", String(from.x), String(from.y),
      "sleep", "0.1",
      "mousedown", String(button),
      "sleep", "0.1",
      "mousemove", "--sync", String(mid.x), String(mid.y),
      "sleep", "0.1",
      "mousemove", "--sync", String(to.x), String(to.y),
      "sleep", "0.1",
      "mouseup", String(button),
    ]);
  }

  async type(chunks: string[]): Promise<void> {
    for (const chunk of chunks) {
      await this.xdotool(["type", "--delay", "12", "--", chunk]);
    }
  }

  async key(combos: string[], repeat: number): Promise<void> {
    // Repeat by listing the sequence again: older xdotool builds (Debian bookworm) lack `key --repeat`.
    const sequence: string[] = [];
    for (let i = 0; i < repeat; i++) sequence.push(...combos);
    await this.xdotool(["key", "--delay", "40", "--", ...sequence]);
  }

  async scroll(point: Point | undefined, button: number, amount: number): Promise<void> {
    const args: string[] = [];
    if (point) args.push("mousemove", "--sync", String(point.x), String(point.y));
    args.push("click", "--repeat", String(amount), "--delay", "30", String(button));
    await this.xdotool(args);
  }

  /** Starts the browser at a URL without waiting for it (an open browser gets a new tab). */
  openUrl(url: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.browser, [url], {
        env: childEnv(this.options.display),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        reject(
          error.code === "ENOENT"
            ? new Error(`The browser "${this.options.browser}" is not installed. Set OPENBOT_BROWSER to an installed browser.`)
            : error,
        );
      });
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  }
}
