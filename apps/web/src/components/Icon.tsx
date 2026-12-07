import type { SVGProps } from "react";

/**
 * Line icons drawn on a 20px grid with a 1.5px stroke.
 * Each entry is the inner SVG markup (paths, circles) for a 20x20 viewBox.
 */
const paths = {
  hash: <path d="M8 3.5 6.5 16.5M13.5 3.5 12 16.5M3.5 7.5h13M3 12.5h13" />,
  lock: (
    <>
      <rect x="4.5" y="9" width="11" height="8" rx="2" />
      <path d="M7 9V6.5a3 3 0 0 1 6 0V9" />
    </>
  ),
  plus: <path d="M10 4.5v11M4.5 10h11" />,
  search: (
    <>
      <circle cx="9" cy="9" r="5" />
      <path d="m12.75 12.75 3.75 3.75" />
    </>
  ),
  chevronDown: <path d="m6 8 4 4 4-4" />,
  chevronRight: <path d="m8 6 4 4-4 4" />,
  chevronLeft: <path d="m12 6-4 4 4 4" />,
  x: <path d="m5.5 5.5 9 9M14.5 5.5l-9 9" />,
  send: <path d="M4 10h9.5M10 5.5l4.5 4.5-4.5 4.5" />,
  thread: (
    <>
      <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3h0A1.5 1.5 0 0 1 4 11.5z" />
      <path d="M7.5 7.5h5M7.5 10h3" />
    </>
  ),
  edit: <path d="m12.5 4.5 3 3L8 15l-3.5.5L5 12zM11 6l3 3" />,
  trash: <path d="M4.5 6h11M8 6V4.5h4V6M6 6l.75 9.5h6.5L14 6M8.75 9v4M11.25 9v4" />,
  copy: (
    <>
      <rect x="7" y="7" width="9" height="9" rx="2" />
      <path d="M13 7V5.5A1.5 1.5 0 0 0 11.5 4h-6A1.5 1.5 0 0 0 4 5.5v6A1.5 1.5 0 0 0 5.5 13H7" />
    </>
  ),
  check: <path d="m4.5 10.5 3.5 3.5 7.5-8" />,
  stop: <rect x="5.5" y="5.5" width="9" height="9" rx="1.5" />,
  more: (
    <>
      <circle cx="5" cy="10" r=".9" fill="currentColor" />
      <circle cx="10" cy="10" r=".9" fill="currentColor" />
      <circle cx="15" cy="10" r=".9" fill="currentColor" />
    </>
  ),
  menu: <path d="M3.5 6h13M3.5 10h13M3.5 14h13" />,
  users: (
    <>
      <circle cx="8" cy="7" r="2.75" />
      <path d="M3 16c.5-2.75 2.5-4.25 5-4.25s4.5 1.5 5 4.25" />
      <path d="M12.5 4.5a2.6 2.6 0 0 1 0 5M14.5 12c1.3.6 2.2 1.9 2.5 4" />
    </>
  ),
  user: (
    <>
      <circle cx="10" cy="7" r="3" />
      <path d="M4.5 16.5c.6-3 2.8-4.75 5.5-4.75s4.9 1.75 5.5 4.75" />
    </>
  ),
  settings: (
    <>
      <circle cx="10" cy="10" r="2.25" />
      <path d="M10 3.25v1.5M10 15.25v1.5M3.25 10h1.5M15.25 10h1.5M5.2 5.2l1.07 1.07M13.73 13.73l1.07 1.07M5.2 14.8l1.07-1.07M13.73 6.27l1.07-1.07" />
      <circle cx="10" cy="10" r="5" />
    </>
  ),
  chart: <path d="M4 16h12M6.5 13V9.5M10 13V5.5M13.5 13v-5" />,
  monitor: (
    <>
      <rect x="3" y="4" width="14" height="9.5" rx="1.5" />
      <path d="M7.5 16.5h5M10 13.5v3" />
    </>
  ),
  play: <path d="M6.5 4.75v10.5L15 10z" />,
  power: <path d="M10 3.5V10M6.25 5.75a5.5 5.5 0 1 0 7.5 0" />,
  refresh: <path d="M15.5 10a5.5 5.5 0 1 1-1.6-3.9M15.5 4v3.5H12" />,
  plug: <path d="M7.5 3.5V7M12.5 3.5V7M5.5 7h9v2.5a4.5 4.5 0 0 1-9 0zM10 14v2.5" />,
  globe: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M3.5 10h13M10 3.5c-2.25 2.25-2.25 10.75 0 13M10 3.5c2.25 2.25 2.25 10.75 0 13" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4" width="14" height="12" rx="2" />
      <path d="m6.5 8 2.5 2-2.5 2M10.5 12.5h3" />
    </>
  ),
  phone: <path d="M6.5 3.75 8.25 7.5 6.9 8.6a8.5 8.5 0 0 0 4.5 4.5l1.1-1.35 3.75 1.75-.6 2.5c-.15.55-.65.9-1.2.85A11.5 11.5 0 0 1 3.65 5.55c-.05-.55.3-1.05.85-1.2z" />,
  file: <path d="M5.5 3.5h6l3 3v10h-9zM11.5 3.5v3h3M7.75 10.5h4.5M7.75 13h3" />,
  think: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 6.5v3.75l2.25 1.5" />
    </>
  ),
  tool: <path d="M12.75 3.75a3.5 3.5 0 0 0-3.4 4.4L4 13.5 6.5 16l5.35-5.35a3.5 3.5 0 0 0 4.4-3.4l-2.1 2.1-2-.5-.5-2z" />,
  alert: (
    <>
      <path d="M10 3.75 17 16H3z" />
      <path d="M10 8.5v3.25" />
      <circle cx="10" cy="13.9" r=".6" fill="currentColor" />
    </>
  ),
  arrowDown: <path d="M10 4.5v11M5.5 11l4.5 4.5 4.5-4.5" />,
  external: <path d="M11.5 4h4.5v4.5M16 4l-6.5 6.5M14 11.5V15a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h3.5" />,
  logout: <path d="M8 4H5.5A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8M12 6.5 15.5 10 12 13.5M15.5 10H8" />,
  sun: (
    <>
      <circle cx="10" cy="10" r="3" />
      <path d="M10 2.75v1.5M10 15.75v1.5M2.75 10h1.5M15.75 10h1.5M4.9 4.9l1.05 1.05M14.05 14.05l1.05 1.05M4.9 15.1l1.05-1.05M14.05 5.95l1.05-1.05" />
    </>
  ),
  moon: <path d="M15.5 12.25A6 6 0 0 1 7.75 4.5a6 6 0 1 0 7.75 7.75z" />,
  shield: <path d="M10 3.5 15.5 5.5v4c0 3.4-2.3 6.1-5.5 7-3.2-.9-5.5-3.6-5.5-7v-4z" />,
  key: (
    <>
      <circle cx="7" cy="12.5" r="3" />
      <path d="m9.25 10.5 6-6M13 6.75l1.75 1.75M11.5 8.25l1.25 1.25" />
    </>
  ),
  pointer: <path d="m5 4 10 5-4.25 1.5L9 15z" />,
  message: <path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h9A1.5 1.5 0 0 1 16 5.5v6a1.5 1.5 0 0 1-1.5 1.5H9l-3.5 3v-3h0A1.5 1.5 0 0 1 4 11.5z" />,
  compose: <path d="M9.5 4.5h-4a1.5 1.5 0 0 0-1.5 1.5v8.5A1.5 1.5 0 0 0 5.5 16H14a1.5 1.5 0 0 0 1.5-1.5v-4M14.25 3.75l2 2L10 12l-2.5.5L8 10z" />,
  info: (
    <>
      <circle cx="10" cy="10" r="6.5" />
      <path d="M10 9v4.25" />
      <circle cx="10" cy="6.6" r=".6" fill="currentColor" />
    </>
  ),
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 20, ...rest }: { name: IconName; size?: number } & SVGProps<SVGSVGElement>) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {paths[name]}
    </svg>
  );
}
