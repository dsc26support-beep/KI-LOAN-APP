import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JavaScript without types
import { qrMatrix } from "../public/js/qr.js";

/*
 * Every length from 1 to 271 bytes was read back correctly with an independent reader (jsQR 1.4) when this was written.
 * The fingerprint below is of one of those checked codes, so any change to the drawing has to be checked that way again.
 */
const URI =
  "otpauth://totp/KiribatiLoans:owner%40example.test?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=KiribatiLoans&algorithm=SHA1&digits=6&period=30";

describe("QR code for the authenticator", () => {
  it("draws the code that was checked with an independent reader", () => {
    const rows = (qrMatrix(URI) as boolean[][]).map((r) =>
      r.map(Number).join(""),
    );
    expect(rows).toHaveLength(45);
    expect(createHash("sha256").update(rows.join("\n")).digest("hex")).toBe(
      "a14661b837bdbe6ec9e63cd16a68fd19830fae56fb90ea6bb7ce63aeb0ec53a3",
    );
  });

  it("gives nothing instead of a broken picture when the text is too long", () => {
    expect(qrMatrix("x".repeat(271))).toHaveLength(57);
    expect(qrMatrix("x".repeat(272))).toBeNull();
  });
});
