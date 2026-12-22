import { sha256Hex } from "./crypto";
import type { Mime, ScanVerdict, ScannerPort } from "./attachments";

/*
 * Malware scanner adapter: one generic HTTPS client behind the ScannerPort. It talks to a scanning service the OWNER chooses and
 * hosts or buys (for example a small ClamAV wrapper). No such service exists in this repository and nothing here has ever called one.
 *
 * Contract the service must implement (ours, deliberately small):
 *   POST <SCANNER_URL>        body = the raw file bytes, Content-Type: application/octet-stream
 *   Authorization: Bearer <SCANNER_TOKEN>      X-Declared-Type: <mime>
 *   200 application/json      {"verdict":"CLEAN"|"INFECTED","sha256":"<hex of the bytes it scanned>"}
 *
 * Fail closed: the adapter returns CLEAN only for a 200 JSON answer of exactly that shape whose sha256 equals OUR hash of the bytes we
 * sent, so a verdict for some other file can never promote this one. Anything else (timeout, redirect, non-200, oversized or odd
 * response, unknown verdict, hash mismatch, network error) throws, and attachments.ts records FAILED. One attempt, no retries.
 * Errors never contain the token, the URL or the service's output.
 *
 * OFF unless SCANNER_PROVIDER="http" AND the URL is a plain https URL with a real DNS name (no IP literal, localhost, credentials,
 * query or fragment) AND the token is at least 32 characters. Whether the chosen service really detects malware, and whether it
 * keeps uploaded files, is the owner's decision and is UNVERIFIED here.
 */

export const SCANNER_DEFAULT_TIMEOUT_MS = 15_000;
export const SCANNER_MAX_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_CHARS = 512;
const HEX64 = /^[0-9a-f]{64}$/;

export interface ScannerConfig {
  provider?: unknown; // "http"
  url?: unknown;
  token?: unknown; // secret
  timeoutMs?: unknown;
}
export interface ScannerDeps {
  fetch?: typeof fetch;
}

/** A DNS name with at least one dot that is not an IP literal and not an obviously internal name. */
function publicHostname(h: string): boolean {
  const host = h.toLowerCase();
  if (host.includes(":") || host.startsWith("[")) return false; // IPv6 literal
  if (/^[0-9.]+$/.test(host)) return false; // IPv4 literal (any digit-and-dot form)
  if (!host.includes(".") || host.endsWith(".")) return false;
  if (
    host === "localhost" ||
    /\.(local|localhost|internal|lan|home|corp)$/.test(host)
  )
    return false;
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(
    host,
  );
}

export function buildScannerPort(
  cfg: ScannerConfig,
  deps: ScannerDeps = {},
): ScannerPort | null {
  if (cfg.provider !== "http") return null;
  if (typeof cfg.url !== "string" || typeof cfg.token !== "string") return null;
  if (cfg.token.length < 32 || /[\s\u0000-\u001f\u007f]/.test(cfg.token))
    return null;
  let u: URL;
  try {
    u = new URL(cfg.url);
  } catch {
    return null;
  }
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.port !== "" ||
    !publicHostname(u.hostname)
  )
    return null;
  let timeout = SCANNER_DEFAULT_TIMEOUT_MS;
  if (cfg.timeoutMs !== undefined && cfg.timeoutMs !== "") {
    const t = Number(cfg.timeoutMs);
    if (!Number.isInteger(t) || t < 1_000 || t > SCANNER_MAX_TIMEOUT_MS)
      return null;
    timeout = t;
  }
  const endpoint = u.toString();
  const token = cfg.token;
  const doFetch = deps.fetch ?? fetch;

  return {
    async scan(bytes: Uint8Array, mime: Mime): Promise<ScanVerdict> {
      const expected = await sha256Hex(bytes);
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), timeout);
      try {
        const res = await doFetch(endpoint, {
          method: "POST",
          redirect: "error",
          signal: ctl.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/octet-stream",
            "X-Declared-Type": mime,
          },
          body: bytes,
        });
        if (res.status !== 200) throw new Error("scanner refused");
        if (
          !(res.headers.get("content-type") ?? "").startsWith(
            "application/json",
          )
        )
          throw new Error("scanner answer is not JSON");
        const raw = await res.text();
        if (raw.length > MAX_RESPONSE_CHARS) throw new Error("answer too long");
        const j: unknown = JSON.parse(raw);
        if (typeof j !== "object" || j === null || Array.isArray(j))
          throw new Error("bad answer");
        const { verdict, sha256 } = j as Record<string, unknown>;
        if (
          typeof sha256 !== "string" ||
          !HEX64.test(sha256) ||
          sha256 !== expected
        )
          throw new Error("answer is for a different file");
        if (verdict === "CLEAN" || verdict === "INFECTED") return verdict;
        throw new Error("unknown verdict");
      } catch {
        // one generic error: nothing from the service or the network reaches logs or callers
        throw new Error("scanner unavailable");
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
