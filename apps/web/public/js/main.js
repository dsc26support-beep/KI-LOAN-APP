import { registerWorker, start } from "./app.js";

document.getElementById("skip").addEventListener("click", (e) => {
  e.preventDefault(); // "#main" is not a screen address
  document.querySelector("#main h1")?.focus();
});
start();
registerWorker();
