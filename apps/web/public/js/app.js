import { ApiError, get, hooks, post, session, whoAmI } from "./api.js";
import { authViews } from "./auth.js";
import { business, businessName, refreshBusiness } from "./business.js";
import { purgeDrafts } from "./drafts.js";
import {
  choiceCookie,
  chosenLanguage,
  pageLanguage,
  readChoice,
  setLanguage,
  setPage,
  t,
  tMenu,
} from "./lang.js";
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

/** Does this copy offer Kiribati? null until the answer is here; then go by what the person picked before. */
let offered = null;
let current = "signin";
let ready = false;
/** What was picked on this device; null until it has been looked up. */
let picked = null;
/** The lender's own screens are always in English. */
function pickLanguage() {
  try {
    picked ??= readChoice(document.cookie);
  } catch {
    picked = "en"; // cookies are blocked: a choice lasts until the page is closed
  }
  setLanguage(session.role === "OWNER" || offered === false ? "en" : picked);
}
async function checkLanguages() {
  const { kiribati } = await business();
  if (kiribati === undefined || kiribati === offered) return;
  offered = kiribati;
  const was = chosenLanguage();
  pickLanguage();
  if (was === chosenLanguage()) drawChrome(current);
  else if (ready) render();
}

function drawChrome(screen) {
  current = screen;
  const items = NAV[session.role] ?? [];
  document.documentElement.lang = chosenLanguage();
  $("skip").textContent = tMenu("Skip to content");
  $("nav").setAttribute("aria-label", tMenu("Main"));
  document.body.dataset.role = session.role ?? "none";
  $("nav").replaceChildren(
    ...items.map(([name, label, d]) => {
      const a = link(name, "");
      a.append(icon(d), h("span", {}, tMenu(label)));
      if ((PARENT[current] ?? current) === name)
        a.setAttribute("aria-current", "page");
      return a;
    }),
  );
  $("nav").hidden = !items.length;
  const other = chosenLanguage() === "gil" ? "en" : "gil";
  $("user").replaceChildren(
    ...[
      (offered ?? chosenLanguage() === "gil") &&
        session.role !== "OWNER" &&
        h(
          "button",
          {
            type: "button",
            id: "language",
            class: "plain small",
            lang: other,
            onclick: () => switchLanguage(other),
          },
          other === "gil" ? "Kiribati" : "English",
        ),
    ].filter(Boolean),
    ...(session.role
      ? [
          session.role === "OWNER" &&
            link("business", "Settings", "quiet-link"),
          h(
            "button",
            { type: "button", class: "plain small", onclick: signOut },
            tMenu("Sign out"),
          ),
        ].filter(Boolean)
      : []),
  );
}

/** Says that the translation is a draft, or that the open screen has none. In both languages, so nobody can miss it. */
function drawDraftNote() {
  const on = chosenLanguage() === "gil";
  const here = pageLanguage() === "gil";
  $("draft").hidden = !on;
  $("draft").replaceChildren(
    ...(on
      ? [
          tMenu(
            here
              ? "Draft translation, not checked yet."
              : "This page is in English only for now.",
          ),
          " ",
          h(
            "span",
            { lang: "en" },
            here
              ? "Draft translation, not checked yet. If unclear, use English."
              : "This page is in English only for now.",
          ),
        ]
      : []),
  );
}

/**
 * Shows a second step (such as entering a code) in place of the first on the same screen, so Back never re-sends a text message.
 * `make` gives the nodes; it is kept so the step can be drawn again in another language.
 */
let step = null;
export function showStep(make) {
  step = make;
  $("main").lang = pageLanguage();
  $("main").replaceChildren(...[make()].flat(9).filter(Boolean));
  $("main").querySelector("h1")?.focus();
}

/** Draws the open screen again in the other language, with everything already filled in still there. */
async function switchLanguage(language) {
  const main = $("main");
  // a form that is being sent finishes first
  if (main.querySelector("form button:disabled")) return;
  const before = [...main.querySelectorAll("form")];
  picked = language;
  try {
    document.cookie = choiceCookie(language);
  } catch {
    /* as above */
  }
  if (step) {
    pickLanguage();
    setPage("signin");
    drawChrome("signin");
    drawDraftNote();
    drawConnection();
    showStep(step);
  } else await render();
  for (const old of before) {
    const now = document.getElementById(old.id);
    if (now && now !== old) now.takeOver?.(old);
  }
  $("language")?.focus();
}

export function go(hash) {
  if (location.hash === `#${hash}`) render();
  else location.hash = hash;
}
export const reload = () => render();

async function render() {
  const mine = ++turn;
  step = null;
  const raw = location.hash.slice(1);
  const cut = raw.indexOf("-");
  let name = cut < 0 ? raw : raw.slice(0, cut);
  const id = cut < 0 ? "" : raw.slice(cut + 1);
  if (!Object.hasOwn(views, name)) name = session.role ? "home" : "signin";
  const main = $("main");
  pickLanguage();
  setPage(name);
  drawChrome(name);
  drawDraftNote();
  main.setAttribute("aria-busy", "true");
  // only shown when the answer is slow, so fast screens do not flicker
  const slow = setTimeout(() => {
    if (mine === turn)
      main.replaceChildren(
        h("p", { class: "loading", role: "status" }, t("Loading…")),
      );
  }, 250);
  let nodes;
  try {
    nodes = await views[name](/^[A-Za-z0-9_-]{0,64}$/.test(id) ? id : "");
  } catch (e) {
    if (!(e instanceof ApiError)) console.error(e);
    nodes = [
      title(
        e.status === 404 ? t("Not found") : t("This page could not be loaded"),
      ),
      note(
        "bad",
        h(
          "p",
          {},
          e.status === 404
            ? t("This does not exist, or it is not yours to see.")
            : errorText(e),
        ),
      ),
      h(
        "div",
        { class: "actions" },
        h("button", { type: "button", onclick: render }, t("Try again")),
      ),
    ];
  }
  clearTimeout(slow);
  if (mine !== turn) return;
  main.removeAttribute("aria-busy");
  main.lang = pageLanguage();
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
    ? tMenu(
        "You are offline. What you see may be out of date{since}. Payments and approvals need a connection.",
        {
          since: session.lastSync
            ? tMenu(" (last updated {when})", {
                when: stamp(session.lastSync.toISOString()),
              })
            : "",
        },
      )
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
        t("You are still signed in"),
        h(
          "form",
          { method: "dialog" },
          h(
            "p",
            { role: "alert" },
            t(
              "The server could not be reached, so your sign-in could not be ended. Try again when you are connected. If this is a shared device, do not leave it unattended.",
            ),
          ),
          h("div", { class: "actions" }, h("button", {}, t("OK"))),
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
  pickLanguage();
  setPage("signin");
  drawChrome("signin");
  drawDraftNote();
  $("main").lang = pageLanguage();
  refreshBusiness().then(checkLanguages);
  addEventListener("hashchange", render);
  addEventListener("online", () => {
    refreshBusiness().then(checkLanguages);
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
          ? t("You are offline")
          : t("The service is not available"),
      ),
      h(
        "p",
        {},
        e.code === "NETWORK"
          ? t(
              "The app is installed on this device, but your loan details are only shown when you are connected. Anything you had not finished is still saved here.",
            )
          : errorText(e),
      ),
      h(
        "div",
        { class: "actions" },
        h(
          "button",
          { type: "button", onclick: () => location.reload() },
          t("Try again"),
        ),
      ),
    );
    $("nav").hidden = true;
    return;
  }
  ready = true;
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
        tMenu("A new version of this app is ready. "),
        h(
          "button",
          {
            type: "button",
            class: "small",
            onclick: () => w.postMessage("activate"),
          },
          tMenu("Update now"),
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
