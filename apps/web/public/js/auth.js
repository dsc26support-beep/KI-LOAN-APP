import { post, session } from "./api.js";
import { go, signedIn } from "./app.js";
import { contactSlot } from "./business.js";
import { form, h, link, more, note, title } from "./ui.js";

const PHONE = {
  name: "phone",
  label: "Mobile number",
  type: "tel",
  autocomplete: "tel",
  hint: "Start with +686, for example +686 7300 0000",
};
const CODE = {
  name: "code",
  label: "Code from the text message",
  inputmode: "numeric",
  maxlength: 6,
  autocomplete: "one-time-code",
  hint: "6 digits. It works for a few minutes and only once.",
};
const main = () => document.getElementById("main");
/** Second step (code entry) replaces the first on the same screen, so Back never re-sends a text message. */
const next = (...nodes) => {
  main().replaceChildren(...nodes.flat(9).filter(Boolean));
  main().querySelector("h1")?.focus();
};

function signin(message) {
  return [
    title("Sign in"),
    message,
    form({
      id: "signin",
      fields: [
        PHONE,
        {
          name: "password",
          label: "Password",
          type: "password",
          autocomplete: "current-password",
        },
      ],
      submit: "Continue",
      onsubmit: async (v) => {
        const { challengeId } = await post("/auth/login", v);
        next(
          title("Enter your code"),
          h(
            "p",
            {},
            "If the number and password are right, we have sent you a text message.",
          ),
          form({
            id: "signin-code",
            fields: [CODE],
            submit: "Sign in",
            secondary: link("signin", "Start again", "button plain"),
            onsubmit: async (c) => {
              await post("/auth/otp/verify", { challengeId, code: c.code });
              await signedIn();
            },
          }),
        );
      },
    }),
    h(
      "ul",
      { class: "links" },
      h("li", {}, link("register", "Create an account")),
      h("li", {}, link("reset", "I forgot my password")),
      h("li", {}, link("owner", "Lender sign-in")),
    ),
    contactSlot(),
  ];
}

export const authViews = {
  signin: () => signin(),
  expired: () =>
    signin(
      note(
        "wait",
        h(
          "p",
          {},
          "You were signed out, either because the page was idle for a while or because your sign-in was ended on another device. Please sign in again.",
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
    title("Create an account"),
    h(
      "p",
      {},
      "An account lets you apply. It does not mean a loan has been agreed. The lender checks your identity before approving anything.",
    ),
    form({
      id: "register",
      fields: [
        {
          name: "fullName",
          label: "Full name",
          autocomplete: "name",
          hint: "As it appears on your ID",
          maxlength: 120,
        },
        {
          name: "dateOfBirth",
          label: "Date of birth",
          type: "date",
          autocomplete: "bday",
          hint: "You must be 18 or older",
        },
        PHONE,
        {
          name: "password",
          label: "Choose a password",
          type: "password",
          autocomplete: "new-password",
          hint: "At least 10 characters",
        },
      ],
      submit: "Send me a code",
      onsubmit: async (v) => {
        const { registrationId } = await post("/auth/register/start", v);
        next(
          title("Confirm your number"),
          h(
            "p",
            {},
            "We have sent a text message if this number can be registered.",
          ),
          form({
            id: "register-code",
            fields: [CODE],
            submit: "Create account",
            secondary: link("signin", "Cancel", "button plain"),
            onsubmit: async (c) => {
              await post("/auth/register/verify", {
                registrationId,
                code: c.code,
              });
              next(
                signin(
                  note(
                    "good",
                    h("p", {}, "Your account is ready. Sign in to continue."),
                  ),
                ),
              );
            },
          }),
        );
      },
    }),
    h("p", {}, link("signin", "I already have an account")),
  ],

  reset: () => [
    title("Reset your password"),
    form({
      id: "reset",
      fields: [PHONE],
      submit: "Send me a code",
      onsubmit: async (v) => {
        const { resetId } = await post("/auth/reset/start", v);
        next(
          title("Choose a new password"),
          h(
            "p",
            {},
            "If this number has an account, we have sent it a code. Every device that is signed in will be signed out.",
          ),
          form({
            id: "reset-code",
            fields: [
              CODE,
              {
                name: "newPassword",
                label: "New password",
                type: "password",
                autocomplete: "new-password",
                hint: "At least 10 characters",
              },
            ],
            submit: "Change password",
            onsubmit: async (c) => {
              await post("/auth/reset/verify", { resetId, ...c });
              next(
                signin(
                  note(
                    "good",
                    h(
                      "p",
                      {},
                      "Your password has been changed. Sign in with the new one.",
                    ),
                  ),
                ),
              );
            },
          }),
        );
      },
    }),
    h("p", {}, link("signin", "Back to sign-in")),
  ],
};
