/**
 * Coordinate mapping between the real screen and the (possibly scaled down) screenshots the
 * model sees. Every coordinate a tool receives is in screenshot space; it is clamped to the
 * screenshot and mapped back to real screen pixels before xdotool acts on it.
 */

export const DEFAULT_MAX_SIDE = 1280;

export interface ScreenGeometry {
  /** Real screen size in pixels. */
  screenWidth: number;
  screenHeight: number;
  /** Size of the screenshots the model sees. */
  shotWidth: number;
  shotHeight: number;
  /** shotWidth / screenWidth (1 when the screen already fits). */
  scale: number;
}

export interface Point {
  x: number;
  y: number;
}

function positiveInt(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 1) {
    throw new Error(`${name} must be a positive number, got ${value}.`);
  }
  return Math.floor(value);
}

/** Works out the screenshot size so that its longest side is at most `maxSide`. */
export function computeGeometry(
  screenWidth: number,
  screenHeight: number,
  maxSide: number = DEFAULT_MAX_SIDE,
): ScreenGeometry {
  const w = positiveInt(screenWidth, "Screen width");
  const h = positiveInt(screenHeight, "Screen height");
  const max = positiveInt(maxSide, "Maximum screenshot side");
  const scale = Math.min(1, max / Math.max(w, h));
  const shotWidth = Math.min(max, Math.max(1, Math.round(w * scale)));
  const shotHeight = Math.min(max, Math.max(1, Math.round(h * scale)));
  return {
    screenWidth: w,
    screenHeight: h,
    shotWidth,
    shotHeight,
    scale: shotWidth / w,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Clamps a screenshot-space point to the screenshot and maps it to real screen pixels. */
export function toScreen(point: Point, geometry: ScreenGeometry): Point {
  const sx = clamp(point.x, 0, geometry.shotWidth - 1);
  const sy = clamp(point.y, 0, geometry.shotHeight - 1);
  return {
    x: clamp(Math.round((sx * geometry.screenWidth) / geometry.shotWidth), 0, geometry.screenWidth - 1),
    y: clamp(Math.round((sy * geometry.screenHeight) / geometry.shotHeight), 0, geometry.screenHeight - 1),
  };
}

/** Maps a real screen point (for example the mouse position) into screenshot space. */
export function toShot(point: Point, geometry: ScreenGeometry): Point {
  return {
    x: clamp(Math.round((point.x * geometry.shotWidth) / geometry.screenWidth), 0, geometry.shotWidth - 1),
    y: clamp(Math.round((point.y * geometry.shotHeight) / geometry.screenHeight), 0, geometry.shotHeight - 1),
  };
}

/** True when the point had to be moved to fit inside the screenshot. */
export function wasClamped(point: Point, geometry: ScreenGeometry): boolean {
  return point.x < 0 || point.y < 0 || point.x > geometry.shotWidth - 1 || point.y > geometry.shotHeight - 1;
}

/** Parses `xdotool getdisplaygeometry` output ("1280 800"). */
export function parseDisplayGeometry(output: string): { width: number; height: number } {
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(output);
  if (!match) throw new Error(`Could not read the screen size from xdotool output: "${output.trim()}".`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

/** Parses `xdotool getmouselocation --shell` output ("X=10\nY=20\nSCREEN=0\nWINDOW=123"). */
export function parseMouseLocation(output: string): Point {
  const x = /^X=(-?\d+)$/m.exec(output);
  const y = /^Y=(-?\d+)$/m.exec(output);
  if (!x || !y) throw new Error(`Could not read the mouse position from xdotool output: "${output.trim()}".`);
  return { x: Number(x[1]), y: Number(y[1]) };
}
