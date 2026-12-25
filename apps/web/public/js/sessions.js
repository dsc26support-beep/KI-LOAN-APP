import { get, post } from "./api.js";
import { reload } from "./app.js";
import { t } from "./lang.js";
import { actionButton, h, section, stamp, table, toast } from "./ui.js";

/** Where this account is signed in, for both roles. */
export async function sessionsPanel() {
  const { sessions } = await get("/auth/sessions");
  return section(
    t("Where you are signed in"),
    table(
      t("Signed-in devices"),
      [
        [
          t("Device"),
          (s) =>
            s.current
              ? t("This device")
              : (s.deviceLabel ?? t("Another device")),
        ],
        [t("Signed in"), (s) => stamp(s.createdAt)],
        [t("Last used"), (s) => stamp(s.lastSeenAt)],
        [
          "",
          (s) =>
            s.current
              ? "–"
              : actionButton(
                  t("Sign out"),
                  async () => {
                    await post("/auth/sessions/revoke", { sessionId: s.id });
                    toast("That device was signed out");
                    reload();
                  },
                  "plain small",
                ),
        ],
      ],
      sessions,
    ),
    sessions.length > 1 &&
      h(
        "div",
        { class: "actions" },
        actionButton(
          t("Sign out everywhere else"),
          async () => {
            await post("/auth/sessions/revoke-others");
            toast("Other devices were signed out");
            reload();
          },
          "plain",
        ),
      ),
  );
}
