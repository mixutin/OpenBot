// First-run chooser. Talks to the main process through window.openbotShell (see src/preload/index.ts).
"use strict";

(function () {
  const shell = window.openbotShell;
  const $ = (id) => document.getElementById(id);

  const stepChoose = $("step-choose");
  const stepServer = $("step-server");
  const optIndividual = $("opt-individual");
  const optEnterprise = $("opt-enterprise");
  const chooseError = $("choose-error");
  const form = $("server-form");
  const input = $("server-url");
  const status = $("server-status");
  const connect = $("connect");
  const DEFAULT_HINT = "The address starts with https://";

  function show(step) {
    stepChoose.hidden = step !== "choose";
    stepServer.hidden = step !== "server";
    if (step === "server") setTimeout(() => input.focus(), 30);
    else optIndividual.focus();
  }

  function setStatus(text, kind) {
    status.textContent = text;
    status.className = "hint" + (kind ? " " + kind : " muted");
    input.setAttribute("aria-invalid", kind === "bad" ? "true" : "false");
  }

  function setBusy(busy) {
    connect.disabled = busy;
    input.disabled = busy;
    connect.querySelector(".spinner").hidden = !busy;
    connect.querySelector(".label").textContent = busy ? "Checking…" : "Connect";
  }

  async function init() {
    if (!shell) return;
    const state = await shell.pageState();
    $("version").textContent = "OpenBot " + state.version;
    if (state.hasMode) {
      $("cancel").hidden = false;
      $("tag-" + state.mode).hidden = false;
    }
    if (state.serverUrl) input.value = state.serverUrl;
  }

  optIndividual.addEventListener("click", async () => {
    chooseError.hidden = true;
    optIndividual.disabled = true;
    optEnterprise.disabled = true;
    optIndividual.classList.add("busy");
    optIndividual.querySelector(".chevron").hidden = true;
    optIndividual.querySelector(".spinner").hidden = false;
    try {
      await shell.chooseIndividual();
    } catch (err) {
      chooseError.textContent = "Something went wrong. Try again.";
      chooseError.hidden = false;
      optIndividual.disabled = false;
      optEnterprise.disabled = false;
      optIndividual.classList.remove("busy");
      optIndividual.querySelector(".chevron").hidden = false;
      optIndividual.querySelector(".spinner").hidden = true;
    }
  });

  optEnterprise.addEventListener("click", () => show("server"));
  $("back").addEventListener("click", () => show("choose"));
  $("cancel").addEventListener("click", () => shell.closeChooser());

  input.addEventListener("input", () => {
    if (status.classList.contains("bad")) setStatus(DEFAULT_HINT);
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const url = input.value.trim();
    if (!url) {
      setStatus("Enter your server's address.", "bad");
      input.focus();
      return;
    }
    setBusy(true);
    setStatus("Looking for an OpenBot server…");
    try {
      const result = await shell.connectServer(url);
      if (result && result.ok) {
        setStatus("Found " + result.workspaceName + ". Connecting…", "good");
        return; // the main process closes this window
      }
      setStatus((result && result.error) || "Couldn't connect to that server.", "bad");
    } catch (err) {
      setStatus("Couldn't connect to that server.", "bad");
    }
    setBusy(false);
    input.focus();
    input.select();
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !stepServer.hidden && !connect.disabled) show("choose");
  });

  init();
})();
