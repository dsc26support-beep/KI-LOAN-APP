import {
  LEDGER_MAX_LIMIT,
  accountLedger,
  balanceSheet,
  incomeStatement,
  isoDate,
  receivablesReconciliation,
  trialBalance,
} from "./accounting/reports";
import {
  FileDeps,
  getAttachment,
  getOwnAttachment,
  readAttachmentFile,
  readUploadBody,
  scanAttachment,
  uploadAttachment,
} from "./attachments";
import { rateLimitHit } from "./ratelimit";
import { renderTablePdf } from "./accounting/pdf";
import {
  CsvExport,
  MAX_PDF_ROWS,
  exportBankStatement,
  exportBusinessEntries,
  exportDate,
  exportIncomeStatement,
  exportLedger,
  exportTrialBalance,
} from "./accounting/exports";
import { tarawaDate } from "./lending/commands";
import { recordAudit, verifyAuditChain } from "./audit";
import {
  AuthDeps,
  borrowerLoginStart,
  borrowerLoginVerify,
  ownerLogin,
} from "./auth";
import {
  authenticatorConfirm,
  authenticatorStart,
  authenticatorStatus,
} from "./authenticator";
import { constantTimeEqual, randomToken } from "./crypto";
import {
  CSRF_HEADER,
  SESSION_COOKIE,
  cookieValue,
  sessionCookie,
} from "./http";
import {
  SESSION_ABSOLUTE_SECONDS,
  SessionContext,
  csrfTokenFor,
  hasRecentMfa,
  listSessions,
  revokeOtherSessions,
  revokeOwnSession,
  revokeSession,
  verifySession,
} from "./sessions";
import { handleLending, isLendingPath } from "./lending/routes";
import {
  MAX_PROFILE_BYTES,
  currentProfile,
  getBusiness,
  getLogo,
  installManifest,
  saveBusiness,
} from "./profile";
import { getWording, kiribatiOffered, saveWording } from "./wording";
import { registerStart, registerVerify } from "./registration";
import { resetStart, resetVerify } from "./passwordReset";
import { phoneChangeStart, phoneChangeVerify } from "./phoneChange";
import { AppError } from "./util";

export interface AppConfig {
  appOrigin?: string;
  /** null => sessions unavailable: every authenticated route fails closed with 503 */
  auth: AuthDeps | null;
  /** release-gate inputs from server configuration; absent => the gate stays closed */
  env?: { appEnv: unknown; liveLendingEnabled: unknown };
  /** private object store + optional malware scanner; absent => uploads answer 503 (fail closed) */
  files?: FileDeps;
}

const SECURITY_HEADERS: Record<string, string> = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

const MAX_BODY_BYTES = 16 * 1024;
/** A bank statement can hold 2,000 lines. Only the owner's import may be this large. */
const MAX_STATEMENT_BYTES = 512 * 1024;

function respond(
  status: number,
  body: unknown,
  requestId: string,
  extra?: Record<string, string>,
): Response {
  const meta = {
    requestId,
    serverTime: new Date().toISOString(),
    version: "v1",
  };
  const payload =
    status < 400
      ? { data: body, meta }
      : { error: { ...(body as object), requestId } };
  const headers = new Headers(SECURITY_HEADERS);
  for (const [k, v] of Object.entries(extra ?? {})) headers.append(k, v);
  return new Response(JSON.stringify(payload), { status, headers });
}

async function readJson(
  req: Request,
  max = MAX_BODY_BYTES,
): Promise<Record<string, unknown>> {
  if (
    !(req.headers.get("content-type") ?? "")
      .toLowerCase()
      .startsWith("application/json")
  )
    throw new AppError(
      415,
      "UNSUPPORTED_MEDIA_TYPE",
      "Content-Type must be application/json",
    );
  const text = await req.text();
  if (new TextEncoder().encode(text).length > max)
    throw new AppError(413, "PAYLOAD_TOO_LARGE", "Request body too large");
  try {
    const v = JSON.parse(text);
    if (v === null || typeof v !== "object" || Array.isArray(v))
      throw new Error();
    return v as Record<string, unknown>;
  } catch {
    throw new AppError(400, "BAD_REQUEST", "Malformed JSON body");
  }
}

function str(
  b: Record<string, unknown>,
  k: string,
  max = 256,
  required = true,
): string {
  const v = b[k];
  if (v === undefined && !required) return "";
  if (typeof v !== "string" || v.length === 0 || v.length > max)
    throw new AppError(422, "VALIDATION", `Invalid ${k}`, { [k]: "invalid" });
  return v;
}

export function originAllowed(
  req: Request,
  appOrigin: string | undefined,
): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  return !!appOrigin && req.headers.get("origin") === appOrigin;
}

interface Authed {
  ctx: SessionContext;
  token: string;
}

export function createApp(cfg: AppConfig) {
  async function authenticate(
    req: Request,
    requireCsrf: boolean,
  ): Promise<Authed> {
    if (!cfg.auth)
      throw new AppError(503, "UNAVAILABLE", "Service temporarily unavailable");
    const token = cookieValue(req.headers.get("cookie"), SESSION_COOKIE);
    const ctx = token
      ? await verifySession(cfg.auth.db, token, cfg.auth.pepper, cfg.auth.now())
      : null;
    if (!token || !ctx)
      throw new AppError(401, "UNAUTHENTICATED", "Authentication required");
    if (requireCsrf) {
      const sent = req.headers.get(CSRF_HEADER) ?? "";
      if (!constantTimeEqual(sent, await csrfTokenFor(token, cfg.auth.pepper)))
        throw new AppError(403, "CSRF", "Invalid CSRF token");
    }
    return { ctx, token };
  }

  /** Deny by default: role must match exactly; owner sessions must have passed MFA. Denials are audited. */
  async function requireRole(
    req: Request,
    role: "OWNER" | "BORROWER",
    requireCsrf: boolean,
  ): Promise<Authed> {
    const a = await authenticate(req, requireCsrf);
    const mfaMissing = a.ctx.role === "OWNER" && !a.ctx.mfaVerifiedAt;
    if (a.ctx.role !== role || mfaMissing) {
      await recordAudit(cfg.auth!.db, {
        id: randomToken(12),
        actorId: a.ctx.userId,
        action: "authz.denied",
        resourceType: "route",
        resourceId: new URL(req.url).pathname,
        requestId: null,
        createdAt: cfg.auth!.now(),
        details: { role: a.ctx.role, required: role },
      });
      throw new AppError(403, "FORBIDDEN", "Forbidden");
    }
    return a;
  }

  /** For money, settings, exports and recovery: MFA must have been verified recently. */
  function requireStepUp(a: Authed): void {
    if (!hasRecentMfa(a.ctx, cfg.auth!.now()))
      throw new AppError(
        403,
        "STEP_UP_REQUIRED",
        "Re-verify your authenticator to continue",
      );
  }
  void requireStepUp;

  async function route(req: Request, requestId: string): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;
    if (!p.startsWith("/api/v1/"))
      throw new AppError(404, "NOT_FOUND", "Not found");
    if (!originAllowed(req, cfg.appOrigin))
      throw new AppError(403, "FORBIDDEN", "Origin not allowed");
    const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
    const path = p.slice("/api/v1".length);

    if (m === "GET" && path === "/health/live")
      return respond(200, { status: "ok" }, requestId);

    if (path === "/business-profile" || path.startsWith("/business-profile/")) {
      if (!cfg.auth)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      const db = cfg.auth.db;
      if (m === "GET" && path === "/business-profile") {
        // public, except payment instructions and most of the lender's own words, which need a valid sign-in
        const token = cookieValue(req.headers.get("cookie"), SESSION_COOKIE);
        const known =
          !!token &&
          !!(await verifySession(db, token, cfg.auth.pepper, cfg.auth.now()));
        return respond(
          200,
          {
            ...(await getBusiness(db, known)),
            ...(await getWording(db, known)),
            kiribati: kiribatiOffered(cfg.env?.appEnv),
          },
          requestId,
        );
      }
      if (m === "GET" && path === "/business-profile/manifest") {
        const headers = new Headers(SECURITY_HEADERS);
        headers.set("content-type", "application/manifest+json");
        headers.set("cache-control", "no-cache");
        return new Response(JSON.stringify(await installManifest(db)), {
          status: 200,
          headers,
        });
      }
      const lm = /^\/business-profile\/logo\/([0-9a-f]{64})$/.exec(path);
      if (m === "GET" && lm) {
        const png = await getLogo(db, lm[1]!);
        if (!png) throw new AppError(404, "NOT_FOUND", "Not found");
        const headers = new Headers(SECURITY_HEADERS);
        headers.set("content-type", "image/png");
        // the address is the picture's own fingerprint, so it can be kept for good
        headers.set("cache-control", "public, max-age=31536000, immutable");
        headers.set("content-security-policy", "default-src 'none'; sandbox");
        return new Response(png, { status: 200, headers });
      }
      const save =
        path === "/business-profile"
          ? saveBusiness
          : path === "/business-profile/wording"
            ? saveWording
            : null;
      if (m === "POST" && save) {
        const a = await requireRole(req, "OWNER", true);
        requireStepUp(a);
        const now = cfg.auth.now();
        const idempotencyKey = req.headers.get("idempotency-key") ?? "";
        if (!/^[\x21-\x7e]{8,128}$/.test(idempotencyKey))
          throw new AppError(
            400,
            "IDEMPOTENCY_KEY_REQUIRED",
            "An Idempotency-Key header of 8-128 visible characters is required",
          );
        if (
          !(await rateLimitHit(
            db,
            `business-save:${a.ctx.userId}`,
            30,
            3600,
            Date.parse(now),
          ))
        )
          throw new AppError(
            429,
            "RATE_LIMITED",
            "Too many changes; try again later",
          );
        const r = await save(
          {
            db,
            actor: { userId: a.ctx.userId, role: a.ctx.role },
            env: cfg.env ?? { appEnv: undefined, liveLendingEnabled: false },
            now,
            idempotencyKey,
          },
          await readJson(
            req,
            save === saveBusiness ? MAX_PROFILE_BYTES : MAX_BODY_BYTES,
          ),
        );
        return respond(200, r.outcome, requestId);
      }
      throw new AppError(404, "NOT_FOUND", "Not found");
    }
    if (m === "POST" && path === "/auth/owner/login") {
      if (!cfg.auth)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      const b = await readJson(req);
      const { token } = await ownerLogin(cfg.auth, {
        identifier: str(b, "identifier"),
        password: str(b, "password", 1024),
        totp: str(b, "totp", 12, false) || undefined,
        recoveryCode: str(b, "recoveryCode", 32, false) || undefined,
        ip,
      });
      return respond(
        200,
        { csrfToken: await csrfTokenFor(token, cfg.auth.pepper) },
        requestId,
        { "set-cookie": sessionCookie(token, SESSION_ABSOLUTE_SECONDS) },
      );
    }
    if (m === "POST" && path === "/auth/login") {
      if (!cfg.auth)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      const b = await readJson(req);
      return respond(
        200,
        await borrowerLoginStart(cfg.auth, {
          phone: str(b, "phone", 32),
          password: str(b, "password", 1024),
          ip,
        }),
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/otp/verify") {
      if (!cfg.auth)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      const b = await readJson(req);
      const { token } = await borrowerLoginVerify(cfg.auth, {
        challengeId: str(b, "challengeId", 64),
        code: str(b, "code", 12),
        ip,
      });
      return respond(
        200,
        { csrfToken: await csrfTokenFor(token, cfg.auth.pepper) },
        requestId,
        { "set-cookie": sessionCookie(token, SESSION_ABSOLUTE_SECONDS) },
      );
    }
    if (m === "POST" && path === "/auth/register/start") {
      if (!cfg.auth)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      const b = await readJson(req);
      return respond(
        200,
        await registerStart(cfg.auth, {
          phone: str(b, "phone", 32),
          password: str(b, "password", 1024),
          fullName: str(b, "fullName", 200),
          dateOfBirth: str(b, "dateOfBirth", 10),
          ip,
        }),
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/register/verify") {
      if (!cfg.auth)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      const b = await readJson(req);
      return respond(
        200,
        await registerVerify(cfg.auth, {
          registrationId: str(b, "registrationId", 64),
          code: str(b, "code", 12),
          ip,
        }),
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/reset/start") {
      if (!cfg.auth)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      const b = await readJson(req);
      return respond(
        200,
        await resetStart(cfg.auth, { phone: str(b, "phone", 32), ip }),
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/reset/verify") {
      if (!cfg.auth)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "Service temporarily unavailable",
        );
      const b = await readJson(req);
      return respond(
        200,
        await resetVerify(cfg.auth, {
          resetId: str(b, "resetId", 64),
          code: str(b, "code", 12),
          newPassword: str(b, "newPassword", 1024),
          ip,
        }),
        requestId,
      );
    }
    if (m === "GET" && path === "/auth/me") {
      const a = await authenticate(req, false);
      return respond(
        200,
        {
          userId: a.ctx.userId,
          role: a.ctx.role,
          csrfToken: await csrfTokenFor(a.token, cfg.auth!.pepper),
        },
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/logout") {
      const a = await authenticate(req, true);
      await revokeSession(cfg.auth!.db, a.ctx.sessionId, cfg.auth!.now());
      return respond(200, { loggedOut: true }, requestId, {
        "set-cookie": sessionCookie("", 0),
      });
    }
    if (
      path === "/auth/sessions" ||
      path === "/auth/sessions/revoke" ||
      path === "/auth/sessions/revoke-others"
    ) {
      const isRead = m === "GET" && path === "/auth/sessions";
      const isWrite = m === "POST" && path !== "/auth/sessions";
      if (!isRead && !isWrite)
        throw new AppError(404, "NOT_FOUND", "Not found");
      const a = await authenticate(req, isWrite);
      if (a.ctx.role === "OWNER" && !a.ctx.mfaVerifiedAt)
        throw new AppError(403, "FORBIDDEN", "Forbidden");
      const now = cfg.auth!.now();
      const db = cfg.auth!.db;
      if (isRead)
        return respond(
          200,
          {
            sessions: await listSessions(
              db,
              a.ctx.userId,
              a.ctx.sessionId,
              now,
            ),
          },
          requestId,
        );
      if (path === "/auth/sessions/revoke-others")
        return respond(
          200,
          {
            revoked: await revokeOtherSessions(db, {
              userId: a.ctx.userId,
              keepSessionId: a.ctx.sessionId,
              now,
              requestId,
            }),
          },
          requestId,
        );
      const b = await readJson(req);
      const sessionId = str(b, "sessionId", 64);
      // unknown, someone else's and already-ended sessions all get the same answer
      if (
        !(await revokeOwnSession(db, {
          userId: a.ctx.userId,
          sessionId,
          now,
          requestId,
        }))
      )
        throw new AppError(404, "NOT_FOUND", "Not found");
      const own = sessionId === a.ctx.sessionId;
      return respond(
        200,
        { revoked: true, signedOut: own },
        requestId,
        own ? { "set-cookie": sessionCookie("", 0) } : undefined,
      );
    }
    if (m === "GET" && path === "/auth/owner/authenticator") {
      const a = await requireRole(req, "OWNER", false);
      return respond(
        200,
        await authenticatorStatus(cfg.auth!, a.ctx.userId),
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/owner/authenticator/start") {
      const a = await requireRole(req, "OWNER", true);
      requireStepUp(a);
      const b = await readJson(req);
      return respond(
        200,
        await authenticatorStart(cfg.auth!, {
          userId: a.ctx.userId,
          sessionId: a.ctx.sessionId,
          password: str(b, "password", 1024),
          ip,
        }),
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/owner/authenticator/confirm") {
      // no second step-up: the request itself expires, and it is tied to the session that passed one
      const a = await requireRole(req, "OWNER", true);
      const b = await readJson(req);
      return respond(
        200,
        await authenticatorConfirm(cfg.auth!, {
          userId: a.ctx.userId,
          sessionId: a.ctx.sessionId,
          totp: str(b, "totp", 12),
          ip,
          requestId,
        }),
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/phone/start") {
      const a = await requireRole(req, "BORROWER", true);
      const b = await readJson(req);
      return respond(
        200,
        await phoneChangeStart(cfg.auth!, {
          userId: a.ctx.userId,
          currentPassword: str(b, "currentPassword", 1024),
          newPhone: str(b, "newPhone", 32),
          ip,
        }),
        requestId,
      );
    }
    if (m === "POST" && path === "/auth/phone/verify") {
      const a = await requireRole(req, "BORROWER", true);
      const b = await readJson(req);
      return respond(
        200,
        await phoneChangeVerify(cfg.auth!, {
          userId: a.ctx.userId,
          keepSessionId: a.ctx.sessionId,
          changeId: str(b, "changeId", 64),
          code: str(b, "code", 12),
          ip,
        }),
        requestId,
      );
    }
    if (path.startsWith("/accounting/")) {
      // read-only reports, OWNER only (borrowers and anonymous callers never see the books)
      if (m !== "GET") throw new AppError(404, "NOT_FOUND", "Not found");
      await requireRole(req, "OWNER", false);
      const db = cfg.auth!.db;
      const q = url.searchParams;
      const today = () => cfg.auth!.now().slice(0, 10);
      const intParam = (k: string, def: number, min: number, max: number) => {
        const raw = q.get(k);
        if (raw === null) return def;
        if (!/^\d{1,6}$/.test(raw) || Number(raw) < min || Number(raw) > max)
          throw new AppError(422, "VALIDATION", `Invalid ${k}`, {
            [k]: "invalid",
          });
        return Number(raw);
      };
      if (path === "/accounting/trial-balance")
        return respond(
          200,
          await trialBalance(db, isoDate(q.get("asOf") ?? today(), "asOf")),
          requestId,
        );
      if (path === "/accounting/balance-sheet")
        return respond(
          200,
          await balanceSheet(db, isoDate(q.get("asOf") ?? today(), "asOf")),
          requestId,
        );
      if (path === "/accounting/income-statement")
        return respond(
          200,
          await incomeStatement(
            db,
            isoDate(q.get("from"), "from"),
            isoDate(q.get("to") ?? today(), "to"),
          ),
          requestId,
        );
      if (path === "/accounting/receivables")
        return respond(
          200,
          await receivablesReconciliation(
            db,
            isoDate(q.get("asOf") ?? today(), "asOf"),
          ),
          requestId,
        );
      if (path === "/accounting/ledger") {
        const code = q.get("account") ?? "";
        if (!/^\d{4}$/.test(code))
          throw new AppError(422, "VALIDATION", "Invalid account", {
            account: "4-digit code",
          });
        return respond(
          200,
          await accountLedger(db, {
            code,
            from: isoDate(q.get("from"), "from"),
            to: isoDate(q.get("to") ?? today(), "to"),
            limit: intParam("limit", 200, 1, LEDGER_MAX_LIMIT),
            offset: intParam("offset", 0, 0, 1_000_000),
          }),
          requestId,
        );
      }
    }
    if (m === "GET" && path === "/admin/audit/verify") {
      await requireRole(req, "OWNER", false);
      return respond(200, await verifyAuditChain(cfg.auth!.db), requestId);
    }
    if (m === "GET" && path.startsWith("/exports/")) {
      // CSV exports: owner + recent MFA; every export is rate-limited and audited (name, row count - never the content)
      const a = await requireRole(req, "OWNER", false);
      requireStepUp(a);
      const now = cfg.auth!.now();
      if (
        !(await rateLimitHit(
          cfg.auth!.db,
          `export:${a.ctx.userId}`,
          20,
          3600,
          Date.parse(now),
        ))
      )
        throw new AppError(
          429,
          "RATE_LIMITED",
          "Too many exports; try again later",
        );
      const q = url.searchParams;
      const today = tarawaDate(now);
      const db = cfg.auth!.db;
      const need = (k: string) => {
        const v = q.get(k);
        if (v === null)
          throw new AppError(422, "VALIDATION", `Missing ${k}`, {
            [k]: "required",
          });
        return v;
      };
      const name = path.slice("/exports/".length);
      const format = q.get("format") ?? "csv";
      if (format !== "csv" && format !== "pdf")
        throw new AppError(422, "VALIDATION", "Invalid format", {
          format: "csv or pdf",
        });
      let ex: CsvExport;
      if (name === "trial-balance")
        ex = await exportTrialBalance(
          db,
          exportDate(q.get("asOf") ?? today, "asOf"),
        );
      else if (name === "income-statement")
        ex = await exportIncomeStatement(
          db,
          exportDate(need("from"), "from"),
          exportDate(q.get("to") ?? today, "to"),
        );
      else if (name === "ledger") {
        const code = need("account");
        if (!/^\d{4}$/.test(code))
          throw new AppError(422, "VALIDATION", "Invalid account", {
            account: "4-digit code",
          });
        ex = await exportLedger(
          db,
          code,
          exportDate(need("from"), "from"),
          exportDate(q.get("to") ?? today, "to"),
        );
      } else if (name === "business-entries")
        ex = await exportBusinessEntries(
          db,
          exportDate(need("from"), "from"),
          exportDate(q.get("to") ?? today, "to"),
        );
      else if (name === "bank-statement") {
        const id = need("statementId");
        if (!/^[A-Za-z0-9-]{1,64}$/.test(id))
          throw new AppError(404, "NOT_FOUND", "Not found");
        ex = await exportBankStatement(db, id);
      } else throw new AppError(404, "NOT_FOUND", "Not found");
      if (format === "pdf" && ex.rows > MAX_PDF_ROWS)
        throw new AppError(
          422,
          "TOO_MANY_ROWS",
          `More than ${MAX_PDF_ROWS} rows for a PDF; narrow the date range or use the CSV`,
          { range: "too wide" },
        );
      await recordAudit(db, {
        id: randomToken(12),
        actorId: a.ctx.userId,
        action: "export.generated",
        resourceType: "export",
        resourceId: name,
        requestId,
        createdAt: now,
        details: { rows: ex.rows, format },
      });
      const headers = new Headers(SECURITY_HEADERS);
      if (format === "pdf") {
        headers.set("content-type", "application/pdf");
        headers.set(
          "content-disposition",
          `attachment; filename="${ex.filename.replace(/\.csv$/, ".pdf")}"`,
        );
        headers.set("content-security-policy", "default-src 'none'; sandbox");
        const name = (await currentProfile(db))?.name;
        const table = name
          ? { ...ex.table, subtitle: [name, ...ex.table.subtitle] }
          : ex.table;
        return new Response(renderTablePdf(table, { generatedAt: now }), {
          status: 200,
          headers,
        });
      }
      headers.set("content-type", "text/csv; charset=utf-8");
      headers.set(
        "content-disposition",
        `attachment; filename="${ex.filename}"`,
      );
      headers.set("content-security-policy", "default-src 'none'; sandbox");
      return new Response(ex.csv, { status: 200, headers });
    }
    if (path === "/evidence" || path.startsWith("/evidence/")) {
      // borrower payment evidence: raw bytes in, own-file status out. No download, no scan trigger, no listing.
      const writes = m === "POST";
      const a = await requireRole(req, "BORROWER", writes);
      const now = cfg.auth!.now();
      const ctx = {
        db: cfg.auth!.db,
        actor: { userId: a.ctx.userId, role: a.ctx.role },
        env: cfg.env ?? { appEnv: undefined, liveLendingEnabled: false },
        now,
        idempotencyKey: req.headers.get("idempotency-key") ?? "",
      };
      if (writes) {
        if (!/^[\x21-\x7e]{8,128}$/.test(ctx.idempotencyKey))
          throw new AppError(
            400,
            "IDEMPOTENCY_KEY_REQUIRED",
            "An Idempotency-Key header of 8-128 visible characters is required",
          );
        if (
          !(await rateLimitHit(
            cfg.auth!.db,
            `evidence-upload:${a.ctx.userId}`,
            10,
            3600,
            Date.parse(now),
          ))
        )
          throw new AppError(
            429,
            "RATE_LIMITED",
            "Too many uploads; try again later",
          );
      }
      if (!cfg.files)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "File storage is not configured",
        );
      if (m === "POST" && path === "/evidence") {
        const bytes = await readUploadBody(req);
        const r = await uploadAttachment(
          ctx,
          cfg.files,
          {
            bytes,
            declaredMime: req.headers.get("content-type") ?? "",
          },
          { borrower: true },
        );
        return respond(200, r.outcome, requestId);
      }
      const em = /^\/evidence\/([A-Za-z0-9-]{1,64})$/.exec(path);
      if (m === "GET" && em)
        return respond(
          200,
          await getOwnAttachment(ctx.db, a.ctx.userId, em[1]!),
          requestId,
        );
      throw new AppError(404, "NOT_FOUND", "Not found");
    }
    if (path === "/receipts" || path.startsWith("/receipts/")) {
      // owner only; uploads are raw bytes (not JSON) so they cannot go through the JSON route table
      const writes = m === "POST";
      const a = await requireRole(req, "OWNER", writes);
      const now = cfg.auth!.now();
      const ctx = {
        db: cfg.auth!.db,
        actor: { userId: a.ctx.userId, role: a.ctx.role },
        env: cfg.env ?? { appEnv: undefined, liveLendingEnabled: false },
        now,
        idempotencyKey: req.headers.get("idempotency-key") ?? "",
      };
      const sub = path.slice("/receipts".length);
      if (writes) {
        requireStepUp(a);
        if (!/^[\x21-\x7e]{8,128}$/.test(ctx.idempotencyKey))
          throw new AppError(
            400,
            "IDEMPOTENCY_KEY_REQUIRED",
            "An Idempotency-Key header of 8-128 visible characters is required",
          );
        if (
          !(await rateLimitHit(
            cfg.auth!.db,
            `receipt-upload:${a.ctx.userId}`,
            30,
            3600,
            Date.parse(now),
          ))
        )
          throw new AppError(
            429,
            "RATE_LIMITED",
            "Too many uploads; try again later",
          );
      }
      if (!cfg.files)
        throw new AppError(
          503,
          "UNAVAILABLE",
          "File storage is not configured",
        );
      if (m === "POST" && sub === "") {
        const bytes = await readUploadBody(req);
        const r = await uploadAttachment(ctx, cfg.files, {
          bytes,
          declaredMime: req.headers.get("content-type") ?? "",
        });
        return respond(200, r.outcome, requestId);
      }
      const mm = /^\/([A-Za-z0-9-]{1,64})(\/file|\/scan)?$/.exec(sub);
      if (mm && m === "GET" && !mm[2])
        return respond(200, await getAttachment(ctx.db, mm[1]!), requestId);
      if (mm && m === "GET" && mm[2] === "/file") {
        const f = await readAttachmentFile(ctx.db, cfg.files, mm[1]!);
        const headers = new Headers(SECURITY_HEADERS);
        headers.set("content-type", f.mime);
        headers.set(
          "content-disposition",
          `attachment; filename="${f.filename}"`,
        );
        headers.set("content-security-policy", "default-src 'none'; sandbox");
        return new Response(f.bytes, { status: 200, headers });
      }
      if (mm && m === "POST" && mm[2] === "/scan") {
        const r = await scanAttachment(ctx, cfg.files, {
          attachmentId: mm[1]!,
        });
        return respond(200, r.outcome, requestId);
      }
      throw new AppError(404, "NOT_FOUND", "Not found");
    }
    if (isLendingPath(path)) {
      const a = await authenticate(req, m !== "GET");
      // an owner session that never passed MFA gets nothing, same as every other owner route
      if (a.ctx.role === "OWNER" && !a.ctx.mfaVerifiedAt) {
        await recordAudit(cfg.auth!.db, {
          id: randomToken(12),
          actorId: a.ctx.userId,
          action: "authz.denied",
          resourceType: "route",
          resourceId: p,
          requestId: null,
          createdAt: cfg.auth!.now(),
          details: { role: a.ctx.role, required: "MFA" },
        });
        throw new AppError(403, "FORBIDDEN", "Forbidden");
      }
      const now = cfg.auth!.now();
      const res = await handleLending(
        {
          db: cfg.auth!.db,
          // the release gate comes from server configuration only; missing config means closed
          env: cfg.env ?? { appEnv: undefined, liveLendingEnabled: false },
          now,
          sms: cfg.auth!.sms,
          pepper: cfg.auth!.pepper,
        },
        {
          method: m,
          path,
          query: url.searchParams,
          body: () =>
            readJson(
              req,
              a.ctx.role === "OWNER" && path === "/bank/statements"
                ? MAX_STATEMENT_BYTES
                : MAX_BODY_BYTES,
            ),
          idempotencyKey: req.headers.get("idempotency-key"),
          actor: { userId: a.ctx.userId, role: a.ctx.role },
          stepUp: hasRecentMfa(a.ctx, now),
        },
      );
      if (res.matched) return respond(200, res.data, requestId);
    }
    // Everything else is deny-by-default until its domain commands exist.
    throw new AppError(404, "NOT_FOUND", "Not found");
  }

  return async function handle(req: Request): Promise<Response> {
    const requestId = randomToken(8);
    try {
      return await route(req, requestId);
    } catch (e) {
      if (e instanceof AppError)
        return respond(
          e.status,
          { code: e.code, message: e.message, fieldErrors: e.fieldErrors },
          requestId,
        );
      // Never leak internals; details belong in redacted server logs keyed by requestId.
      return respond(
        500,
        { code: "INTERNAL", message: "Unexpected error" },
        requestId,
      );
    }
  };
}
