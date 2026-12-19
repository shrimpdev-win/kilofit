"use strict";

// Zero-dependency automated visual, layout, contrast (WCAG AA >= 4.5:1), and IPC QA harness
// for the KiloFit WebView2 setup wizard using Chrome/Edge --remote-debugging-pipe.

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const repoRoot = path.resolve(__dirname, "..", "..");
const installerDir = path.join(repoRoot, "installer");

function parseShotsDir() {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--shots-dir" && args[i + 1]) return path.resolve(args[i + 1]);
    if (args[i].startsWith("--shots-dir=")) return path.resolve(args[i].slice("--shots-dir=".length));
  }
  return null;
}

function findBrowser() {
  const candidates = [
    process.env.KILOFIT_QA_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Microsoft Edge or Google Chrome not found for visual QA.");
}

function loadAssets() {
  return new Map([
    ["/wizard.html", { mime: "text/html; charset=utf-8", body: fs.readFileSync(path.join(installerDir, "src", "wizard.html")) }],
    ["/wizard.css", { mime: "text/css; charset=utf-8", body: fs.readFileSync(path.join(installerDir, "src", "wizard.css")) }],
    ["/wizard.js", { mime: "text/javascript; charset=utf-8", body: fs.readFileSync(path.join(installerDir, "src", "wizard.js")) }],
    ["/app-mark.png", { mime: "image/png", body: fs.readFileSync(path.join(repoRoot, "src-tauri", "icons", "128x128@2x.png")) }],
  ]);
}

class PipeCdpClient {
  constructor(browserPath, profileDir) {
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.rxBuf = Buffer.alloc(0);
    this.proc = spawn(
      browserPath,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-extensions",
        "--force-color-profile=srgb",
        `--user-data-dir=${profileDir}`,
        "--remote-debugging-pipe",
        "about:blank",
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
        windowsHide: true,
      }
    );
    this.tx = this.proc.stdio[3];
    this.rx = this.proc.stdio[4];
    this.rx.on("data", chunk => this.onData(chunk));
    this.proc.on("exit", () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error("Browser exited before CDP reply."));
      }
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
    while (true) {
      const nul = this.rxBuf.indexOf(0);
      if (nul === -1) break;
      const raw = this.rxBuf.subarray(0, nul).toString("utf8");
      this.rxBuf = this.rxBuf.subarray(nul + 1);
      if (!raw.trim()) continue;
      const msg = JSON.parse(raw);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        const list = this.listeners.get(msg.method) || [];
        for (const fn of list) fn(msg.params, msg.sessionId);
      }
    }
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.tx.write(JSON.stringify(payload) + "\0");
    });
  }

  async close() {
    try {
      await this.send("Browser.close");
    } catch {}
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        try { this.proc.kill(); } catch {}
        resolve();
      }, 3000);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

const AUDIT_PAGE_FN = `function auditDom(theme, stateName, lang) {
  const issues = [];
  const rect = el => el.getBoundingClientRect();

  function parseRgba(str) {
    if (!str || str === "transparent") return [0, 0, 0, 0];
    const m = str.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\s/]+([\\d.]+%?))?\\s*\\)/i);
    if (!m) return null;
    let a = 1;
    if (m[4] !== undefined) {
      a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    }
    return [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), a];
  }

  function composite(fg, bg) {
    const a = fg[3];
    return [
      fg[0] * a + bg[0] * (1 - a),
      fg[1] * a + bg[1] * (1 - a),
      fg[2] * a + bg[2] * (1 - a),
      1,
    ];
  }

  function effectiveBg(el) {
    const chain = [];
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const bg = parseRgba(getComputedStyle(cur).backgroundColor);
      if (bg && bg[3] > 0) chain.push(bg);
      cur = cur.parentElement;
    }
    // Base fallback matches hero stage backdrop when inside #stage, else theme surface.
    let color = el.closest("#stage")
      ? (theme === "dark" ? [20, 33, 63, 1] : [207, 220, 242, 1])
      : (theme === "dark" ? [21, 25, 34, 1] : [255, 255, 255, 1]);
    for (let i = chain.length - 1; i >= 0; i--) {
      color = composite(chain[i], color);
    }
    return color;
  }

  function luminance(rgb) {
    const c = rgb.slice(0, 3).map(v => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  }

  function contrastRatio(fg, bg) {
    const eff = composite(fg, bg);
    const l1 = luminance(eff);
    const l2 = luminance(bg);
    const hi = Math.max(l1, l2);
    const lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  }

  const tag = theme + "/" + lang + "/" + stateName;
  const visible = [
    ...document.querySelectorAll(
      "#stage, header, #languages, #languages button, #close, .hud, .chip, #motion, main, main > section, h1, .pill, .subtitle, #upgradeBanner, .option, .opt-label, #location, #path, .primary, .quiet, #step, #stageTitle, #bar, .steps, .steps span, #finishBody, #reason, #terms"
    ),
  ].filter(el => el.checkVisibility && el.checkVisibility());

  for (const el of [document.documentElement, document.body, ...visible]) {
    const r = rect(el);
    if (
      r.width < 1 ||
      r.height < 1 ||
      r.left < -1.5 ||
      r.top < -1.5 ||
      r.right > window.innerWidth + 1.5 ||
      r.bottom > window.innerHeight + 1.5
    ) {
      issues.push({ tag, kind: "clip", target: el.id || el.className || el.nodeName, rect: [r.left, r.top, r.right, r.bottom], vw: window.innerWidth, vh: window.innerHeight });
    }
    if (!["stage", "path"].includes(el.id) && el.scrollWidth > el.clientWidth + 1.5) {
      issues.push({ tag, kind: "overflow-x", target: el.id || el.className || el.nodeName, sw: el.scrollWidth, cw: el.clientWidth });
    }
    if (!["stage", "terms"].includes(el.id) && el.scrollHeight > el.clientHeight + 1.5) {
      issues.push({ tag, kind: "overflow-y", target: el.id || el.className || el.nodeName, sh: el.scrollHeight, ch: el.clientHeight });
    }
  }

  // Overlap and hit-target check on interactive controls
  const interactives = visible.filter(el => el.matches("button, #location"));
  for (let i = 0; i < interactives.length; i++) {
    const a = interactives[i];
    const ra = rect(a);
    const cx = ra.left + ra.width / 2;
    const cy = ra.top + ra.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    if (!a.contains(hit)) {
      issues.push({ tag, kind: "obscured", target: a.id || a.lang, hit: hit ? (hit.id || hit.className || hit.nodeName) : null });
    }
    for (let j = i + 1; j < interactives.length; j++) {
      const b = interactives[j];
      if (a.contains(b) || b.contains(a)) continue;
      const rb = rect(b);
      if (ra.left < rb.right - 0.5 && ra.right > rb.left + 0.5 && ra.top < rb.bottom - 0.5 && ra.bottom > rb.top + 0.5) {
        issues.push({ tag, kind: "overlap", a: a.id || a.lang, b: b.id || b.lang });
      }
    }
  }

  // Verify every visible image decoded cleanly
  for (const img of document.querySelectorAll("img")) {
    if (img.checkVisibility && img.checkVisibility()) {
      if (!img.complete || img.naturalWidth === 0) {
        issues.push({ tag, kind: "broken-image", src: img.getAttribute("src") });
      }
    }
  }

  // WCAG AA >= 4.5:1 contrast check on visible text elements
  const textEls = visible.filter(el =>
    el.matches("h1, .pill, .subtitle, #upgradeBanner, .opt-label, #path, .primary, .quiet, #step, .steps span, #finishBody, #reason, #terms, #languages button, .chip")
  );
  let minContrast = 21;
  for (const el of textEls) {
    if (!el.textContent.trim() && el.id !== "path") continue;
    const cs = getComputedStyle(el);
    if (parseFloat(cs.opacity) < 0.9) continue;
    const fg = parseRgba(cs.color);
    if (!fg) continue;
    const bg = effectiveBg(el);
    const ratio = contrastRatio(fg, bg);
    if (ratio < minContrast) minContrast = ratio;
    if (ratio < 4.5) {
      issues.push({ tag, kind: "contrast", target: el.id || el.className || el.lang, ratio: Number(ratio.toFixed(2)), fg, bg });
    }
  }

  // Pointer targets stay at least 24px (WCAG 2.5.8)
  for (const el of visible.filter(el => el.matches("button"))) {
    const r = rect(el);
    if (r.width < 23.9 || r.height < 23.9) {
      issues.push({ tag, kind: "target-size", target: el.id || el.lang, size: [r.width, r.height] });
    }
  }

  // Only Korean shows Hangul, apart from its own language button
  if (lang !== "ko") {
    const shown = document.body.innerText.replace("한", "") + document.title;
    if (/[\\uac00-\\ud7a3]/.test(shown)) issues.push({ tag, kind: "hangul" });
  }

  if (stateName === "legal") {
    const terms = document.getElementById("terms");
    if (terms.clientHeight < 140 || !terms.textContent.includes("shrimpdev") || !terms.textContent.includes("GNU GENERAL PUBLIC LICENSE")) {
      issues.push({ tag, kind: "notices-incomplete", height: terms.clientHeight });
    }
  }

  return { issues, minContrast: Number(minContrast.toFixed(2)) };
}`;

async function main() {
  const shotsDir = parseShotsDir();
  if (shotsDir) fs.mkdirSync(shotsDir, { recursive: true });
  const browserPath = findBrowser();
  const assets = loadAssets();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "kilofit-wizard-qa-"));
  const cdp = new PipeCdpClient(browserPath, profileDir);

  const allIssues = [];
  const consoleErrors = [];
  let totalChecks = 0;
  let globalMinContrast = 21;

  try {
    const { targetInfos } = await cdp.send("Target.getTargets");
    const pageTarget = targetInfos.find(t => t.type === "page") || (await cdp.send("Target.createTarget", { url: "about:blank" }));
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: pageTarget.targetId, flatten: true });

    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send("Network.enable", {}, sessionId);
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);

    cdp.on("Runtime.consoleAPICalled", params => {
      if (params.type === "error") {
        consoleErrors.push(params.args.map(a => a.value || a.description || "").join(" "));
      }
    });
    cdp.on("Runtime.exceptionThrown", params => {
      consoleErrors.push(params.exceptionDetails.text || "uncaught exception");
    });

    cdp.on("Fetch.requestPaused", async (params, sid) => {
      try {
        const u = new URL(params.request.url);
        if (u.protocol === "https:" && u.hostname === "kilofitsetup.localhost" && assets.has(u.pathname)) {
          const item = assets.get(u.pathname);
          await cdp.send(
            "Fetch.fulfillRequest",
            {
              requestId: params.requestId,
              responseCode: 200,
              responseHeaders: [
                { name: "Content-Type", value: item.mime },
                { name: "X-Content-Type-Options", value: "nosniff" },
                { name: "Cache-Control", value: "no-store" },
              ],
              body: item.body.toString("base64"),
            },
            sid
          );
          return;
        }
        allIssues.push({ kind: "unexpected-request", url: params.request.url });
        await cdp.send("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }, sid);
      } catch {}
    });

    await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      {
        source: `
          window.__sent = [];
          window.ipc = { postMessage: v => window.__sent.push(JSON.parse(v)) };
        `,
      },
      sessionId
    );

    const evalJs = async expr => {
      const res = await cdp.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }, sessionId);
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || "eval error");
      return res.result.value;
    };

    const waitReady = async () => {
      for (let i = 0; i < 60; i++) {
        const ok = await evalJs(`window.__sent.some(m => m.action === "ready")`);
        if (ok) return;
        await new Promise(r => setTimeout(r, 50));
      }
      throw new Error("Timed out waiting for wizard ready IPC message.");
    };

    const capture = async filename => {
      if (!shotsDir) return;
      const { data } = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
      fs.writeFileSync(path.join(shotsDir, filename), Buffer.from(data, "base64"));
    };

    const strings = JSON.parse(fs.readFileSync(path.join(installerDir, "src", "translations.json"), "utf8"));
    // The same text as wizard.rs sends: the notices followed by the full GPL.
    const notices = [path.join(installerDir, "src", "notices.txt"), path.join(repoRoot, "LICENSE")]
      .map(file => fs.readFileSync(file, "utf8")).join("\n");
    const languages = ["en", "ko", "ja", "zh"];
    const version = require(path.join(repoRoot, "package.json")).version;
    const initEvent = (lang, extra = {}) => ({
      event: "init",
      translations: strings,
      notices,
      version,
      installedVersion: null,
      upgrading: false,
      newerInstalled: false,
      path: "C:\\Users\\Demo\\AppData\\Local\\KiloFit",
      desktopShortcut: false,
      autoLaunch: true,
      language: lang,
      dark: true,
      ...extra,
    });
    const update = msg => evalJs(`window.setupUpdate(${JSON.stringify(msg)})`);
    const click = id => evalJs(`document.getElementById(${JSON.stringify(id)}).click()`);
    const lastSent = () => evalJs(`window.__sent.at(-1)`);
    const isOn = id => evalJs(`document.getElementById(${JSON.stringify(id)}).getAttribute("aria-checked") === "true"`);
    const textOf = id => evalJs(`document.getElementById(${JSON.stringify(id)}).textContent`);
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const media = (theme, motion) =>
      cdp.send(
        "Emulation.setEmulatedMedia",
        {
          features: [
            { name: "prefers-color-scheme", value: theme },
            { name: "prefers-reduced-motion", value: motion },
          ],
        },
        sessionId
      );
    const open = async (vw, vh) => {
      await cdp.send(
        "Emulation.setDeviceMetricsOverride",
        { width: vw, height: vh, deviceScaleFactor: 2, mobile: false },
        sessionId
      );
      await cdp.send("Page.navigate", { url: "https://kilofitsetup.localhost/wizard.html" }, sessionId);
      await waitReady();
      await evalJs(`window.__audit = ${AUDIT_PAGE_FN}; 0`);
    };

    // 1. Layout, contrast and messages in every state, theme, size and language (still frames).
    for (const theme of ["dark", "light"]) {
      await media(theme, "reduce");
      for (const [vw, vh] of [
        [420, 520],
        [420, 452],
      ]) {
        await open(vw, vh);
        for (const lang of ["ko", "en", "ja", "zh"]) {
          const checkState = async stateName => {
            await sleep(20);
            const res = await evalJs(`window.__audit(${JSON.stringify(theme)}, ${JSON.stringify(stateName)}, ${JSON.stringify(lang)})`);
            totalChecks++;
            globalMinContrast = Math.min(globalMinContrast, res.minContrast);
            for (const issue of res.issues) allIssues.push({ vw, vh, ...issue });
            await capture(`${lang}-${theme}-${vh}-${stateName}.png`);
          };

          await update(initEvent(lang));
          assert.deepEqual([await isOn("desktop"), await isOn("autoLaunch")], [false, true]);
          assert.equal(await textOf("version"), `v${version}`);
          await checkState("new");

          await update(initEvent(lang, { installedVersion: "0.1.0", upgrading: true, desktopShortcut: true }));
          assert.equal(await isOn("desktop"), true);
          assert.equal(await textOf("version"), `v0.1.0 → v${version}`);
          await checkState("upgrade");

          await click("noticesButton");
          await checkState("legal");
          await click("back");

          await click("autoLaunch");
          await click("install");
          assert.deepEqual(await lastSent(), { action: "install", desktop_shortcut: true, auto_launch: false });
          assert.equal(await evalJs(`document.getElementById("close").disabled`), true);
          await update({ event: "progress", stage: "install" });
          await checkState("busy");

          await update({ event: "error", code: "options", canRetryOptions: true });
          await checkState("error-options");
          await click("retry");
          assert.deepEqual(await lastSent(), { action: "retry_options" });

          await update({ event: "done", upgraded: true, autoLaunch: false });
          await checkState("done");

          for (const code of ["integrity", "extract", "install", "conflict", "newer", "launch", "busy"]) {
            await update({ event: "error", code, canRetryOptions: false });
            assert.equal(await evalJs(`document.getElementById("retry").hidden`), code === "newer");
            assert.ok(!/[{}]/.test(await textOf("reason")), code);
            await checkState(`error-${code}`);
          }
        }
      }
    }

    // 2. Motion: loops run, speed up without restarting, freeze on demand, and settle per state.
    await media("dark", "no-preference");
    await open(420, 520);
    const loops = `document.getElementById("stage").getAnimations({ subtree: true }).filter(a => a.effect.getTiming().iterations === Infinity)`;
    const rates = () => evalJs(`[...new Set(${loops}.map(a => a.playbackRate.toFixed(2)))]`);
    const position = () => evalJs(`getComputedStyle(document.querySelector(".i1")).transform`);
    await update(initEvent("ko"));
    for (let i = 0; i < 6; i++) {
      await sleep(300);
      await capture(`motion-ready-${i}.png`);
    }
    assert.deepEqual(await rates(), ["1.00"]);
    assert.ok((await evalJs(`${loops}.length`)) >= 12, "stage is not animated");
    assert.deepEqual(
      await evalJs(`[...new Set(${loops}.flatMap(a => a.effect.getKeyframes().flatMap(k => Object.keys(k))))].filter(k => !["offset", "computedOffset", "easing", "composite"].includes(k)).sort()`),
      ["opacity", "transform"]
    );
    const moving = await position();
    await sleep(120);
    assert.notEqual(await position(), moving);
    await click("motion");
    await sleep(60);
    const frozen = await position();
    await sleep(200);
    assert.equal(await position(), frozen);
    await click("motion");

    await click("install");
    await sleep(80);
    assert.deepEqual(await rates(), ["2.77"]);
    for (let i = 0; i < 4; i++) {
      await sleep(160);
      await capture(`motion-busy-${i}.png`);
    }
    await update({ event: "error", code: "install", canRetryOptions: false });
    await sleep(450);
    const stopped = await position();
    await sleep(120);
    assert.equal(await position(), stopped);
    await capture("motion-error.png");

    // 3. Auto-launch opens once from the finished screen, and closing first cancels it.
    const launches = () => evalJs(`window.__sent.filter(m => m.action === "launch").length`);
    await update({ event: "done", upgraded: false, autoLaunch: true });
    assert.equal(await textOf("finishBody"), strings.openingSoon[1]);
    await sleep(900);
    await capture("motion-done.png");
    assert.equal(await launches(), 0);
    for (let i = 0; i < 40 && !(await launches()); i++) await sleep(100);
    assert.equal(await launches(), 1);
    await click("launch");
    assert.equal(await launches(), 1);
    await update({ event: "error", code: "launch", canRetryOptions: false });
    await click("retry");
    assert.equal(await launches(), 2);
    await update({ event: "done", upgraded: false, autoLaunch: true });
    await click("exit");
    await sleep(2600);
    assert.equal(await launches(), 2);
    assert.deepEqual(await lastSent(), { action: "close" });

    // 4. A newer version blocks setup before anything starts.
    await update(initEvent("en", { installedVersion: "9.0.0", upgrading: true, newerInstalled: true }));
    assert.equal(await evalJs(`document.body.dataset.screen`), "error");
    assert.match(await textOf("reason"), /v9\.0\.0/);
    assert.deepEqual(languages.length, 4);

    const summary = {
      ok: allIssues.length === 0 && consoleErrors.length === 0,
      checks: totalChecks,
      minContrast: globalMinContrast,
      consoleErrorCount: consoleErrors.length,
      issueCount: allIssues.length,
      consoleErrors: consoleErrors.slice(0, 8),
      issues: allIssues.slice(0, 12),
    };
    console.log(JSON.stringify(summary, null, 2));
    assert.equal(consoleErrors.length, 0, "Console/CSP errors detected");
    assert.equal(allIssues.length, 0, "Visual/layout/contrast QA issues detected");
  } finally {
    await cdp.close();
    for (let i = 0; i < 20; i++) {
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise(r => setTimeout(r, 100));
      }
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
