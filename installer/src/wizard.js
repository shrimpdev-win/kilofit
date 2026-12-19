"use strict";

(() => {
  const $ = id => document.getElementById(id);
  const send = (action, fields = {}) => window.ipc.postMessage(JSON.stringify({ action, ...fields }));
  const languages = ["en", "ko", "ja", "zh"];
  const phases = ["verify", "install", "options"];
  const errors = {
    integrity: "errIntegrity",
    missing: "errIntegrity",
    extract: "errExtract",
    install: "errInstall",
    conflict: "errConflict",
    newer: "errNewer",
    options: "errOptions",
    launch: "errLaunch",
    busy: "errBusy",
  };
  // Stage loops are written for a calm 3.6 s cycle and sped up to 1.3 s while installing.
  const BUSY_RATE = 3.6 / 1.3;
  const AUTO_LAUNCH_MS = 2200;

  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const body = document.body;
  const backdrop = $("backdrop");

  let strings = null;
  let locale = "en";
  let screen = "start";
  let phase = "verify";
  let failure = "install";
  let canRetryOptions = false;
  let upgrading = false;
  let upgraded = false;
  let launching = false;
  let launchTimer = 0;
  let appVersion = "";
  let installedVersion = "";
  let paused = reduced.matches;

  const text = key => strings?.[key]?.[languages.indexOf(locale)] ?? "";
  const checked = id => $(id).getAttribute("aria-checked") === "true";
  const setChecked = (id, on) => $(id).setAttribute("aria-checked", String(Boolean(on)));
  const normalizeLocale = code => {
    const base = String(code || "").slice(0, 2).toLowerCase();
    return languages.includes(base) ? base : "en";
  };
  const formatVersion = value => {
    const clean = String(value || "").trim().replace(/^v/i, "");
    return clean && `v${clean}`;
  };
  const label = (id, key) => {
    $(id).title = text(key);
    $(id).setAttribute("aria-label", text(key));
  };

  /* Pointer parallax on the backdrop; one frame loop that stops once it settles. */
  let frame = 0;
  const at = { x: 0, y: 0 };
  const goal = { x: 0, y: 0 };
  function placeBackdrop() {
    backdrop.style.setProperty("--px", `${at.x.toFixed(2)}px`);
    backdrop.style.setProperty("--py", `${at.y.toFixed(2)}px`);
  }
  function glide() {
    let moving = false;
    for (const axis of ["x", "y"]) {
      at[axis] += (goal[axis] - at[axis]) * 0.12;
      if (Math.abs(goal[axis] - at[axis]) < 0.05) at[axis] = goal[axis];
      else moving = true;
    }
    placeBackdrop();
    frame = moving ? requestAnimationFrame(glide) : 0;
  }
  function aim(x, y) {
    if (paused) return;
    goal.x = x * -11;
    goal.y = y * -7;
    frame ||= requestAnimationFrame(glide);
  }

  function updateMotion() {
    body.classList.toggle("paused", paused);
    if (paused) {
      cancelAnimationFrame(frame);
      frame = at.x = at.y = goal.x = goal.y = 0;
      placeBackdrop();
    }
    label("motion", paused ? "playMotion" : "pauseMotion");
  }

  /* Changing the rate keeps every loop where it is; a new CSS duration would make it jump. */
  function updatePace() {
    const rate = body.dataset.mood === "busy" ? BUSY_RATE : 1;
    for (const animation of $("stage").getAnimations({ subtree: true })) {
      if (animation.effect?.getTiming().iterations === Infinity) animation.updatePlaybackRate(rate);
    }
  }

  function updateProgress() {
    const index = phases.indexOf(phase);
    const step = text("step").replace("{n}", String(index + 1));
    $("step").textContent = step;
    $("stageTitle").textContent = text(phase);
    $("bar").setAttribute("aria-valuenow", String(index + 1));
    $("bar").setAttribute("aria-valuetext", `${step} · ${text(phase)}`);
    const labels = document.querySelector(".steps").children;
    Array.from($("bar").children).forEach((part, i) => {
      part.classList.toggle("reached", i < index);
      part.classList.toggle("current", i === index);
      labels[i].classList.toggle("current", i === index);
    });
  }

  function updateFinish() {
    $("finishTitle").textContent = text(upgraded ? "upgraded" : "done");
    $("finishBody").textContent = text(
      launchTimer || launching ? "openingSoon" : upgraded ? "completeUpgraded" : "complete",
    );
  }

  function translate() {
    document.documentElement.lang = locale;
    document.title = text("title");
    for (const node of document.querySelectorAll("[data-i18n]")) {
      node.textContent = text(node.dataset.i18n);
    }
    for (const node of $("languages").children) {
      node.setAttribute("aria-pressed", String(node.lang === locale));
    }
    $("languages").setAttribute("aria-label", text("language"));
    label("close", screen === "legal" ? "back" : "close");
    label("motion", paused ? "playMotion" : "pauseMotion");
    $("path").setAttribute("aria-label", text("location"));
    $("path").title = `${text("location")} · ${$("path").value}`;
    $("installLabel").textContent = text(upgrading ? "upgradeButton" : "installButton");
    $("reason").textContent = text(errors[failure])
      .replace("{from}", formatVersion(installedVersion))
      .replace("{to}", formatVersion(appVersion));
    $("retry").hidden = failure === "newer";
    $("retry").textContent = text(
      failure === "launch" ? "launch" : canRetryOptions ? "retryOptions" : "retry",
    );
    $("hudStatus").textContent = text(
      { busy: "hudBusy", done: "hudDone", error: "hudError" }[body.dataset.mood] ?? "hudReady",
    );
    updateFinish();
    updateProgress();
  }

  function show(next, focus = true) {
    screen = next;
    body.dataset.screen = next;
    body.dataset.mood = { progress: "busy", done: "done", error: "error" }[next] ?? "ready";
    for (const panel of document.querySelectorAll("main > section")) {
      panel.hidden = panel.id !== next;
    }
    $("close").disabled = next === "progress";
    $("retry").disabled = $("launch").disabled = launching;
    translate();
    updatePace();
    if (!focus) return;
    const target = {
      start: "install",
      progress: "stageTitle",
      done: "launch",
      error: failure === "newer" ? "cancel" : "retry",
      legal: "terms",
    }[next];
    $(target).focus({ preventScroll: true });
  }

  function stopLaunchTimer() {
    clearTimeout(launchTimer);
    launchTimer = 0;
  }

  function close() {
    if (screen === "progress") return;
    if (screen === "legal") {
      show("start");
      $("noticesButton").focus();
      return;
    }
    stopLaunchTimer();
    send("close");
  }

  function install() {
    if (screen !== "start" && screen !== "error") return;
    phase = "verify";
    show("progress");
    send("install", { desktop_shortcut: checked("desktop"), auto_launch: checked("autoLaunch") });
  }

  function launch() {
    if (launching || (screen !== "done" && screen !== "error")) return;
    stopLaunchTimer();
    launching = true;
    $("launch").disabled = $("retry").disabled = true;
    updateFinish();
    send("launch");
  }

  function retry() {
    if (screen !== "error" || failure === "newer") return;
    if (failure === "launch") {
      launch();
    } else if (canRetryOptions) {
      phase = "options";
      show("progress");
      send("retry_options");
    } else {
      install();
    }
  }

  function init(msg) {
    strings = msg.translations;
    $("terms").textContent = msg.notices;
    appVersion = msg.version;
    installedVersion = msg.installedVersion || "";
    upgrading = Boolean(msg.upgrading);
    locale = normalizeLocale(msg.language);
    $("version").textContent = [installedVersion, appVersion].filter(Boolean).map(formatVersion).join(" → ");
    $("upgradeBanner").hidden = !upgrading;
    $("path").value = msg.path;
    setChecked("desktop", msg.desktopShortcut);
    setChecked("autoLaunch", msg.autoLaunch);
    launching = canRetryOptions = false;
    document.querySelector("main").hidden = false;
    if (msg.newerInstalled) failure = "newer";
    show(msg.newerInstalled ? "error" : "start", false);
  }

  window.setupUpdate = msg => {
    if (msg.event === "init") return init(msg);
    if (!strings) return;
    if (msg.event === "progress" && phases.includes(msg.stage)) {
      phase = msg.stage;
      if (screen === "progress") updateProgress();
      else show("progress");
    } else if (msg.event === "done") {
      upgraded = Boolean(msg.upgraded);
      launching = canRetryOptions = false;
      stopLaunchTimer();
      if (msg.autoLaunch) launchTimer = setTimeout(launch, AUTO_LAUNCH_MS);
      show("done");
    } else if (msg.event === "error") {
      failure = msg.code in errors ? msg.code : "install";
      canRetryOptions = Boolean(msg.canRetryOptions);
      launching = false;
      stopLaunchTimer();
      show("error");
    }
  };

  for (const button of $("languages").children) {
    button.addEventListener("click", () => {
      locale = button.lang;
      translate();
    });
  }
  for (const toggle of document.querySelectorAll('[role="switch"]')) {
    toggle.addEventListener("click", () => setChecked(toggle.id, !checked(toggle.id)));
  }
  $("stage").addEventListener("mousedown", event => {
    if (event.button === 0 && !event.target.closest("button")) send("drag");
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.repeat) close();
  });
  for (const id of ["close", "exit", "back", "cancel"]) $(id).addEventListener("click", close);
  $("noticesButton").addEventListener("click", () => show("legal"));
  $("install").addEventListener("click", install);
  $("launch").addEventListener("click", launch);
  $("retry").addEventListener("click", retry);
  $("motion").addEventListener("click", () => {
    paused = !paused;
    updateMotion();
  });
  reduced.addEventListener("change", () => {
    paused = reduced.matches;
    updateMotion();
  });
  window.addEventListener("pointermove", event => {
    aim((2 * event.clientX) / innerWidth - 1, (2 * event.clientY) / innerHeight - 1);
  });
  document.documentElement.addEventListener("pointerleave", () => aim(0, 0));

  updateMotion();
  send("ready");
})();
