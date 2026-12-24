/*
 * Turns the one colour a lender picks into the four the app needs. No page code here, so it can be tested on its own.
 * The colour is made darker or lighter, never refused, until text on it and in it is easy to read (WCAG contrast 4.5 or better).
 */

const rgb = (hex) =>
  [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const hexOf = (c) =>
  `#${c.map((x) => Math.round(x).toString(16).padStart(2, "0")).join("")}`;
const light = (hex) => {
  const [r, g, b] = rgb(hex).map((x) => {
    const s = x / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
export function contrast(a, b) {
  const [x, y] = [light(a), light(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}
/** Moves a colour towards black or white in small steps until it stands out enough from every one of `on`. */
function until(hex, towards, on, enough) {
  const [from, to] = [rgb(hex), rgb(towards)];
  for (let i = 0; i < 100; i++) {
    const c = hexOf(from.map((x, k) => x + ((to[k] - x) * i) / 100));
    if (on.every((o) => contrast(c, o) >= enough)) return c;
  }
  return towards;
}

/** The backgrounds used in app.css, on which links and buttons can stand. */
export const LIGHT = ["#ffffff", "#eff4f2", "#fdecea", "#fff3d1", "#e4f4ea"];
export const DARK = ["#0a1a1e", "#12282d", "#3a1613", "#33270a", "#0f2f1d"];

/** @returns {{bar:string, barDark:string, act:string, actDark:string}} top bar and buttons, for light and dark screens */
export const palette = (hex) => ({
  bar: until(hex, "#000000", ["#ffffff"], 5),
  barDark: until(hex, "#000000", ["#ffffff"], 9),
  act: until(hex, "#000000", LIGHT, 4.6),
  actDark: until(hex, "#ffffff", [...DARK, "#06222a"], 4.6),
});
