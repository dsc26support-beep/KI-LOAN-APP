import { post, session } from "./api.js";
import { go, showStep, signedIn } from "./app.js";
import { business, contactSlot } from "./business.js";
import { t } from "./lang.js";
import { own } from "./own.js";
import { form, h, link, more, note, title } from "./ui.js";

const phone = () => ({
  name: "phone",
  label: t("Mobile number"),
  type: "tel",
  autocomplete: "tel",
  hint: t("Start with +686, for example +686 7300 0000"),
});
const code = () => ({
  name: "code",
  label: t("Code from the text message"),
  inputmode: "numeric",
  maxlength: 6,
  autocomplete: "one-time-code",
  hint: t("6 digits. It works for a few minutes and only once."),
});
/** The lender's own welcome, if there is one. Fills itself in, so the page does not wait for it. */
function welcome() {
  const p = h("p", { class: "lines", hidden: true });
  business().then((b) => {
    p.textContent = own(b.words, "welcome");
    p.hidden = !p.textContent;
  });
  return p;
}

function signin(message) {
  return [
    title(t("Sign in")),
    message?.(),
    welcome(),
    form({
      id: "signin",
      fields: [
        phone(),
        {
          name: "password",
          label: t("Password"),
          type: "password",
          autocomplete: "current-password",
        },
      ],
      submit: t("Continue"),
      onsubmit: async (v) => {
        const { challengeId } = await post("/auth/login", v);
        showStep(() => [
          title(t("Enter your code")),
          h(
            "p",
            {},
            t(
              "If the number and password are right, we have sent you a text message.",
            ),
          ),
          form({
            id: "signin-code",
            fields: [code()],
            submit: t("Sign in"),
            secondary: link("signin", t("Start again"), "button plain"),
            onsubmit: async (c) => {
              await post("/auth/otp/verify", { challengeId, code: c.code });
              await signedIn();
            },
          }),
        ]);
      },
    }),
    h(
      "ul",
      { class: "links" },
      h("li", {}, link("register", t("Create an account"))),
      h("li", {}, link("reset", t("I forgot my password"))),
      h("li", {}, link("owner", t("Lender sign-in"))),
    ),
    contactSlot(),
  ];
}

export const authViews = {
  signin: () => signin(),
  expired: () =>
    signin(() =>
      note(
        "wait",
        h(
          "p",
          {},
          t(
            "You were signed out, either because the page was idle for a while or because your sign-in was ended on another device. Please sign in again.",
          ),
        ),
      ),
    ),

  owner: () => [
    title("Lender sign-in"),
    form({
      id: "owner",
      fields: [
        {
          name: "identifier",
          label: "Email",
          type: "email",
          autocomplete: "username",
        },
        {
          name: "password",
          label: "Password",
          type: "password",
          autocomplete: "current-password",
        },
        {
          name: "totp",
          label: "Authenticator code",
          inputmode: "numeric",
          maxlength: 6,
          autocomplete: "one-time-code",
          hint: "6 digits from your authenticator app",
        },
      ],
      submit: "Sign in",
      onsubmit: async (v) => {
        await post("/auth/owner/login", v);
        session.identifier = v.identifier;
        await signedIn();
      },
    }),
    more(
      "I cannot use my authenticator",
      h(
        "p",
        {},
        "Use one of the recovery codes you saved when the account was set up. Each code works once.",
      ),
      form({
        id: "owner-recovery",
        fields: [
          {
            name: "identifier",
            label: "Email",
            type: "email",
            autocomplete: "username",
          },
          {
            name: "password",
            label: "Password",
            type: "password",
            autocomplete: "current-password",
          },
          { name: "recoveryCode", label: "Recovery code", autocomplete: "off" },
        ],
        submit: "Sign in with a recovery code",
        onsubmit: async (v) => {
          await post("/auth/owner/login", v);
          session.identifier = v.identifier;
          session.recovered = true;
          await signedIn();
          go("security");
        },
      }),
    ),
    h("p", {}, link("signin", "Borrower sign-in")),
  ],

  register: () => [
    title(t("Create an account")),
    h(
      "p",
      {},
      t(
        "An account lets you apply. It does not mean a loan has been agreed. The lender checks your identity before approving anything.",
      ),
    ),
    form({
      id: "register",
      fields: [
        {
          name: "fullName",
          label: t("Full name"),
          autocomplete: "name",
          hint: t("As it appears on your ID"),
          maxlength: 120,
        },
        {
          name: "dateOfBirth",
          label: t("Date of birth"),
          type: "date",
          autocomplete: "bday",
          hint: t("You must be 18 or older"),
        },
        phone(),
        {
          name: "password",
          label: t("Choose a password"),
          type: "password",
          autocomplete: "new-password",
          hint: t("At least 10 characters"),
        },
      ],
      submit: t("Send me a code"),
      onsubmit: async (v) => {
        const { registrationId } = await post("/auth/register/start", v);
        showStep(() => [
          title(t("Confirm your number")),
          h(
            "p",
            {},
            t("We have sent a text message if this number can be registered."),
          ),
          form({
            id: "register-code",
            fields: [code()],
            submit: t("Create account"),
            secondary: link("signin", t("Cancel"), "button plain"),
            onsubmit: async (c) => {
              await post("/auth/register/verify", {
                registrationId,
                code: c.code,
              });
              showStep(() => [
                signin(() =>
                  note(
                    "good",
                    h(
                      "p",
                      {},
                      t("Your account is ready. Sign in to continue."),
                    ),
                  ),
                ),
              ]);
            },
          }),
        ]);
      },
    }),
    h("p", {}, link("signin", t("I already have an account"))),
  ],

  reset: () => [
    title(t("Reset your password")),
    form({
      id: "reset",
      fields: [phone()],
      submit: t("Send me a code"),
      onsubmit: async (v) => {
        const { resetId } = await post("/auth/reset/start", v);
        showStep(() => [
          title(t("Choose a new password")),
          h(
            "p",
            {},
            t(
              "If this number has an account, we have sent it a code. Every device that is signed in will be signed out.",
            ),
          ),
          form({
            id: "reset-code",
            fields: [
              code(),
              {
                name: "newPassword",
                label: t("New password"),
                type: "password",
                autocomplete: "new-password",
                hint: t("At least 10 characters"),
              },
            ],
            submit: t("Change password"),
            onsubmit: async (c) => {
              await post("/auth/reset/verify", { resetId, ...c });
              showStep(() => [
                signin(() =>
                  note(
                    "good",
                    h(
                      "p",
                      {},
                      t(
                        "Your password has been changed. Sign in with the new one.",
                      ),
                    ),
                  ),
                ),
              ]);
            },
          }),
        ]);
      },
    }),
    h("p", {}, link("signin", t("Back to sign-in"))),
  ],
};
