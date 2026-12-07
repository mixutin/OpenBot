import type { MemberRef } from "@openbot/shared";
import { initials } from "../lib/format";
import { useStore } from "../state/store";

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance([r, g, b]: [number, number, number]): number {
  const f = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/** Text color with the better contrast against the avatar color. */
export function avatarInk(color: string): string {
  const rgb = hexToRgb(color);
  if (!rgb) return "#fff";
  const l = luminance(rgb);
  return (l + 0.05) / 0.05 > 1.05 / (l + 0.05) ? "#14171c" : "#ffffff";
}

export const AVATAR_COLORS = ["#5B7FA6", "#4F8A78", "#B07D4F", "#8D6AA8", "#3E8C9A", "#A8925A", "#A86A72", "#6B7480"];

export function AvatarFace({
  name,
  color,
  kind,
  size = 36,
  working,
  status,
  className,
}: {
  name: string;
  color: string;
  kind: "user" | "agent";
  size?: number;
  working?: boolean;
  status?: string;
  className?: string;
}) {
  const bg = color || "#6B7480";
  return (
    <span
      className={`avatar avatar-${kind}${working ? " avatar-working" : ""}${className ? ` ${className}` : ""}`}
      style={{ "--size": `${size}px`, "--avatar-bg": bg, "--avatar-fg": avatarInk(bg) } as React.CSSProperties}
      aria-hidden="true"
    >
      <span className="avatar-face">{initials(name)}</span>
      {status ? <span className="status-dot" data-status={status} /> : null}
    </span>
  );
}

/** Avatar for a person (circle) or an AI employee (squircle). */
export function Avatar({
  member,
  size = 36,
  showStatus,
  working,
  className,
}: {
  member: MemberRef;
  size?: number;
  showStatus?: boolean;
  working?: boolean;
  className?: string;
}) {
  const user = useStore((s) => (member.type === "user" ? s.users[member.id] : undefined));
  const agent = useStore((s) => (member.type === "agent" ? s.agents[member.id] : undefined));
  if (agent) {
    return (
      <AvatarFace
        name={agent.name}
        color={agent.avatarColor}
        kind="agent"
        size={size}
        working={working ?? agent.status === "working"}
        status={showStatus ? agent.status : undefined}
        className={className}
      />
    );
  }
  return (
    <AvatarFace
      name={user?.name ?? "Unknown"}
      color={user?.avatarColor ?? "#6B7480"}
      kind="user"
      size={size}
      status={showStatus ? (user?.online ? "online" : "offline") : undefined}
      className={className}
    />
  );
}
