// Loading and error pages. State comes from the main process (window.openbotShell.pageState()).
"use strict";

(async function () {
  const shell = window.openbotShell;
  if (!shell) return;
  const $ = (id) => document.getElementById(id);
  const state = await shell.pageState();

  if (state.kind === "loading") {
    $("message").textContent = state.message;
    return;
  }
  if (state.kind !== "error" || !$("title")) return;

  $("title").textContent = state.title;
  $("message").textContent = state.message;
  document.title = state.title;
  if (state.details) {
    $("details").textContent = state.details;
    $("details-box").hidden = false;
  }
  const actions = new Set(state.actions || []);
  const wire = (id, action, fn) => {
    const el = $(id);
    el.hidden = !actions.has(action);
    el.addEventListener("click", async () => {
      el.disabled = true;
      try {
        await fn();
      } finally {
        el.disabled = false;
      }
    });
  };
  wire("retry", "retry", () => shell.retry());
  wire("logs", "logs", () => shell.openLogs());
  wire("chooser", "chooser", () => shell.showChooser());
  const first = document.querySelector(".buttons button:not([hidden])");
  if (first) first.focus();
})();
