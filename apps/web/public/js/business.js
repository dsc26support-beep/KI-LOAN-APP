import { ApiError, get, post } from "./api.js";
import { palette } from "./brand.js";
import { t } from "./lang.js";
import {
  confirmBox,
  date,
  facts,
  form,
  h,
  link,
  note,
  section,
  title,
  toast,
} from "./ui.js";

/* The lender's own name, logo, colour and details: loading them, showing them, and the page where the lender changes them. */

const STANDARD = {
  version: 0,
  name: "Kiribati Loans",
  colour: "#0b4b57",
  logoUrl: null,
};
const SIZE = 256;
const MAX_BYTES = 150 * 1024;

let loading = null;
let shown = STANDARD;
/** Kept for as long as the page is open. If it cannot be loaded the app still works, with the standard look. */
export const business = () =>
  (loading ??= get("/business-profile").catch(() => {
    loading = null;
    return STANDARD;
  }));
export const businessName = () => shown.name;

function paint(el, colour) {
  if (colour === STANDARD.colour) {
    el.style.removeProperty("--sea");
    el.style.removeProperty("--act");
    return;
  }
  const p = palette(colour);
  el.style.setProperty("--sea", `light-dark(${p.bar}, ${p.barDark})`);
  el.style.setProperty("--act", `light-dark(${p.act}, ${p.actDark})`);
}

const logoImage = (src) =>
  h("img", { src, alt: "", width: 30, height: 30, class: "logo" });

/** Loads the details again and dresses the page in them. */
export async function refreshBusiness() {
  loading = null;
  const b = await business();
  const heading = document.title.split(" · ")[0];
  document.title =
    document.title.includes(" · ") && heading
      ? `${heading} · ${b.name}`
      : b.name;
  shown = b;
  paint(document.documentElement, b.colour);
  document
    .querySelector("meta[name=theme-color]")
    ?.setAttribute("content", palette(b.colour).bar);
  document.getElementById("brand-name").textContent = b.name;
  const mark = document.getElementById("brand-mark");
  document.querySelector("#brand .logo")?.remove();
  mark.toggleAttribute("hidden", !!b.logoUrl);
  if (b.logoUrl) {
    const img = logoImage(b.logoUrl);
    img.addEventListener("error", () => {
      img.remove();
      mark.removeAttribute("hidden");
    });
    mark.before(img);
  }
  for (const rel of ["icon", "apple-touch-icon"]) {
    const l = document.querySelector(`link[rel=${rel}]`);
    if (!l) continue;
    l.dataset.standard ??= l.getAttribute("href");
    l.setAttribute("href", b.logoUrl ?? l.dataset.standard);
    if (rel === "icon")
      l.setAttribute("type", b.logoUrl ? "image/png" : "image/svg+xml");
  }
}

/* ------------------------------------------------------------ what borrowers see */

const lines = (text) => h("span", { class: "lines" }, text);
const call = (phone) =>
  h("a", { href: `tel:${phone.replace(/[^+0-9]/g, "")}` }, phone);

export const contactDetails = (b) =>
  (b.phone || b.address || b.hours) &&
  section(
    t("Contact {name}", { name: b.name }),
    facts([
      b.phone && [t("Phone"), call(b.phone)],
      b.address && [t("Address"), lines(b.address)],
      b.hours && [t("Open"), lines(b.hours)],
    ]),
  );
/** Fills itself in when the details arrive, so no page has to wait for them. */
export function contactSlot() {
  const slot = h("div");
  business().then((b) => slot.append(contactDetails(b) || ""));
  return slot;
}

export const payInstructions = (b) =>
  b.payHow &&
  h(
    "div",
    { class: "note" },
    h("h2", {}, t("How to pay")),
    h("p", { class: "lines" }, b.payHow),
    h(
      "p",
      { class: "hint" },
      t(
        "These instructions have been the same since {date}. If anybody tells you to pay somewhere else, check with the lender first.",
        { date: date(tarawaDay(b.payHowSince)) },
      ),
    ),
  );
const tarawaDay = (iso) =>
  new Date(Date.parse(iso) + 432e5).toISOString().slice(0, 10);

/* ------------------------------------------------------------ the lender's page */

export const settingsNav = (here) =>
  h(
    "nav",
    { class: "tabs", "aria-label": "Settings" },
    [
      ["business", "Your business"],
      ["products", "Loan products"],
      ["wording", "Wording"],
      ["security", "Security"],
    ].map(([k, t]) => {
      const a = link(k, t);
      if (k === here) a.setAttribute("aria-current", "page");
      return a;
    }),
  );

const wrong = (field, message) =>
  new ApiError(422, "VALIDATION", message, { [field]: message });

/** Redraws any picture as a small square PNG on white. This also leaves out where and when a photo was taken. */
async function squareLogo(file) {
  let pic;
  try {
    pic = await createImageBitmap(file);
  } catch {
    throw wrong("logo", "This picture could not be opened. Try a PNG or JPEG.");
  }
  for (const inner of [SIZE, 160, 96]) {
    const c = h("canvas", { width: SIZE, height: SIZE });
    const g = c.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, SIZE, SIZE);
    // a very detailed photo is first made coarser, so it stays quick to load on a slow phone
    const small = h("canvas", { width: inner, height: inner });
    const s = small.getContext("2d");
    s.imageSmoothingQuality = "high";
    const k = inner / Math.max(pic.width, pic.height);
    const [w, t] = [pic.width * k, pic.height * k];
    s.drawImage(pic, (inner - w) / 2, (inner - t) / 2, w, t);
    g.imageSmoothingQuality = "high";
    g.drawImage(small, 0, 0, SIZE, SIZE);
    const blob = await new Promise((r) => c.toBlob(r, "image/png"));
    if (blob && blob.size <= MAX_BYTES) return blob;
  }
  throw wrong("logo", "This picture is too detailed. Choose a simpler one.");
}
async function base64(blob) {
  const b = new Uint8Array(await blob.arrayBuffer());
  let s = "";
  for (let i = 0; i < b.length; i += 8192)
    s += String.fromCharCode(...b.subarray(i, i + 8192));
  return btoa(s);
}

export async function businessView() {
  // always the newest, so an old tab cannot put back old payment instructions
  const b = await get("/business-profile");
  const sample = h("div", { class: "sample", "aria-hidden": "true" });
  let picture = b.logoUrl;
  let chosen = null;
  let seq = 0;
  let last = b;
  const drawSample = (v) => {
    last = v;
    paint(sample, v.colour ?? b.colour);
    sample.replaceChildren(
      h(
        "p",
        { class: "sample-bar" },
        picture && !v.removeLogo && logoImage(picture),
        v.name || "Your business name",
      ),
      h("p", {}, h("span", { class: "sample-button" }, "A button")),
    );
  };
  const el = form({
    id: "business",
    fields: [
      {
        name: "name",
        label: "Business name",
        value: b.version ? b.name : "",
        minlength: 2,
        maxlength: 40,
        autocomplete: "organization",
        hint: "At the top of every page, and in new loan agreements",
      },
      {
        name: "logo",
        label: b.logoUrl ? "New logo" : "Logo",
        type: "file",
        accept: "image/png,image/jpeg,image/webp",
        optional: true,
        hint: "A square picture works best",
      },
      b.logoUrl && {
        name: "removeLogo",
        label: "Remove the logo in use now",
        type: "check",
        optional: true,
      },
      {
        name: "colour",
        label: "Main colour",
        type: "color",
        value: b.colour,
        hint: "Made darker or lighter where needed, so words stay easy to read",
      },
      {
        name: "phone",
        label: "Phone",
        type: "tel",
        value: b.phone ?? "",
        maxlength: 24,
        optional: true,
      },
      {
        name: "address",
        label: "Address",
        type: "textarea",
        value: b.address ?? "",
        maxlength: 200,
        optional: true,
      },
      {
        name: "hours",
        label: "Opening hours",
        type: "textarea",
        value: b.hours ?? "",
        maxlength: 200,
        optional: true,
        hint: "For example: Monday to Friday, 9 am to 4 pm",
      },
      {
        name: "payHow",
        label: "How borrowers should pay you",
        type: "textarea",
        value: b.payHow ?? "",
        maxlength: 500,
        optional: true,
        hint: "Bank or wallet, account name and number, and what to write as the reference. Only signed-in borrowers see this.",
      },
    ].filter(Boolean),
    oninput: drawSample,
    submit: "Save",
    onsubmit: async (v, key) => {
      const payHow = v.payHow ?? null;
      if (payHow !== (b.payHow ?? null)) {
        const sure = await confirmBox(
          "Change how borrowers pay you?",
          payHow
            ? [
                "Borrowers will follow this exactly. Check every number.",
                h("p", { class: "note lines" }, payHow),
              ]
            : ["Borrowers will no longer see any payment instructions."],
          "Yes, change it",
        );
        if (!sure) return;
      }
      const logoPng = v.logo
        ? await base64(await squareLogo(v.logo))
        : v.removeLogo
          ? null
          : undefined;
      await post(
        "/business-profile",
        {
          name: v.name,
          colour: v.colour,
          phone: v.phone ?? null,
          address: v.address ?? null,
          hours: v.hours ?? null,
          payHow,
          logoPng,
          expectedVersion: b.version,
        },
        key,
      );
      await refreshBusiness();
      toast("Saved. Borrowers see it the next time they open the app.");
      const { reload } = await import("./app.js");
      reload();
    },
  });
  el.querySelector("#business-colour")
    .closest(".field")
    .after(
      h(
        "div",
        { class: "field" },
        h("p", { class: "label" }, "How it will look"),
        sample,
      ),
    );
  el.querySelector("#business-logo").addEventListener("change", async (e) => {
    const mine = ++seq;
    const file = e.target.files[0];
    let blob = null;
    try {
      blob = file && (await squareLogo(file));
    } catch {
      /* said when saving */
    }
    if (mine !== seq) return;
    if (chosen) URL.revokeObjectURL(chosen);
    chosen = blob ? URL.createObjectURL(blob) : null;
    picture = chosen ?? b.logoUrl;
    drawSample(last);
  });
  drawSample(b);
  return [
    title("Your business"),
    settingsNav("business"),
    !b.version &&
      note(
        "wait",
        h(
          "p",
          {},
          "Borrowers see the standard name and colours until you save your own.",
        ),
      ),
    h(
      "p",
      {},
      "Your name, logo and contact details are on the sign-in page, where anybody can see them.",
    ),
    el,
    h(
      "p",
      { class: "hint" },
      "Agreements already made keep the name they were made with. If you added this app to a home screen, its name and picture there may only change after you add it again.",
    ),
  ];
}
