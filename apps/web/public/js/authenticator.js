import { get, post, session } from "./api.js";
import { reload } from "./app.js";
import { qrPicture } from "./qr.js";
import { dialog, facts, form, h, note, section, stamp, toast } from "./ui.js";

/*
 * The lender's authenticator: what is set up, and moving to a new one. All steps happen in one dialog, because the page behind it is
 * drawn again whenever the connection comes back, and that must not wipe recovery codes that are shown only once.
 */

const FEW = 3;
const group = (s) => s.match(/.{1,4}/g).join(" ");

export async function authenticatorPanel() {
  const { setUpAt, recoveryCodesLeft: left } = await get(
    "/auth/owner/authenticator",
  );
  return section(
    "Your authenticator",
    session.recovered
      ? note(
          "wait",
          h(
            "p",
            {},
            "You signed in with a recovery code. If you no longer have your authenticator, set up a new one now, before your codes run out.",
          ),
        )
      : left <= FEW &&
          note(
            "wait",
            h(
              "p",
              {},
              left === 0
                ? "You have no recovery codes left. If you lose your authenticator now, you cannot sign in. Set it up again to get new codes."
                : `You have only ${left} recovery ${left === 1 ? "code" : "codes"} left. Set up your authenticator again to get 10 new ones.`,
            ),
          ),
    facts([
      ["Set up", stamp(setUpAt)],
      ["Unused recovery codes", String(left)],
    ]),
    h(
      "p",
      {},
      "Do this when you change or lose your phone, or need new recovery codes. Your current authenticator keeps working until the new one is ready.",
    ),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", class: "plain", onclick: replaceAuthenticator },
        "Set up a new authenticator",
      ),
    ),
  );
}

function replaceAuthenticator() {
  const body = h("div", {});
  let codesShown = false;
  let saved = false;
  let d;
  const openIt = () => {
    d = dialog("Set up a new authenticator", body, {
      onclose: () => {
        // Escape or the phone's back button must not throw away codes that cannot be shown again. Browsers let a page
        // refuse that only once, so it is opened again instead.
        if (codesShown && !saved && session.role) openIt();
        else if (codesShown) reload();
      },
    });
  };
  openIt();
  const show = (...nodes) => {
    body.replaceChildren(...nodes.flat(9).filter(Boolean));
    d.scrollTo(0, 0);
    (body.querySelector("input") ?? body.querySelector("[tabindex]"))?.focus();
  };
  const cancel = () =>
    h(
      "button",
      { type: "button", class: "plain", onclick: () => d.close() },
      "Cancel",
    );

  show(
    h(
      "p",
      {},
      "Have the phone with your new authenticator app ready. First, confirm your password.",
    ),
    form({
      id: "authenticator",
      fields: [
        {
          name: "password",
          label: "Password",
          type: "password",
          autocomplete: "current-password",
        },
      ],
      submit: "Continue",
      secondary: cancel(),
      onsubmit: async (v) =>
        addStep(await post("/auth/owner/authenticator/start", v)),
    }),
  );

  function addStep({ secret, otpauthUri }) {
    const picture = qrPicture(
      otpauthUri,
      "Square code to scan with your authenticator app",
    );
    show(
      h("h3", {}, "1. Add it to your authenticator app"),
      picture && [
        h("p", {}, "In the app, choose to add an account and scan this:"),
        picture,
      ],
      h(
        "p",
        {},
        h(
          "a",
          { href: otpauthUri, class: "button plain" },
          "Open an authenticator app on this device",
        ),
      ),
      h("p", {}, "Or type this key into the app:"),
      h("p", { class: "key" }, group(secret)),
      h("h3", {}, "2. Enter the code it shows"),
      form({
        id: "authenticator-code",
        fields: [
          {
            name: "totp",
            label: "Code from the new authenticator",
            inputmode: "numeric",
            maxlength: 6,
            autocomplete: "one-time-code",
            hint: "6 digits. You have 10 minutes to finish.",
          },
        ],
        submit: "Switch to this authenticator",
        secondary: cancel(),
        onsubmit: async (v) =>
          codesStep(await post("/auth/owner/authenticator/confirm", v)),
      }),
    );
    d.scrollTo(0, 0);
  }

  function codesStep({ recoveryCodes }) {
    codesShown = true;
    session.recovered = false;
    show(
      note(
        "good",
        h(
          "p",
          { tabindex: "-1" },
          "Your new authenticator is working. The old one and your old recovery codes no longer work, and other devices were signed out.",
        ),
      ),
      h("h3", {}, "Save your new recovery codes"),
      h(
        "p",
        {},
        "Each code signs you in once if you lose your authenticator. Write them down or print them, and keep them somewhere safe, away from your phone. They are not shown again.",
      ),
      h(
        "ul",
        { class: "codes" },
        recoveryCodes.map((c) => h("li", {}, c)),
      ),
      form({
        id: "authenticator-codes",
        fields: [
          {
            name: "saved",
            label: "I have saved these codes",
            type: "check",
          },
        ],
        submit: "Done",
        secondary: h(
          "button",
          { type: "button", class: "plain", onclick: () => window.print() },
          "Print",
        ),
        onsubmit: async () => {
          saved = true;
          d.close();
          toast("Your new authenticator is ready");
        },
      }),
    );
    // read the outcome first, not the tick box
    body.querySelector("[tabindex]").focus();
  }
}
