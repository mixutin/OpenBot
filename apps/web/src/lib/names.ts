import type { Channel, MemberRef } from "@openbot/shared";
import type { State } from "../state/store";

export function memberName(s: State, m: MemberRef): string {
  if (m.type === "agent") return s.agents[m.id]?.name ?? "Removed AI employee";
  return s.users[m.id]?.name ?? "Unknown person";
}

export function memberHandle(s: State, m: MemberRef): string | undefined {
  return m.type === "agent" ? s.agents[m.id]?.handle : s.users[m.id]?.handle;
}

/** Members other than the current user. */
export function otherMembers(s: State, c: Channel): MemberRef[] {
  const meId = s.me?.id;
  return c.members.filter((m) => !(m.type === "user" && m.id === meId)).map((m) => ({ type: m.type, id: m.id }));
}

export function channelTitle(s: State, c: Channel): string {
  if (c.kind === "channel") return c.name ?? "untitled";
  if (c.name) return c.name;
  const others = otherMembers(s, c);
  if (others.length === 0) return `${s.me?.name ?? "You"} (you)`;
  return others.map((m) => memberName(s, m).split(" ")[0]).join(", ");
}

/** For a DM with exactly one agent: that agent's id. */
export function dmAgentId(s: State, c: Channel): string | null {
  if (c.kind !== "dm") return null;
  const others = otherMembers(s, c);
  return others.length === 1 && others[0]!.type === "agent" ? others[0]!.id : null;
}
