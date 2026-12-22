export const SESSION_COOKIE = "__Host-session";
export const CSRF_HEADER = "x-csrf-token";

export function cookieValue(
  header: string | null,
  name: string,
): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name)
      return part.slice(i + 1).trim();
  }
  return null;
}

/** __Host- prefix forces Secure + Path=/ + no Domain. HttpOnly keeps it from scripts; SameSite=Strict blocks cross-site sends. */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}
