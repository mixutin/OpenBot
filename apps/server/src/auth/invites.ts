/**
 * Invite links. The token is only in the URL; the database stores its
 * sha256 as the invite id. Invites expire after 7 days and work once.
 */
import type { Invite, Role } from "@openbot/shared";
import type { Db } from "../db/index.js";
import { nowIso } from "../db/index.js";
import { gone, notFound } from "../lib/errors.js";
import { randomToken, sha256 } from "./crypto.js";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface InviteRow {
  id: string;
  email: string | null;
  role: Role;
  created_by: string;
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  accepted_by: string | null;
}

export function inviteToDto(row: InviteRow, url?: string): Invite {
  return {
    id: row.id,
    email: row.email,
    role: row.role,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    ...(url ? { url } : {}),
  };
}

/** Path of the web app's invite page for a token. */
export const invitePath = (token: string) => `/invite/${token}`;

export class InviteStore {
  constructor(private readonly db: Db) {}

  create(input: { email?: string | null; role: Role; createdBy: string }): { token: string; row: InviteRow } {
    const token = randomToken();
    const now = Date.now();
    const row: InviteRow = {
      id: sha256(token),
      email: input.email?.trim().toLowerCase() || null,
      role: input.role,
      created_by: input.createdBy,
      created_at: new Date(now).toISOString(),
      expires_at: new Date(now + INVITE_TTL_MS).toISOString(),
      accepted_at: null,
      accepted_by: null,
    };
    this.db.run(
      "INSERT INTO invites (id, email, role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      row.id,
      row.email,
      row.role,
      row.created_by,
      row.created_at,
      row.expires_at,
    );
    return { token, row };
  }

  list(): InviteRow[] {
    return this.db.all<InviteRow>("SELECT * FROM invites ORDER BY created_at DESC LIMIT 500");
  }

  get(id: string): InviteRow | undefined {
    return this.db.get<InviteRow>("SELECT * FROM invites WHERE id = ?", id);
  }

  revoke(id: string): boolean {
    return this.db.run("DELETE FROM invites WHERE id = ?", id).changes > 0;
  }

  /** Find a usable invite by its raw token, or throw a 404/410 explaining why it can't be used. */
  findUsable(token: string): InviteRow {
    const row = token.length <= 200 ? this.get(sha256(token)) : undefined;
    if (!row) throw notFound("This invite link isn't valid. Ask a workspace admin for a new one.", "invite_invalid");
    if (row.accepted_at) throw gone("This invite link has already been used. Sign in, or ask an admin for a new link.", "invite_used");
    if (Date.parse(row.expires_at) <= Date.now()) {
      throw gone("This invite link has expired. Ask a workspace admin for a new one.", "invite_expired");
    }
    return row;
  }

  /** Mark accepted. Returns false if someone else used it first. */
  markAccepted(id: string, userId: string): boolean {
    return (
      this.db.run(
        "UPDATE invites SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL",
        nowIso(),
        userId,
        id,
      ).changes === 1
    );
  }
}
