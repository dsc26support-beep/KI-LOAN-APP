/*
 * The only place that talks to the server. Rules:
 *  - the session lives in an HttpOnly cookie; the CSRF token is held in memory only (never localStorage, never a URL)
 *  - reads are retried on a dropped connection; writes are never retried by themselves
 *  - a write whose answer was lost is reported as UNCONFIRMED and must be repeated with the SAME idempotency key
 */

/** Replaceable so the static preview can answer from recorded fake data. The real app never changes it. */
export const transport = { fetch: (url, init) => fetch(url, init) };

export const session = {
  role: null,
  userId: null,
  csrf: null,
  /** kept in memory only, to pre-fill the owner's re-verification dialog */
  identifier: "",
  /** the owner signed in with a recovery code, so may have lost the authenticator */
  recovered: false,
  serverTime: null,
  lastSync: null,
};

export class ApiError extends Error {
  constructor(status, code, message, fields = {}, requestId = "") {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields;
    this.requestId = requestId;
  }
}

/** Set by app.js: asks the owner for password + authenticator code; resolves true once re-verified. */
export const hooks = { stepUp: async () => false, signedOut: () => {} };

export const newKey = () => crypto.randomUUID();

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function send(path, init) {
  try {
    return await transport.fetch(`/api/v1${path}`, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(init.timeout ?? 25_000),
      ...init,
    });
  } catch {
    throw new ApiError(0, "NETWORK", "No connection to the server.");
  }
}

async function readJson(res) {
  let j;
  try {
    j = await res.json();
  } catch {
    throw new ApiError(
      res.status,
      "BAD_RESPONSE",
      "The server gave an unexpected answer.",
    );
  }
  if (!res.ok) {
    const e = j.error ?? {};
    if (res.status === 401 && e.code === "UNAUTHENTICATED") {
      const was = session.role;
      session.role = session.userId = session.csrf = null;
      if (was) hooks.signedOut();
    }
    throw new ApiError(
      res.status,
      e.code ?? "ERROR",
      e.message ?? "Something went wrong.",
      e.fieldErrors,
      e.requestId,
    );
  }
  session.serverTime = j.meta?.serverTime ?? session.serverTime;
  session.lastSync = new Date();
  return j.data;
}

export async function get(path) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await readJson(await send(path, { method: "GET" }));
    } catch (e) {
      if (e.code !== "NETWORK" || attempt >= 2) throw e;
      await wait(400 * 2 ** attempt + Math.random() * 300);
    }
  }
}

async function write(path, init, key) {
  const go = async () =>
    readJson(
      await send(path, {
        method: "POST",
        ...init,
        headers: {
          ...init.headers,
          ...(session.csrf ? { "x-csrf-token": session.csrf } : {}),
          ...(key ? { "idempotency-key": key } : {}),
        },
      }),
    );
  try {
    return await go();
  } catch (e) {
    if (e.code === "STEP_UP_REQUIRED" && (await hooks.stepUp())) return go();
    if (e.code === "NETWORK" || e.code === "BAD_RESPONSE")
      throw new ApiError(
        0,
        "UNCONFIRMED",
        "The connection dropped before the server answered, so this may or may not have been saved. Press the button again: it will not be done twice.",
      );
    throw e;
  }
}

export const post = (path, body = {}, key) =>
  write(
    path,
    {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    key,
  );

/** Raw file upload. An uploaded file is only a file: it is not a submitted or verified payment. */
export const upload = (path, file, key) =>
  write(
    path,
    { headers: { "content-type": file.type }, body: file, timeout: 180_000 },
    key,
  );

/** Downloads (exports, evidence) come back as bytes, never as a page. */
export async function download(path, filename) {
  const go = async () => {
    const res = await send(path, { method: "GET", timeout: 60_000 });
    if (!res.ok) await readJson(res);
    return res.blob();
  };
  let blob;
  try {
    blob = await go();
  } catch (e) {
    if (e.code !== "STEP_UP_REQUIRED" || !(await hooks.stepUp())) throw e;
    blob = await go();
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
}

/** Loads who is signed in. Returns false when nobody is. */
export async function whoAmI() {
  try {
    const me = await get("/auth/me");
    session.role = me.role;
    session.userId = me.userId;
    session.csrf = me.csrfToken;
    return true;
  } catch (e) {
    if (e.status === 401) return false;
    throw e;
  }
}

/** Today in Tarawa (UTC+12), from the server's clock when we have it. */
export const today = () =>
  new Date(Date.parse(session.serverTime ?? new Date().toISOString()) + 432e5)
    .toISOString()
    .slice(0, 10);
