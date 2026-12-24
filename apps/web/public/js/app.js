import { ApiError, get, hooks, post, session, whoAmI } from "./api.js";
import { authViews } from "./auth.js";
import { businessName, refreshBusiness } from "./business.js";
import { purgeDrafts } from "./drafts.js";
import {
  dialog,
  errorText,
  form,
  h,
  link,
  more,
  note,
  stamp,
  title,
} from "./ui.js";

/*
 * Shell and router. A screen is `async (id) => nodes`; its address is #name or #name-id. Owner and borrower code is loaded only
 * for that role. What a role may see is decided by the SERVER; the lists here only decide which menu to draw.
 */

const NAV = {
  BORROWER: [
    ["home", "Home", "M3 11 12 4l9 7M6 9.5V20h12V9.5"],
    ["loans", "My loan", "M5 3h10l4 4v14H5zM9 12h6M9 16h6"],
    ["pay", "Pay", "M3 7h18v11H3zM3 11h18M7 15h3"],
    [
      "account",
      "Account",
      "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 20c1-4 4-5 7-5s6 1 7 5",
    ],
  ],
  OWNER: [
    ["home", "Today", "M3 11 12 4l9 7M6 9.5V20h12V9.5"],
    ["claims", "Payments", "M3 7h18v11H3zM3 11h18M7 15h3"],
    ["loans", "Loans", "M5 3h10l4 4v14H5zM9 12h6M9 16h6"],
    [
      "borrowers",
      "Borrowers",
      "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 20c1-4 4-5 7-5s6 1 7 5",
    ],
    ["money", "Money", "M4 20V10M10 20V4M16 20v-8M21 20H3"],
  ],
};
/** Which menu item is current on a deeper screen. */
const PARENT = {
  apply: "home",
  application: "home",
  applications: "home",
  loan: "loans",
  agreement: "loans",
  receipt: "loans",
  borrower: "borrowers",
  account: "account",
  accounts: "money",
  entries: "money",
  reports: "money",
  months: "money",
  year: "money",
  statements: "money",
  statement: "money",
  holidays: "loans",
};

const $ = (id) => document.getElementById(id);
let views = authViews;
let turn = 0;

function icon(d) {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", d);
  s.append(p);
  return s;
}

function drawChrome(current) {
  const items = NAV[session.role] ?? [];
  document.body.dataset.role = session.role ?? "none";
  $("nav").replaceChildren(
    ...items.map(([name, label, d]) => {
      const a = link(name, "");
      a.append(icon(d), h("span", {}, label));
      if ((PARENT[current] ?? current) === name)
        a.setAttribute("aria-current", "page");
      return a;
    }),
  );
  $("nav").hidden = !items.length;
  $("user").replaceChildren(
    ...(session.role
      ? [
          session.role === "OWNER" &&
            link("business", "Settings", "quiet-link"),
          h(
            "button",
            { type: "button", class: "plain small", onclick: signOut },
            "Sign out",
          ),
        ].filter(Boolean)
      : []),
  );
}

export function go(hash) {
  if (location.hash === `#${hash}`) render();
  else location.hash = hash;
}
export const reload = () => render();

async function render() {
  const mine = ++turn;
  const raw = location.hash.slice(1);
  const cut = raw.indexOf("-");
  let name = cut < 0 ? raw : raw.slice(0, cut);
  const id = cut < 0 ? "" : raw.slice(cut + 1);
  if (!Object.hasOwn(views, name)) name = session.role ? "home" : "signin";
  const main = $("main");
  drawChrome(name);
  main.setAttribute("aria-busy", "true");
  // only shown when the answer is slow, so fast screens do not flicker
  const slow = setTimeout(() => {
    if (mine === turn)
      main.replaceChildren(
        h("p", { class: "loading", role: "status" }, "Loading…"),
      );
  }, 250);
  let nodes;
  try {
    nodes = await views[name](/^[A-Za-z0-9_-]{0,64}$/.test(id) ? id : "");
  } catch (e) {
    if (!(e instanceof ApiError)) console.error(e);
    nodes = [
      title(e.status === 404 ? "Not found" : "This page could not be loaded"),
      note(
        "bad",
        h(
          "p",
          {},
          e.status === 404
            ? "This does not exist, or it is not yours to see."
            : errorText(e),
        ),
      ),
      h(
        "div",
        { class: "actions" },
        h("button", { type: "button", onclick: render }, "Try again"),
      ),
    ];
  }
  clearTimeout(slow);
  if (mine !== turn) return;
  main.removeAttribute("aria-busy");
  main.replaceChildren(...[nodes].flat(9).filter(Boolean));
  const head = main.querySelector("h1");
  document.title = `${head?.textContent ?? "Loans"} · ${businessName()}`;
  head?.focus({ preventScroll: true });
  scrollTo(0, 0);
  drawConnection();
}

function drawConnection() {
  const off = navigator.onLine === false;
  $("offline").hidden = !off;
  $("offline").textContent = off
    ? `You are offline. What you see may be out of date${session.lastSync ? ` (last updated ${stamp(session.lastSync.toISOString())})` : ""}. Payments and approvals need a connection.`
    : "";
}

/* ------------------------------------------------------------ session */

export async function signedIn() {
  await whoAmI();
  refreshBusiness(); // payment instructions are only given to people who are signed in
  await loadRole();
  history.replaceState(null, "", "#home");
  await render();
}

async function loadRole() {
  views =
    session.role === "OWNER"
      ? (await import("./owner.js")).ownerViews
      : session.role === "BORROWER"
        ? (await import("./borrower.js")).borrowerViews
        : authViews;
}

async function signOut() {
  await purgeDrafts();
  try {
    await post("/auth/logout");
  } catch (e) {
    if (e.status !== 401) {
      dialog(
        "You are still signed in",
        h(
          "form",
          { method: "dialog" },
          h(
            "p",
            { role: "alert" },
            "The server could not be reached, so your sign-in could not be ended. Try again when you are connected. If this is a shared device, do not leave it unattended.",
          ),
          h("div", { class: "actions" }, h("button", {}, "OK")),
        ),
      );
      return;
    }
  }
  session.role = session.userId = session.csrf = null;
  session.identifier = "";
  session.recovered = false;
  views = authViews;
  refreshBusiness();
  history.replaceState(null, "", "#signin");
  render();
}

hooks.signedOut = () => {
  views = authViews;
  refreshBusiness();
  document.querySelectorAll("dialog").forEach((d) => d.close());
  history.replaceState(null, "", "#expired");
  setTimeout(render);
};

/** Money, settings and exports need a fresh authenticator code. This signs the owner in again, then the action carries on. */
hooks.stepUp = () =>
  new Promise((resolve) => {
    let ok = false;
    const again = async (v) => {
      const r = await post("/auth/owner/login", v);
      session.csrf = r.csrfToken;
      session.identifier = v.identifier;
      if (v.recoveryCode) session.recovered = true;
      ok = true;
      d.close();
    };
    const who = () => [
      {
        name: "identifier",
        label: "Email",
        type: "email",
        autocomplete: "username",
        value: session.identifier,
      },
      {
        name: "password",
        label: "Password",
        type: "password",
        autocomplete: "current-password",
      },
    ];
    const d = dialog(
      "Confirm it is you",
      h(
        "div",
        {},
        h(
          "p",
          {},
          "This action needs your password and a new code from your authenticator app.",
        ),
        form({
          id: "stepup",
          fields: [
            ...who(),
            {
              name: "totp",
              label: "Authenticator code",
              inputmode: "numeric",
              maxlength: 6,
              autocomplete: "one-time-code",
              hint: "Use a code you have not used yet. If you just signed in, wait for the next one.",
            },
          ],
          submit: "Confirm",
          secondary: h(
            "button",
            { type: "button", class: "plain", onclick: () => d.close() },
            "Cancel",
          ),
          onsubmit: again,
        }),
        more(
          "I cannot use my authenticator",
          h(
            "p",
            {},
            "Use a recovery code instead. Each code works once. Then set up a new authenticator under Security.",
          ),
          form({
            id: "stepup-recovery",
            fields: [
              ...who(),
              {
                name: "recoveryCode",
                label: "Recovery code",
                autocomplete: "off",
              },
            ],
            submit: "Confirm with a recovery code",
            onsubmit: again,
          }),
        ),
      ),
      { onclose: () => resolve(ok) },
    );
  });

/* ------------------------------------------------------------ start */

export async function start() {
  refreshBusiness();
  addEventListener("hashchange", render);
  addEventListener("online", () => {
    refreshBusiness();
    render();
  });
  addEventListener("offline", drawConnection);
  // a file dropped by accident must not navigate away from a half-filled form
  for (const t of ["dragover", "drop"])
    addEventListener(t, (e) => e.preventDefault());
  try {
    await whoAmI();
    await loadRole();
  } catch (e) {
    $("main").replaceChildren(
      ...title(
        e.code === "NETWORK"
          ? "You are offline"
          : "The service is not available",
      ),
      h(
        "p",
        {},
        e.code === "NETWORK"
          ? "The app is installed on this device, but your loan details are only shown when you are connected. Anything you had not finished is still saved here."
          : errorText(e),
      ),
      h(
        "div",
        { class: "actions" },
        h(
          "button",
          { type: "button", onclick: () => location.reload() },
          "Try again",
        ),
      ),
    );
    $("nav").hidden = true;
    return;
  }
  await render();
}

/** Offers a new version instead of swapping it in under a half-filled form. */
export async function registerWorker() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register("/sw.js");
    const offer = (w) => {
      if (!w || !navigator.serviceWorker.controller) return;
      $("update").hidden = false;
      $("update").replaceChildren(
        "A new version of this app is ready. ",
        h(
          "button",
          {
            type: "button",
            class: "small",
            onclick: () => w.postMessage("activate"),
          },
          "Update now",
        ),
      );
    };
    offer(reg.waiting);
    reg.addEventListener("updatefound", () => {
      const w = reg.installing;
      w?.addEventListener(
        "statechange",
        () => w.state === "installed" && offer(w),
      );
    });
    let had = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (had) location.reload();
      had = true;
    });
  } catch {
    /* the app works without it, just not offline */
  }
}

export { get };
