import { hmacHex, randomToken } from "./crypto";
import { AuditInput, auditStatement, chainHead } from "./audit";
import { Db, Stmt, stmt } from "./db";

export const SESSION_IDLE_SECONDS = 30 * 60;
export const SESSION_ABSOLUTE_SECONDS = 12 * 60 * 60;
export const STEP_UP_MAX_AGE_SECONDS = 5 * 60;

export interface SessionContext {
  sessionId: string;
  userId: string;
  role: "OWNER" | "BORROWER";
  mfaVerifiedAt: string | null;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** Only a keyed hash of the token is stored; the token itself exists only in the HttpOnly cookie. */
export async function createSession(
  db: Db,
  o: {
    userId: string;
    pepper: string;
    now: string;
    mfaVerified: boolean;
    deviceLabel?: string;
  },
): Promise<{ token: string; id: string }> {
  const token = randomToken(32);
  const id = randomToken(12);
  const nowMs = Date.parse(o.now);
  await db.run(
    "INSERT INTO sessions(id,user_id,token_hash,mfa_verified_at,created_at,last_seen_at,expires_at,absolute_expires_at,device_label) VALUES (?,?,?,?,?,?,?,?,?)",
    [
      id,
      o.userId,
      await hmacHex(o.pepper, `session|${token}`),
      o.mfaVerified ? o.now : null,
      o.now,
      o.now,
      iso(nowMs + SESSION_IDLE_SECONDS * 1000),
      iso(nowMs + SESSION_ABSOLUTE_SECONDS * 1000),
      o.deviceLabel?.slice(0, 80) ?? null,
    ],
  );
  return { token, id };
}

/**
 * Returns null for any invalid state (unknown, revoked, idle-expired, absolute-expired, user disabled/locked).
 * Slides the idle expiry forward, never beyond the absolute limit.
 */
export async function verifySession(
  db: Db,
  token: string,
  pepper: string,
  now: string,
): Promise<SessionContext | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const row = await db.first<{
    id: string;
    user_id: string;
    role: "OWNER" | "BORROWER";
    status: string;
    mfa_verified_at: string | null;
    expires_at: string;
    absolute_expires_at: string;
    revoked_at: string | null;
  }>(
    "SELECT s.id, s.user_id, u.role, u.status, s.mfa_verified_at, s.expires_at, s.absolute_expires_at, s.revoked_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
    [await hmacHex(pepper, `session|${token}`)],
  );
  if (
    !row ||
    row.revoked_at ||
    row.status !== "ACTIVE" ||
    row.expires_at <= now ||
    row.absolute_expires_at <= now
  )
    return null;
  const nextIdle = iso(
    Math.min(
      Date.parse(now) + SESSION_IDLE_SECONDS * 1000,
      Date.parse(row.absolute_expires_at),
    ),
  );
  await db.run(
    "UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?",
    [now, nextIdle, row.id],
  );
  return {
    sessionId: row.id,
    userId: row.user_id,
    role: row.role,
    mfaVerifiedAt: row.mfa_verified_at,
  };
}

export async function revokeSession(
  db: Db,
  sessionId: string,
  now: string,
): Promise<void> {
  await db.run(
    "UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    [now, sessionId],
  );
}
export async function revokeAllSessions(
  db: Db,
  userId: string,
  now: string,
): Promise<void> {
  await db.run(
    "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL",
    [now, userId],
  );
}

export interface SessionSummary {
  /** opaque handle, usable only by the signed-in owner of that session; never the token or its hash */
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  deviceLabel: string | null;
  current: boolean;
}

/** The caller's own live sessions only. Token hashes, MFA times and other users' sessions are never returned. */
export async function listSessions(
  db: Db,
  userId: string,
  currentSessionId: string,
  now: string,
): Promise<SessionSummary[]> {
  const rows = await db.all<{
    id: string;
    created_at: string;
    last_seen_at: string;
    expires_at: string;
    absolute_expires_at: string;
    device_label: string | null;
  }>(
    "SELECT id, created_at, last_seen_at, expires_at, absolute_expires_at, device_label FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ? ORDER BY created_at DESC, id",
    [userId, now, now],
  );
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at,
    lastSeenAt: r.last_seen_at,
    expiresAt:
      r.expires_at < r.absolute_expires_at
        ? r.expires_at
        : r.absolute_expires_at,
    deviceLabel: r.device_label,
    current: r.id === currentSessionId,
  }));
}

/** Revoke + audit in ONE batch so a revoked session always has its audit row; retries if another writer took the chain head. */
async function revokeAudited(
  db: Db,
  update: Stmt,
  e: AuditInput,
): Promise<void> {
  for (let i = 0; i < 8; i++) {
    const head = await chainHead(db);
    try {
      await db.batch([update, await auditStatement(head, e)]);
      return;
    } catch (err) {
      if (
        !/UNIQUE|constraint failed/i.test(
          String((err as Error)?.message ?? err),
        ) ||
        i === 7
      )
        throw err;
    }
  }
}

/**
 * Revoke one of the caller's OWN live sessions. Returns false (and changes nothing) for an unknown id, another user's session
 * or an already-ended one, so callers can answer all three identically (no way to probe other users' session ids).
 */
export async function revokeOwnSession(
  db: Db,
  o: { userId: string; sessionId: string; now: string; requestId: string },
): Promise<boolean> {
  const live = await db.first<{ id: string }>(
    "SELECT id FROM sessions WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ?",
    [o.sessionId, o.userId, o.now, o.now],
  );
  if (!live) return false;
  await revokeAudited(
    db,
    stmt(
      "UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
      o.now,
      o.sessionId,
      o.userId,
    ),
    {
      id: randomToken(12),
      actorId: o.userId,
      action: "auth.session_revoked",
      resourceType: "session",
      resourceId: o.sessionId,
      requestId: o.requestId,
      createdAt: o.now,
    },
  );
  return true;
}

/** "Sign out everywhere else": revokes every live session of the caller except the current one. Returns how many. */
export async function revokeOtherSessions(
  db: Db,
  o: { userId: string; keepSessionId: string; now: string; requestId: string },
): Promise<number> {
  const live = await db.first<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND id <> ? AND revoked_at IS NULL AND expires_at > ? AND absolute_expires_at > ?",
    [o.userId, o.keepSessionId, o.now, o.now],
  );
  const n = Number(live?.n ?? 0);
  if (n === 0) return 0;
  await revokeAudited(
    db,
    stmt(
      "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id <> ? AND revoked_at IS NULL",
      o.now,
      o.userId,
      o.keepSessionId,
    ),
    {
      id: randomToken(12),
      actorId: o.userId,
      action: "auth.other_sessions_revoked",
      resourceType: "user",
      resourceId: o.userId,
      requestId: o.requestId,
      createdAt: o.now,
      details: { count: n },
    },
  );
  return n;
}

/** Owner sessions must have passed MFA; money/settings/export actions need MFA within the last few minutes. */
export function hasRecentMfa(
  ctx: SessionContext,
  now: string,
  maxAgeSeconds = STEP_UP_MAX_AGE_SECONDS,
): boolean {
  return (
    !!ctx.mfaVerifiedAt &&
    Date.parse(now) - Date.parse(ctx.mfaVerifiedAt) <= maxAgeSeconds * 1000
  );
}

/** CSRF token derived from the session token; required in `x-csrf-token` on every state-changing request. */
export const csrfTokenFor = (token: string, pepper: string) =>
  hmacHex(pepper, `csrf|${token}`);
