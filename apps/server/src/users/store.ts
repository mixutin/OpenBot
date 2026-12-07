/** People: records, handles (shared namespace with agents) and DTO mapping. */
import type { Role, User } from "@openbot/shared";
import type { Db } from "../db/index.js";
import { nowIso } from "../db/index.js";
import { conflict } from "../lib/errors.js";
import { avatarColorFor, handleProblem, normalizeHandle, uniqueHandle } from "../lib/handles.js";
import { newId } from "../lib/ids.js";
import { badRequest } from "../lib/errors.js";

export interface UserRow {
  id: string;
  email: string;
  name: string;
  handle: string;
  password_hash: string;
  role: Role;
  title: string;
  phone: string | null;
  avatar_color: string;
  created_at: string;
  disabled_at: string | null;
}

export interface CreateUserInput {
  email: string;
  name: string;
  handle?: string;
  passwordHash: string;
  role: Role;
  title?: string;
}

export interface UserPatch {
  name?: string;
  handle?: string;
  title?: string;
  phone?: string | null;
  avatarColor?: string;
  role?: Role;
  disabled?: boolean;
}

/** True if a person or a live agent already uses this handle. */
export function isHandleTaken(db: Db, handle: string, except?: { type: "user" | "agent"; id: string }): boolean {
  const user = db.get<{ id: string }>("SELECT id FROM users WHERE handle = ?", handle);
  if (user && !(except?.type === "user" && except.id === user.id)) return true;
  const agent = db.get<{ id: string }>("SELECT id FROM agents WHERE handle = ? AND deleted_at IS NULL", handle);
  return Boolean(agent && !(except?.type === "agent" && except.id === agent.id));
}

/** Validate a requested handle and check it's free. Throws 400/409. */
export function claimHandle(db: Db, requested: string, except?: { type: "user" | "agent"; id: string }): string {
  const handle = normalizeHandle(requested);
  const problem = handleProblem(handle);
  if (problem) throw badRequest(problem, "invalid_handle");
  if (isHandleTaken(db, handle, except)) throw conflict(`@${handle} is already taken. Choose another handle.`, "handle_taken");
  return handle;
}

export class UserStore {
  /** Set by the realtime hub so DTOs can say who is online. */
  isOnline: (userId: string) => boolean = () => false;

  constructor(private readonly db: Db) {}

  count(): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users")?.n ?? 0;
  }

  get(id: string): UserRow | undefined {
    return this.db.get<UserRow>("SELECT * FROM users WHERE id = ?", id);
  }

  getByEmail(email: string): UserRow | undefined {
    return this.db.get<UserRow>("SELECT * FROM users WHERE email = ?", email.trim());
  }

  getByHandle(handle: string): UserRow | undefined {
    return this.db.get<UserRow>("SELECT * FROM users WHERE handle = ?", handle);
  }

  /** The workspace owner (first one, if several). */
  owner(): UserRow | undefined {
    return this.db.get<UserRow>("SELECT * FROM users WHERE role = 'owner' AND disabled_at IS NULL ORDER BY id LIMIT 1");
  }

  list(): UserRow[] {
    return this.db.all<UserRow>("SELECT * FROM users ORDER BY name COLLATE NOCASE");
  }

  create(input: CreateUserInput): UserRow {
    const email = input.email.trim().toLowerCase();
    if (this.getByEmail(email)) throw conflict("An account with this email already exists. Sign in instead.", "email_taken");
    const handle = input.handle
      ? claimHandle(this.db, input.handle)
      : uniqueHandle(input.name || email.split("@")[0] || "user", (h) => isHandleTaken(this.db, h), "user");
    const id = newId();
    const row: UserRow = {
      id,
      email,
      name: input.name.trim(),
      handle,
      password_hash: input.passwordHash,
      role: input.role,
      title: input.title?.trim() ?? "",
      phone: null,
      avatar_color: avatarColorFor(id),
      created_at: nowIso(),
      disabled_at: null,
    };
    this.db.run(
      `INSERT INTO users (id, email, name, handle, password_hash, role, title, phone, avatar_color, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.email,
      row.name,
      row.handle,
      row.password_hash,
      row.role,
      row.title,
      row.phone,
      row.avatar_color,
      row.created_at,
    );
    return row;
  }

  update(id: string, patch: UserPatch): UserRow {
    const current = this.get(id);
    if (!current) throw new Error(`User ${id} not found`);
    const handle = patch.handle !== undefined ? claimHandle(this.db, patch.handle, { type: "user", id }) : current.handle;
    const disabledAt =
      patch.disabled === undefined ? current.disabled_at : patch.disabled ? (current.disabled_at ?? nowIso()) : null;
    this.db.run(
      "UPDATE users SET name = ?, handle = ?, title = ?, phone = ?, avatar_color = ?, role = ?, disabled_at = ? WHERE id = ?",
      patch.name?.trim() ?? current.name,
      handle,
      patch.title?.trim() ?? current.title,
      patch.phone === undefined ? current.phone : patch.phone || null,
      patch.avatarColor ?? current.avatar_color,
      patch.role ?? current.role,
      disabledAt,
      id,
    );
    return this.get(id)!;
  }

  setPasswordHash(id: string, passwordHash: string): void {
    this.db.run("UPDATE users SET password_hash = ? WHERE id = ?", passwordHash, id);
  }

  /** Public view of a person. The phone number is only shown to the person and admins. */
  toDto(row: UserRow, viewer?: Pick<UserRow, "id" | "role"> | null): User {
    const canSeePhone = viewer && (viewer.id === row.id || viewer.role === "owner" || viewer.role === "admin");
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      handle: row.handle,
      role: row.role,
      title: row.title,
      ...(canSeePhone && row.phone ? { phone: row.phone } : {}),
      avatarColor: row.avatar_color,
      createdAt: row.created_at,
      disabled: row.disabled_at !== null,
      online: this.isOnline(row.id),
    };
  }
}

export const isAdmin = (user: Pick<UserRow, "role">): boolean => user.role === "owner" || user.role === "admin";
