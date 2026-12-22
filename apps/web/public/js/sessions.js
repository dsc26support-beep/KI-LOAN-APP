import { get, post } from "./api.js";
import { reload } from "./app.js";
import { actionButton, h, section, stamp, table, toast } from "./ui.js";

/** Where this account is signed in, for both roles. */
export async function sessionsPanel() {
  const { sessions } = await get("/auth/sessions");
  return section(
    "Where you are signed in",
    table(
      "Signed-in devices",
      [
        [
          "Device",
          (s) =>
            s.current ? "This device" : (s.deviceLabel ?? "Another device"),
        ],
        ["Signed in", (s) => stamp(s.createdAt)],
        ["Last used", (s) => stamp(s.lastSeenAt)],
        [
          "",
          (s) =>
            s.current
              ? "–"
              : actionButton(
                  "Sign out",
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
          "Sign out everywhere else",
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
