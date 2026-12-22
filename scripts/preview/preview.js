/*
 * Static preview: the app's own screens, answered from responses recorded on the local demo (fake people, fake money).
 * There is no server here and nothing is saved. This file is never part of the real app.
 */
import { session, transport } from "./js/api.js";
import { start } from "./js/app.js";
import { toast } from "./js/ui.js";

const $ = (id) => document.getElementById(id);
const rows = await (await fetch("./recording.json")).json();
const VIEWS = {
  repaying: "Borrower repaying",
  offered: "Borrower with an offer",
  lender: "Lender",
};
let who = "repaying";
try {
  const kept = sessionStorage.getItem("preview-view");
  if (kept in VIEWS) who = kept;
} catch {
  /* private window: start with the first view */
}
let signedOut = false;

const reply = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
const no = (status, code, message) =>
  reply(status, { error: { code, message, fieldErrors: {}, requestId: "" } });
const PREVIEW =
  "This is a preview with sample data, so nothing is saved or sent.";

transport.fetch = async (url, init) => {
  const path = url.replace("/api/v1", "");
  if (init.method !== "GET") {
    if (path === "/auth/logout") {
      signedOut = true;
      return reply(200, { data: {}, meta: {} });
    }
    if (path.startsWith("/auth/") && signedOut)
      return no(
        409,
        "PREVIEW",
        "Signing in is not part of this preview. Pick a view at the top of the page.",
      );
    return no(409, "PREVIEW", PREVIEW);
  }
  if (signedOut) return no(401, "UNAUTHENTICATED", "Please sign in");
  const mine = rows.filter((r) => r.who === who);
  const hit = mine.find((r) => r.path === path);
  if (hit)
    return reply(200, { data: hit.data, meta: { serverTime: hit.serverTime } });
  const search = /^\/borrowers\?search=(.*)$/.exec(path);
  if (search) {
    const q = decodeURIComponent(search[1]).toLowerCase();
    const all = mine.find((r) => r.path === "/borrowers");
    return reply(200, {
      data: {
        borrowers: all.data.borrowers.filter((b) =>
          `${b.fullName} ${b.publicId}`.toLowerCase().includes(q),
        ),
        hasMore: false,
      },
      meta: { serverTime: all.serverTime },
    });
  }
  if (/^\/(exports|receipts)\//.test(path))
    return no(
      409,
      "PREVIEW",
      "Downloads work in the app, not in this preview.",
    );
  if (/quote\?date=/.test(path))
    return no(409, "PREVIEW", "Working out another day needs the real app.");
  return no(404, "NOT_FOUND", "Not in this preview");
};
window.print = () => toast("Printing works in the app, not in this preview.");

const show = () => {
  for (const b of $("views").querySelectorAll("button"))
    b.setAttribute("aria-pressed", String(b.dataset.view === who));
};
for (const [id, label] of Object.entries(VIEWS)) {
  const b = document.createElement("button");
  b.type = "button";
  b.dataset.view = id;
  b.textContent = label;
  b.addEventListener("click", () => {
    try {
      sessionStorage.setItem("preview-view", id);
    } catch {
      /* the choice just will not survive the reload */
    }
    who = id;
    signedOut = false;
    session.role = session.userId = session.csrf = null;
    session.identifier = "";
    history.replaceState(null, "", "#home");
    show();
    document.dispatchEvent(new Event("preview-view"));
  });
  $("views").append(b);
}
show();
start();

// changing view signs in as somebody else, exactly as the app does it
const { signedIn } = await import("./js/app.js");
document.addEventListener("preview-view", () => signedIn());
