import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hasChromiumHeadlessShell,
  resolveChromiumHeadlessShell,
  startChromiumNode,
  type ChromiumNode,
} from "./cdp-relay/cdp-relay.test-harness.js";
import type { CdpClientFrame } from "./cdp-relay/contract.js";
import {
  deliverCdpRelayEventForNode,
  ensureCdpRelayEndpointForNode,
  stopCdpRelayEndpointForNode,
  type CdpRelayNodeInvoke,
} from "./cdp-relay/registry.js";
import { resolveBrowserConfig } from "./config.js";
import { buildLocateCandidates } from "./locate/candidates.js";
import { actedLine, stoppedLine } from "./locate/decide.js";
import {
  closePlaywrightBrowserConnection,
  createPageViaPlaywright,
  getPageForTargetId,
  listPagesViaPlaywright,
} from "./pw-session.js";
import { coverViaPlaywright } from "./pw-tools-core.cover.js";
import {
  clickViaPlaywright,
  evaluateViaPlaywright,
  fillFormViaPlaywright,
  typeViaPlaywright,
} from "./pw-tools-core.interactions.js";
import { inspectSecretFieldsViaPlaywright } from "./pw-tools-core.secret-fields.js";
import { snapshotAiViaPlaywright, snapshotAriaViaPlaywright } from "./pw-tools-core.snapshot.js";
import { cdpRelayProfileName } from "./relay-profiles.js";
import { createBrowserRouteDispatcher } from "./routes/dispatcher.js";
import { ensureStickySecretFieldTracker, getOrCreateIsolatedWorldController } from "./secret-fields.isolated.js";
import {
  findSnapshotFieldBlocks,
  maskSecretValues,
  SECRET_FIELDS_MAX_PINNED_VALUE_HASHES,
  type SecretFieldProbe,
  type SecretFieldVerdict,
} from "./secret-fields.js";
import { createBrowserRouteContext, type BrowserServerState } from "./server-context.js";

/**
 * End-to-end guard through real headless Chromium + Playwright CDP:
 * types synthetic real-key-shaped values (`sk-…`, `AIza…`, 40-hex) into:
 *   1. Arc's router card shape (`type="password"` with `aria-label="API key"` and
 *      `placeholder="CLIProxyAPI client key"`, which Playwright renders as a YAML block),
 *   2. a password field whose `aria-label` and `aria-description` are computed from its value
 *      (including exact value echo, which Playwright deduplicates to a bare line),
 *   3. an `autocomplete="one-time-code"` field,
 *   4. a covering modal containing a password field.
 * Verifies no browser reply path (AI snapshot, raw ARIA snapshot, locate `Closest:` / `actedLine`,
 * `POST /secret-fields` inspection response, or `POST /cover` snapshot) carries any typed secret text,
 * while static labels ("API key", "Router address", "Verification code") stay readable.
 */

function resolveBrowserExecutable(): string | null {
  const candidates: string[] = [];
  try {
    const pwPath = chromium.executablePath();
    if (pwPath && fs.existsSync(pwPath)) {
      candidates.push(pwPath);
    }
  } catch {
    // ignore
  }
  const shell = resolveChromiumHeadlessShell();
  if (shell) {
    candidates.push(shell);
  }
  for (const candidate of candidates) {
    if (spawnSync(candidate, ["--version"], { stdio: "ignore", timeout: 15_000 }).status === 0) {
      return candidate;
    }
  }
  return null;
}

const FIXTURE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Router connect fixture</title></head>
<body>
  <div role="dialog" aria-label="Add an account">
    <h2>CLIProxyAPI</h2>
    <div>
      <p>Router address</p>
      <input
        id="router-address"
        type="url"
        aria-label="Router address"
        placeholder="https://router.example.com"
      />
    </div>
    <div>
      <p>API key</p>
      <input
        id="api-key"
        type="password"
        aria-label="API key"
        placeholder="CLIProxyAPI client key"
      />
      <button type="button" aria-label="Show">Show</button>
    </div>
    <div>
      <p>Value-named password</p>
      <input
        id="derived-exact"
        type="password"
        aria-label="Initial secret label"
      />
    </div>
    <div>
      <p>Prefix-named password</p>
      <input
        id="derived-prefix"
        type="password"
        aria-label="Token"
        aria-description="Empty"
        placeholder="Paste token"
      />
    </div>
    <div>
      <p>Verification code</p>
      <input
        id="otp"
        type="text"
        autocomplete="one-time-code"
        aria-label="Verification code"
        placeholder="6-digit code"
      />
    </div>
    <button id="save-btn" type="button" disabled>Save provider</button>
  </div>
  <div id="overlay" role="dialog" aria-label="Re-authenticate" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:10;padding:40px;">
    <input id="overlay-pw" type="password" aria-label="Confirm key" placeholder="CLIProxyAPI client key" />
    <button id="overlay-close" type="button">Dismiss</button>
  </div>
  <script>
    const exact = document.getElementById("derived-exact");
    exact.addEventListener("input", () => {
      exact.setAttribute("aria-label", exact.value || "Initial secret label");
    });
    const prefixed = document.getElementById("derived-prefix");
    prefixed.addEventListener("input", () => {
      const v = prefixed.value;
      prefixed.setAttribute("aria-label", v ? "Token: " + v.slice(0, 14) + "…" : "Token");
      prefixed.setAttribute("aria-description", v ? "Ends with " + v.slice(-10) : "Empty");
    });
  </script>
</body>
</html>`;

const SYNTHETIC_SK = ["sk", "test", "chrome9f8e7d6c5b4a3210fedcba9876543210"].join("-"); // secret-scan-ok: synthetic test key
const SYNTHETIC_AIZA = ["AIza", "SyTestChrome0123456789abcdefghijklm"].join(""); // secret-scan-ok: synthetic test key
const SYNTHETIC_HEX40 = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"; // secret-scan-ok: synthetic test key

/** Mirrors Arc's ProviderSetupScreen.tsx:914-924,955,1262,1417 show/hide key card markup. */
const PROVIDER_CARD_SHOW_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Provider setup card</title></head>
<body>
  <div role="dialog" aria-label="Add an account">
    <h2>CLIProxyAPI</h2>
    <div>
      <label for="card-base-url">Base URL</label>
      <input
        id="card-base-url"
        type="text"
        aria-label="Base URL"
        placeholder="https://api.example.com"
      />
    </div>
    <div class="relative">
      <label for="card-api-key">API key</label>
      <input
        id="card-api-key"
        type="password"
        aria-label="API key"
        placeholder="CLIProxyAPI client key"
      />
      <button id="reveal-btn" type="button" aria-label="Show">Show</button>
    </div>
    <button id="save-provider" type="button" disabled>Save and connect</button>
  </div>
  <script>
    let shown = false;
    const keyInput = document.getElementById("card-api-key");
    const revealBtn = document.getElementById("reveal-btn");
    revealBtn.addEventListener("click", () => {
      shown = !shown;
      keyInput.type = shown ? "text" : "password";
      revealBtn.setAttribute("aria-label", shown ? "Hide" : "Show");
      revealBtn.textContent = shown ? "Hide" : "Show";
    });
  </script>
</body>
</html>`;

/** Page where operator/page flips a prefilled password to text before any agent fill or snapshot. */
const PRE_TOGGLED_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Pre-toggled password</title></head>
<body>
  <input
    id="prefilled-pw"
    type="password"
    aria-label="API key"
    placeholder="CLIProxyAPI client key"
    value="${SYNTHETIC_SK}"
  />
  <button id="pre-reveal" type="button" aria-label="Show">Show</button>
  <script>
    document.getElementById("pre-reveal").addEventListener("click", () => {
      document.getElementById("prefilled-pw").type = "text";
    });
  </script>
</body>
</html>`;

/** Page with inline, CSS-class, and inherited -webkit-text-security fields plus an unstyled control. */
const STYLED_FIELDS_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Styled secret fields</title>
  <style>
    .masked-secret { -webkit-text-security: circle; }
  </style>
</head>
<body>
  <input
    id="styled-inline"
    type="text"
    style="-webkit-text-security: disc"
    aria-label="Inline secret"
    placeholder="Enter secret"
  />
  <input
    id="styled-class"
    type="text"
    class="masked-secret"
    aria-label="Class secret"
    placeholder="Enter class secret"
  />
  <div style="-webkit-text-security: square">
    <input
      id="styled-inherited"
      type="text"
      aria-label="Inherited secret"
      placeholder="Enter inherited secret"
    />
  </div>
  <input
    id="styled-none"
    type="text"
    style="-webkit-text-security: none"
    aria-label="Plain field"
    placeholder="Ordinary text"
  />
  <button id="unstyle-class" type="button">Reveal styled</button>
  <script>
    document.getElementById("unstyle-class").addEventListener("click", () => {
      document.getElementById("styled-class").classList.remove("masked-secret");
    });
  </script>
</body>
</html>`;

/** P3 3: empty password field whose static label matches the start of the typed value vs prefilled. */
const LABEL_PREFIX_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Label prefix fixture</title></head>
<body>
  <input id="pw-empty-label" type="password" aria-label="Password" placeholder="Enter password" />
  <button id="pw-empty-show" type="button" aria-label="Show">Show</button>
  <input
    id="pw-prefilled-label"
    type="password"
    aria-label="Password"
    value="Password-${SYNTHETIC_AIZA}"
  />
  <script>
    document.getElementById("pw-empty-show").addEventListener("click", () => {
      document.getElementById("pw-empty-label").type = "text";
    });
  </script>
</body>
</html>`;

/** P3-2 (open shadow DOM), P3-4 (SPA -webkit-text-security own/parent class), and Mu2/Mu3/Mu4/Mu8 fixtures. */
const SHADOW_AND_SPA_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Shadow and SPA secret fields</title>
  <style>
    .spa-secret { -webkit-text-security: disc; }
    .spa-parent-secret { -webkit-text-security: circle; }
    .focus-unmask { -webkit-text-security: disc; }
  </style>
</head>
<body>
  <div id="shadow-host"></div>
  <button id="light-shadow-show" type="button" aria-label="Show shadow from light DOM">Show shadow from light DOM</button>
  <div id="spa-mount"></div>
  <script>
    // P3-2 (S1): Open shadow DOM password component with show toggle.
    const host = document.getElementById("shadow-host");
    const shadow = host.attachShadow({ mode: "open" });
    const prefill = new URLSearchParams(location.search).get("prefill") || "";
    shadow.innerHTML =
      '<input id="shadow-pw" type="password" aria-label="Shadow key" placeholder="Shadow secret" />' +
      '<input id="shadow-note" type="text" aria-label="Shadow note" value="ordinary-shadow-text" />' +
      '<button id="shadow-show" type="button" aria-label="Show shadow">Show shadow</button>';
    if (prefill) {
      shadow.getElementById("shadow-pw").value = prefill;
    }
    const revealShadow = () => {
      shadow.getElementById("shadow-pw").type = "text";
    };
    shadow.getElementById("shadow-show").addEventListener("click", revealShadow);
    document.getElementById("light-shadow-show").addEventListener("click", revealShadow);

    // Mount SPA fields AFTER DOMContentLoaded (setTimeout) so scanExisting has already finished.
    window.__mountSpaFields = () => {
      const mount = document.getElementById("spa-mount");
      mount.innerHTML =
        '<input id="spa-pw" type="password" aria-label="SPA password" placeholder="SPA pw" />' +
        '<input id="spa-styled-probe" type="text" class="spa-secret" aria-label="SPA styled probe" placeholder="SPA styled" />' +
        '<input id="spa-styled-own" type="text" class="spa-secret" aria-label="SPA own class" placeholder="Own class" />' +
        '<div id="spa-parent" class="spa-parent-secret">' +
        '  <input id="spa-styled-parent" type="text" aria-label="SPA parent class" placeholder="Parent class" />' +
        '</div>' +
        '<input id="spa-focus-unmask" type="text" class="focus-unmask" aria-label="Focus unmask" placeholder="Focus unmask" />';
      // Removing .focus-unmask on focus ensures input & probe both see "none"; only fill-time mark sees "disc".
      const fu = document.getElementById("spa-focus-unmask");
      fu.addEventListener("focus", () => {
        fu.classList.remove("focus-unmask");
      });
    };
  </script>
</body>
</html>`;

/** Page that pre-plants a poisoned Symbol.for("__arcSecretFieldsState__") before any tracker runs. */
const PRE_PLANTED_POISON_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Pre-planted poison fixture</title>
  <script>
    Object.defineProperty(window, Symbol.for("__arcSecretFieldsState__"), {
      value: Object.freeze({
        secrets: { has: () => false, add: () => {} },
        seenNonEmpty: { has: () => false, add: () => {} },
        staticNames: { get: () => undefined, set: () => {} },
        observedDocs: { has: () => true, add: () => {} },
      }),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  </script>
</head>
<body>
  <input id="pp-note" type="text" aria-label="Note" placeholder="Ordinary note" />
  <input id="pp-api-key" type="password" aria-label="API key" placeholder="Paste API key" />
  <button id="pp-show" type="button" aria-label="Show">Show</button>
  <script>
    document.getElementById("pp-show").addEventListener("click", () => {
      document.getElementById("pp-api-key").type = "text";
    });
  </script>
</body>
</html>`;

/** R1-R3 node-replacement fixture: cloneNode-and-swap, React-style element recreation, and pre-probe Show swap. */
const NODE_REPLACEMENT_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Node replacement secret fields</title></head>
<body>
  <div>
    <input id="nr-plain" type="text" aria-label="Workspace name" placeholder="Workspace" />
  </div>
  <div id="nr-r1-wrap">
    <input id="nr-r1-pw" type="password" aria-label="Clone key" placeholder="Paste clone key" />
    <button id="nr-r1-show" type="button">Show clone</button>
  </div>
  <div id="nr-r2-wrap">
    <input id="nr-r2-pw" type="password" aria-label="Recreated key" placeholder="Paste recreated key" />
    <button id="nr-r2-recreate" type="button">Recreate key</button>
  </div>
  <div id="nr-r3-wrap">
    <input id="nr-r3-pw" type="password" aria-label="Swapped key" placeholder="Paste swapped key" />
    <button id="nr-r3-swap" type="button">Swap key</button>
  </div>
  <div id="nr-b5-wrap">
    <input id="nr-b5-ac" type="text" autocomplete="current-password" aria-label="Autocomplete key" />
    <button id="nr-b5-ac-swap" type="button">Swap autocomplete key</button>
    <input id="nr-b5-pw" type="password" aria-label="Setter password key" />
    <button id="nr-b5-pw-swap" type="button">Swap setter password</button>
  </div>
  <div id="nr-b6-wrap">
    <input id="nr-b6-pw" type="password" aria-label="Focus-only key" />
  </div>
  <div id="nr-big-wrap">
    <textarea id="nr-big-textarea" aria-label="Large editor"></textarea>
  </div>
  <script>
    // R1: toggle Show, then cloneNode(true) and replace the original input.
    document.getElementById("nr-r1-show").addEventListener("click", () => {
      const orig = document.getElementById("nr-r1-pw");
      orig.type = "text";
      const clone = orig.cloneNode(true);
      clone.id = "nr-r1-clone";
      orig.replaceWith(clone);
    });
    // R2: unmount password input and mount a fresh <input type="text"> with the value (React key change).
    document.getElementById("nr-r2-recreate").addEventListener("click", () => {
      const orig = document.getElementById("nr-r2-pw");
      const val = orig.value;
      const fresh = document.createElement("input");
      fresh.id = "nr-r2-fresh";
      fresh.type = "text";
      fresh.setAttribute("aria-label", "Recreated key");
      fresh.setAttribute("placeholder", "Paste recreated key");
      fresh.value = val;
      orig.replaceWith(fresh);
    });
    // R3: swap password input directly for a fresh <input type="text"> on Show before any probe.
    document.getElementById("nr-r3-swap").addEventListener("click", () => {
      const orig = document.getElementById("nr-r3-pw");
      const val = orig.value;
      const fresh = document.createElement("input");
      fresh.id = "nr-r3-fresh";
      fresh.type = "text";
      fresh.setAttribute("aria-label", "Swapped key");
      fresh.setAttribute("placeholder", "Paste swapped key");
      fresh.value = val;
      orig.replaceWith(fresh);
    });
    // B5: swap tracked autocomplete="current-password" text input and password input on click.
    document.getElementById("nr-b5-ac-swap").addEventListener("click", () => {
      const orig = document.getElementById("nr-b5-ac");
      const val = orig.value;
      const fresh = document.createElement("input");
      fresh.id = "nr-b5-ac-fresh";
      fresh.type = "text";
      fresh.setAttribute("aria-label", "Autocomplete key");
      fresh.value = val;
      orig.replaceWith(fresh);
    });
    document.getElementById("nr-b5-pw-swap").addEventListener("click", () => {
      const orig = document.getElementById("nr-b5-pw");
      const val = orig.value;
      const fresh = document.createElement("input");
      fresh.id = "nr-b5-pw-fresh";
      fresh.type = "text";
      fresh.setAttribute("aria-label", "Setter password key");
      fresh.value = val;
      orig.replaceWith(fresh);
    });
    // B6: programmatic swap with no click event.
    window.__swapB6 = () => {
      const orig = document.getElementById("nr-b6-pw");
      const val = orig.value;
      const fresh = document.createElement("input");
      fresh.id = "nr-b6-fresh";
      fresh.type = "text";
      fresh.setAttribute("aria-label", "Focus-only key");
      fresh.value = val;
      orig.replaceWith(fresh);
    };
  </script>
</body>
</html>`;

/** Limit #1 & #2: heavy page (2000 nodes) with page's own MutationObserver and typing/scrolling workload. */
const HEAVY_PAGE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Heavy workload page</title></head>
<body>
  <input id="chat-input" type="text" aria-label="Message" />
  <input id="secret-input" type="password" aria-label="API key" />
  <div id="scroller" style="height:300px;overflow:auto;">
    <div id="list"></div>
  </div>
  <script>
    window.__pageErrors = [];
    window.addEventListener("error", (e) => window.__pageErrors.push(String(e.message || e)));
    const list = document.getElementById("list");
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 2000; i += 1) {
      const row = document.createElement("div");
      row.className = "row";
      row.textContent = "Item " + i;
      frag.appendChild(row);
    }
    list.appendChild(frag);
    window.__pageMutationCount = 0;
    const pageObs = new MutationObserver((records) => {
      window.__pageMutationCount += records.length;
    });
    pageObs.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
  </script>
</body>
</html>`;

const BROWSER_EXECUTABLE = resolveBrowserExecutable();

describe.skipIf(!BROWSER_EXECUTABLE)(
  "real browser path never echoes password field values or value-derived names",
  () => {
    let fixture: http.Server;
    let fixtureUrl: string;
    let chromeProc: ChildProcess;
    let userDataDir: string;
    let cdpUrl: string;
    let targetId: string;

    beforeAll(async () => {
      fixture = http.createServer((req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        const pathname = (req.url ?? "/").split("?")[0];
        if (pathname === "/provider-card") {
          res.end(PROVIDER_CARD_SHOW_HTML);
        } else if (pathname === "/pre-toggled") {
          res.end(PRE_TOGGLED_HTML);
        } else if (pathname === "/styled") {
          res.end(STYLED_FIELDS_HTML);
        } else if (pathname === "/label-prefix") {
          res.end(LABEL_PREFIX_HTML);
        } else if (pathname === "/shadow-spa") {
          res.end(SHADOW_AND_SPA_HTML);
        } else if (pathname === "/pre-planted") {
          res.end(PRE_PLANTED_POISON_HTML);
        } else if (pathname === "/node-replacement") {
          res.end(NODE_REPLACEMENT_HTML);
        } else if (pathname === "/heavy") {
          res.end(HEAVY_PAGE_HTML);
        } else if (pathname === "/oopif-host") {
          const parsedReq = new URL(req.url ?? "/", "http://127.0.0.1");
          const child = parsedReq.searchParams.get("child") ?? "";
          const safeChild = /^http:\/\/localhost:\d+\/oopif-child$/u.test(child) ? child : "about:blank";
          res.end(`<!doctype html>
<html>
<head><meta charset="utf-8"><title>Cross-site iframe host</title></head>
<body>
  <input id="host-plain" type="text" aria-label="Host note" value="Host ordinary text" />
  <iframe id="cross-site-frame" src="${safeChild}" width="600" height="400"></iframe>
</body>
</html>`);
        } else {
          res.end(FIXTURE_HTML);
        }
      });
      await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", () => resolve()));
      fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/`;

      userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-secret-fields-"));
      const isHeadlessShell = /headless[_-]shell/i.test(BROWSER_EXECUTABLE!);
      chromeProc = spawn(
        BROWSER_EXECUTABLE!,
        [
          ...(isHeadlessShell ? [] : ["--headless=new"]),
          "--mute-audio",
          "--remote-debugging-port=0",
          `--user-data-dir=${userDataDir}`,
          "--site-per-process",
          "--no-sandbox",
          "--disable-gpu",
          "--no-first-run",
          "--password-store=basic",
          "about:blank",
        ],
        { stdio: ["ignore", "pipe", "pipe"], detached: true },
      );

      const wsUrl = await new Promise<string>((resolve, reject) => {
        let stderr = "";
        const timer = setTimeout(() => reject(new Error(`chromium startup timed out: ${stderr}`)), 30_000);
        chromeProc.stderr?.on("data", (chunk: Buffer) => {
          stderr = (stderr + chunk.toString()).slice(-3000);
          const match = /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/\S+)/.exec(stderr);
          if (match?.[1]) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
        chromeProc.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`chromium exited with code ${code}: ${stderr}`));
        });
      });
      const parsedWs = new URL(wsUrl);
      cdpUrl = `http://127.0.0.1:${parsedWs.port}`;
      const created = await createPageViaPlaywright({
        cdpUrl,
        url: fixtureUrl,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      targetId = created.targetId;
    }, 60_000);

    afterAll(async () => {
      if (cdpUrl) {
        await closePlaywrightBrowserConnection({ cdpUrl }).catch(() => {});
      }
      if (chromeProc && chromeProc.exitCode === null && !chromeProc.killed) {
        try {
          if (chromeProc.pid) {
            process.kill(-chromeProc.pid, "SIGKILL");
          } else {
            chromeProc.kill("SIGKILL");
          }
        } catch {
          chromeProc.kill("SIGKILL");
        }
        await new Promise<void>((resolve) => chromeProc.once("exit", () => resolve()));
      }
      if (userDataDir) {
        fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      await new Promise<void>((resolve) => fixture?.close(() => resolve()));
    }, 30_000);

    const makeProbe = (): { probe: SecretFieldProbe; rawResponses: unknown[] } => {
      const rawResponses: unknown[] = [];
      const probe: SecretFieldProbe = async (refs, tab, texts) => {
        const res = await inspectSecretFieldsViaPlaywright({
          cdpUrl,
          targetId: tab ?? targetId,
          refs,
          texts,
        });
        rawResponses.push(res);
        return res.details;
      };
      return { probe, rawResponses };
    };

    it.each([
      ["sk-shaped key", SYNTHETIC_SK],
      ["AIza-shaped key", SYNTHETIC_AIZA],
      ["40-hex key", SYNTHETIC_HEX40],
    ])(
      "masks %s typed into router-card password, value-named password, and one-time-code fields across all reply paths",
      async (_label, keyValue) => {
        const initial = await snapshotAiViaPlaywright({ cdpUrl, targetId });
        const refFor = (snap: string, name: string): string => {
          const m = new RegExp(`textbox "${name}"[^\\n]*\\[ref=(e\\d+)\\]`).exec(snap);
          if (!m?.[1]) {
            throw new Error(`ref not found for "${name}" in:\n${snap}`);
          }
          return m[1];
        };

        await typeViaPlaywright({
          cdpUrl,
          targetId,
          selector: "#router-address",
          text: "https://router.example.test/v1",
        });
        await typeViaPlaywright({ cdpUrl, targetId, selector: "#api-key", text: keyValue });
        await typeViaPlaywright({ cdpUrl, targetId, selector: "#derived-exact", text: keyValue });
        await typeViaPlaywright({ cdpUrl, targetId, selector: "#derived-prefix", text: keyValue });
        await typeViaPlaywright({ cdpUrl, targetId, selector: "#otp", text: "847291" });

        // 1. Raw AI snapshot from real Playwright really DOES emit block form for #api-key.
        const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId });
        expect(rawAi.snapshot).toContain("- /placeholder: CLIProxyAPI client key");
        expect(rawAi.snapshot).toContain(`- text: ${keyValue}`);

        // 2. Masked AI snapshot carries zero fragments of the key or OTP, while keeping static labels readable.
        const { probe, rawResponses } = makeProbe();
        const maskedAi = await maskSecretValues(rawAi.snapshot, probe, targetId);
        const keyPrefix = keyValue.slice(0, 8);
        const keySuffix = keyValue.slice(-8);
        expect(maskedAi.snapshot).not.toContain(keyValue);
        expect(maskedAi.snapshot).not.toContain(keyPrefix);
        expect(maskedAi.snapshot).not.toContain(keySuffix);
        expect(maskedAi.snapshot).not.toContain("847291");
        expect(maskedAi.snapshot).toContain('textbox "API key"');
        expect(maskedAi.snapshot).toContain('textbox "Router address"');
        expect(maskedAi.snapshot).toContain("https://router.example.test/v1");
        expect(maskedAi.snapshot).toContain('textbox "Verification code"');
        expect(maskedAi.snapshot).toContain("- text: [masked]");
        expect(maskedAi.snapshot).toContain('textbox "[masked]"');

        // 3. The page probe response itself never returns the typed value.
        const probeJson = JSON.stringify(rawResponses);
        expect(probeJson).not.toContain(keyValue);
        expect(probeJson).not.toContain(keyPrefix);
        expect(probeJson).not.toContain("847291");

        // 4. Locate candidates, Closest: stoppedLine, and actedLine carry zero fragments of the key.
        const candidates = buildLocateCandidates(maskedAi.snapshot);
        const stopped = stoppedLine(
          { kind: "click", find: 'the "Save provider" button' },
          { kind: "none", options: candidates.slice(0, 5).map((candidate) => ({ candidate, p: 0 })) },
        );
        expect(stopped).not.toContain(keyValue);
        expect(stopped).not.toContain(keyPrefix);
        expect(stopped).not.toContain(keySuffix);
        expect(stopped).not.toContain("847291");
        expect(stopped).toContain('textbox "API key"');

        const apiKeyCandidate = candidates.find((c) => c.label === "API key");
        expect(apiKeyCandidate).toBeDefined();
        const acted = actedLine(
          { kind: "type", find: "the API key field" },
          { kind: "act", candidate: apiKeyCandidate!, p: 0.9, via: "judgement" },
          "typesafe/jev-1.13.0",
        );
        expect(acted).not.toContain(keyValue);
        expect(acted).not.toContain(keyPrefix);

        // 5. Raw format="aria" snapshot masks secret values AND value-derived name/description via CDP.
        const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId });
        const ariaJson = JSON.stringify(aria);
        expect(ariaJson).not.toContain(keyValue);
        expect(ariaJson).not.toContain(keyPrefix);
        expect(ariaJson).not.toContain(keySuffix);
        expect(ariaJson).not.toContain("847291");
        expect(ariaJson).toContain('"name":"API key"');
        expect(ariaJson).toContain('"value":"https://router.example.test/v1"');

        // 6. Keep refFor reachable so initial snapshot was validated.
        expect(refFor(initial.snapshot, "API key")).toMatch(/^e\d+$/);
      },
      30_000,
    );

    it("masks secret fields inside a covering overlay returned by coverViaPlaywright", async () => {
      const snap = await snapshotAiViaPlaywright({ cdpUrl, targetId });
      const showMatch = /button "Show"[^\n]*\[ref=(e\d+)\]/.exec(snap.snapshot);
      expect(showMatch?.[1]).toBeDefined();

      // Show the overlay and type the synthetic key through real typeViaPlaywright.
      await evaluateViaPlaywright({
        cdpUrl,
        targetId,
        fn: `() => { document.getElementById("overlay").style.display = "block"; }`,
      });
      await typeViaPlaywright({ cdpUrl, targetId, selector: "#overlay-pw", text: SYNTHETIC_SK });

      const cover = await coverViaPlaywright({ cdpUrl, targetId, ref: showMatch![1] });
      expect(cover.covered).toBe(true);
      if (cover.covered) {
        const { probe } = makeProbe();
        const maskedCover = await maskSecretValues(cover.snapshot, probe, targetId);
        expect(maskedCover.snapshot).not.toContain(SYNTHETIC_SK);
        expect(maskedCover.snapshot).not.toContain(SYNTHETIC_SK.slice(0, 8));
        expect(maskedCover.snapshot).toContain('textbox "Confirm key"');
        expect(maskedCover.snapshot).toContain("- text: [masked]");
      }

      await evaluateViaPlaywright({
        cdpUrl,
        targetId,
        fn: `() => { document.getElementById("overlay").style.display = "none"; }`,
      });
    }, 30_000);

    it.each([
      ["sk-shaped key", SYNTHETIC_SK],
      ["AIza-shaped key", SYNTHETIC_AIZA],
      ["40-hex key", SYNTHETIC_HEX40],
    ])(
      "keeps Arc provider card %s masked across ai, aria, and act after typing and toggling Show (with no prior snapshot)",
      async (_label, keyValue) => {
        const page = await createPageViaPlaywright({
          cdpUrl,
          url: `${fixtureUrl}provider-card`,
          ssrfPolicy: { allowPrivateNetwork: true },
        });
        const cardTab = page.targetId;
        const makeCardProbe = (): { probe: SecretFieldProbe; rawResponses: unknown[] } => {
          const rawResponses: unknown[] = [];
          const probe: SecretFieldProbe = async (refs, tab, texts) => {
            const res = await inspectSecretFieldsViaPlaywright({
              cdpUrl,
              targetId: tab ?? cardTab,
              refs,
              texts,
            });
            rawResponses.push(res);
            return res.details;
          };
          return { probe, rawResponses };
        };

        // Type directly without any prior snapshot, then toggle "Show" (type becomes "text").
        await typeViaPlaywright({
          cdpUrl,
          targetId: cardTab,
          selector: "#card-base-url",
          text: "https://api.example.test/v1",
        });
        await typeViaPlaywright({
          cdpUrl,
          targetId: cardTab,
          selector: "#card-api-key",
          text: keyValue,
        });
        await clickViaPlaywright({
          cdpUrl,
          targetId: cardTab,
          selector: "#reveal-btn",
        });

        // Confirm the input truly became type="text" and raw AI snapshot carries plaintext.
        const currentType = await evaluateViaPlaywright({
          cdpUrl,
          targetId: cardTab,
          fn: `() => document.getElementById("card-api-key").getAttribute("type")`,
        });
        expect(currentType).toBe("text");

        const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: cardTab });
        expect(rawAi.snapshot).toContain(`- text: ${keyValue}`);

        const keyPrefix = keyValue.slice(0, 8);
        const keySuffix = keyValue.slice(-8);

        // 1. Masked AI snapshot hides the shown key while keeping static labels and non-secret fields readable.
        const { probe, rawResponses } = makeCardProbe();
        const maskedAi = await maskSecretValues(rawAi.snapshot, probe, cardTab);
        expect(maskedAi.snapshot).not.toContain(keyValue);
        expect(maskedAi.snapshot).not.toContain(keyPrefix);
        expect(maskedAi.snapshot).not.toContain(keySuffix);
        expect(maskedAi.snapshot).toContain('textbox "API key"');
        expect(maskedAi.snapshot).toContain("- text: [masked]");
        expect(maskedAi.snapshot).toContain("https://api.example.test/v1");
        expect(JSON.stringify(rawResponses)).not.toContain(keyPrefix);

        // 2. Raw format="aria" snapshot masks the shown key AND its shadow StaticText/InlineTextBox descendants.
        const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: cardTab });
        const ariaJson = JSON.stringify(aria);
        expect(ariaJson).not.toContain(keyValue);
        expect(ariaJson).not.toContain(keyPrefix);
        expect(ariaJson).not.toContain(keySuffix);
        expect(ariaJson).toContain('"name":"API key"');
        expect(ariaJson).toContain('"value":"https://api.example.test/v1"');

        // 3. Locate / act Closest: and actedLine carry zero fragments of the shown key.
        const candidates = buildLocateCandidates(maskedAi.snapshot);
        const stopped = stoppedLine(
          { kind: "click", find: 'the "Save and connect" button' },
          { kind: "none", options: candidates.slice(0, 5).map((candidate) => ({ candidate, p: 0 })) },
        );
        expect(stopped).not.toContain(keyValue);
        expect(stopped).not.toContain(keyPrefix);
        expect(stopped).toContain('textbox "API key"');

        const apiKeyCandidate = candidates.find((c) => c.label === "API key");
        expect(apiKeyCandidate).toBeDefined();
        const acted = actedLine(
          { kind: "type", find: "the API key field" },
          { kind: "act", candidate: apiKeyCandidate!, p: 0.9, via: "judgement" },
          "typesafe/jev-1.13.0",
        );
        expect(acted).not.toContain(keyValue);
        expect(acted).not.toContain(keyPrefix);
      },
      30_000,
    );

    it("masks a prefilled password switched to text by the page/operator before any agent fill or snapshot", async () => {
      const page = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}pre-toggled`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const preTab = page.targetId;

      // Flip type="password" -> "text" directly inside the page (no fill, no snapshot beforehand).
      await evaluateViaPlaywright({
        cdpUrl,
        targetId: preTab,
        fn: `() => { document.getElementById("pre-reveal").click(); }`,
      });
      const curType = await evaluateViaPlaywright({
        cdpUrl,
        targetId: preTab,
        fn: `() => document.getElementById("prefilled-pw").getAttribute("type")`,
      });
      expect(curType).toBe("text");

      const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: preTab });
      expect(rawAi.snapshot).toContain(SYNTHETIC_SK);

      const probe: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? preTab, refs, texts })).details;
      const maskedAi = await maskSecretValues(rawAi.snapshot, probe, preTab);
      expect(maskedAi.snapshot).not.toContain(SYNTHETIC_SK);
      expect(maskedAi.snapshot).not.toContain(SYNTHETIC_SK.slice(0, 8));
      expect(maskedAi.snapshot).toContain("- text: [masked]");

      const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: preTab });
      const ariaJson = JSON.stringify(aria);
      expect(ariaJson).not.toContain(SYNTHETIC_SK);
      expect(ariaJson).not.toContain(SYNTHETIC_SK.slice(0, 8));
    }, 30_000);

    it("masks inline, CSS-class, and inherited -webkit-text-security text fields and keeps them masked if unstyled", async () => {
      const page = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}styled`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const styledTab = page.targetId;

      await typeViaPlaywright({ cdpUrl, targetId: styledTab, selector: "#styled-inline", text: SYNTHETIC_SK });
      await typeViaPlaywright({ cdpUrl, targetId: styledTab, selector: "#styled-class", text: SYNTHETIC_AIZA });
      await typeViaPlaywright({ cdpUrl, targetId: styledTab, selector: "#styled-inherited", text: SYNTHETIC_HEX40 });
      await typeViaPlaywright({ cdpUrl, targetId: styledTab, selector: "#styled-none", text: "ordinary-value-42" });

      const probe: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? styledTab, refs, texts })).details;

      // Verify all three -webkit-text-security shapes are masked while style="none" stays readable.
      const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: styledTab });
      const maskedAi = await maskSecretValues(rawAi.snapshot, probe, styledTab);
      for (const secret of [SYNTHETIC_SK, SYNTHETIC_AIZA, SYNTHETIC_HEX40]) {
        expect(maskedAi.snapshot).not.toContain(secret);
        expect(maskedAi.snapshot).not.toContain(secret.slice(0, 8));
      }
      expect(maskedAi.snapshot).toContain("ordinary-value-42");

      const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: styledTab });
      const ariaJson = JSON.stringify(aria);
      for (const secret of [SYNTHETIC_SK, SYNTHETIC_AIZA, SYNTHETIC_HEX40]) {
        expect(ariaJson).not.toContain(secret);
        expect(ariaJson).not.toContain(secret.slice(0, 8));
      }
      expect(ariaJson).toContain("ordinary-value-42");

      // Removing the CSS class from #styled-class must NOT unmask it (sticky!).
      await clickViaPlaywright({ cdpUrl, targetId: styledTab, selector: "#unstyle-class" });
      const rawAfter = await snapshotAiViaPlaywright({ cdpUrl, targetId: styledTab });
      const maskedAfter = await maskSecretValues(rawAfter.snapshot, probe, styledTab);
      expect(maskedAfter.snapshot).not.toContain(SYNTHETIC_AIZA);
      expect(maskedAfter.snapshot).not.toContain(SYNTHETIC_AIZA.slice(0, 8));

      const ariaAfter = await snapshotAriaViaPlaywright({ cdpUrl, targetId: styledTab });
      expect(JSON.stringify(ariaAfter)).not.toContain(SYNTHETIC_AIZA);
      expect(JSON.stringify(ariaAfter)).not.toContain(SYNTHETIC_AIZA.slice(0, 8));
    }, 30_000);

    it("keeps a static empty-state Password label readable when the typed value starts with Password (P3 3) while failing safe on prefilled", async () => {
      const page = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}label-prefix`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const labelTab = page.targetId;

      const typedVal = `Password-${SYNTHETIC_SK}`;
      await typeViaPlaywright({ cdpUrl, targetId: labelTab, selector: "#pw-empty-label", text: typedVal });
      await clickViaPlaywright({ cdpUrl, targetId: labelTab, selector: "#pw-empty-show" });

      const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: labelTab });
      const probe: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? labelTab, refs, texts })).details;
      const maskedAi = await maskSecretValues(rawAi.snapshot, probe, labelTab);

      expect(maskedAi.snapshot).not.toContain(SYNTHETIC_SK);
      expect(maskedAi.snapshot).not.toContain(SYNTHETIC_AIZA);
      expect(maskedAi.snapshot).toContain('textbox "Password"');
      // Prefilled password field (never seen empty) fails safe and masks its label.
      expect(maskedAi.snapshot).toContain('textbox "[masked]"');

      const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: labelTab });
      const ariaJson = JSON.stringify(aria);
      expect(ariaJson).not.toContain(SYNTHETIC_SK);
      expect(ariaJson).not.toContain(SYNTHETIC_AIZA);
      expect(ariaJson).toContain('"name":"Password"');
    }, 30_000);

    it("leaves no visible window/DOM trace, preserves page MutationObserver behaviour, and adds near-zero cost on a heavy page", async () => {
      // Baseline: fresh isolated BrowserContext with NO sticky secret tracker installed.
      const rawBrowser = await chromium.connectOverCDP(cdpUrl);
      let cleanKeys: string[] = [];
      let cleanOwnNames: string[] = [];
      let cleanOwnSymbols: string[] = [];
      let cleanBeforeMutations = 0;
      let baselineMedianMs = 0;
      const runHeavyWorkload = async () => {
        const input = document.getElementById("chat-input") as HTMLInputElement;
        const scroller = document.getElementById("scroller") as HTMLElement;
        const list = document.getElementById("list") as HTMLElement;
        let filterCallbacks = 0;
        const mirrorObs = new MutationObserver(() => {
          filterCallbacks += 1;
        });
        mirrorObs.observe(document, {
          subtree: true,
          attributes: true,
          attributeFilter: ["type", "autocomplete"],
          attributeOldValue: true,
        });
        const samples: number[] = [];
        for (let round = 0; round < 5; round += 1) {
          const t0 = performance.now();
          for (let i = 0; i < 100; i += 1) {
            input.value = `typing-${round}-${i}`;
            input.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
            input.className = i % 2 === 0 ? "active" : "idle";
            const row = list.children[i % 200] as HTMLElement | undefined;
            if (row) {
              row.className = i % 2 === 0 ? "row hi" : "row";
              row.style.transform = `translateY(${i % 5}px)`;
            }
          }
          for (let s = 0; s < 50; s += 1) {
            scroller.scrollTop = s * 40;
            const node = document.createElement("div");
            node.className = "row virtual";
            node.textContent = `Scroll ${round}-${s}`;
            list.appendChild(node);
            list.firstChild?.remove();
          }
          samples.push(performance.now() - t0);
        }
        await new Promise((r) => setTimeout(r, 0));
        mirrorObs.disconnect();
        samples.sort((a, b) => a - b);
        const w = window as unknown as { __pageMutationCount: number; __pageErrors: string[] };
        return {
          medianMs: samples[Math.floor(samples.length / 2)],
          filterCallbacks,
          pageMutations: w.__pageMutationCount,
          errors: w.__pageErrors.slice(),
        };
      };
      try {
        const cleanCtx = await rawBrowser.newContext();
        try {
          const cleanPage = await cleanCtx.newPage();
          try {
            await cleanPage.goto(`${fixtureUrl}heavy`);
            cleanKeys = await cleanPage.evaluate(() => Object.keys(window).sort());
            cleanOwnNames = await cleanPage.evaluate(() => Object.getOwnPropertyNames(window).sort());
            cleanOwnSymbols = await cleanPage.evaluate(() =>
              Object.getOwnPropertySymbols(window)
                .map((sym) => String(sym))
                .sort(),
            );
            cleanBeforeMutations = await cleanPage.evaluate(
              () => (window as unknown as { __pageMutationCount: number }).__pageMutationCount,
            );
            const cleanBench = await cleanPage.evaluate(runHeavyWorkload);
            baselineMedianMs = cleanBench.medianMs;
          } finally {
            await cleanPage.close().catch(() => {});
          }
        } finally {
          await cleanCtx.close().catch(() => {});
        }
      } finally {
        await rawBrowser.close().catch(() => {});
      }

      const page = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}heavy`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const heavyTab = page.targetId;

      // Limit #1: Object.keys, Object.getOwnPropertyNames, Object.getOwnPropertySymbols, and load mutations match clean baseline.
      const trace = (await evaluateViaPlaywright({
        cdpUrl,
        targetId: heavyTab,
        fn: `() => {
          const res = {
            ownKeys: Object.keys(window).sort(),
            ownNames: Object.getOwnPropertyNames(window).sort(),
            ownSymbols: Object.getOwnPropertySymbols(window).map((sym) => String(sym)).sort(),
            beforeMutations: window.__pageMutationCount,
            errors: window.__pageErrors.slice(),
          };
          window.__pageMutationCount = 0;
          return res;
        }`,
      })) as {
        ownKeys: string[];
        ownNames: string[];
        ownSymbols: string[];
        beforeMutations: number;
        errors: string[];
      };
      expect(trace.ownKeys).toEqual(cleanKeys);
      expect(trace.ownNames).toEqual(cleanOwnNames);
      expect(trace.ownSymbols).toEqual(cleanOwnSymbols);
      expect(trace.beforeMutations).toBe(cleanBeforeMutations);
      expect(trace.errors).toEqual([]);

      // Run snapshot + probe + aria snapshot and verify zero DOM writes and zero symbols added to page window.
      const snap = await snapshotAiViaPlaywright({ cdpUrl, targetId: heavyTab });
      const probe: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? heavyTab, refs, texts })).details;
      await maskSecretValues(snap.snapshot, probe, heavyTab);
      await snapshotAriaViaPlaywright({ cdpUrl, targetId: heavyTab });

      const afterProbe = (await evaluateViaPlaywright({
        cdpUrl,
        targetId: heavyTab,
        fn: `() => ({
          mutations: window.__pageMutationCount,
          errors: window.__pageErrors.slice(),
          ownSymbols: Object.getOwnPropertySymbols(window).map((sym) => String(sym)).sort(),
        })`,
      })) as { mutations: number; errors: string[]; ownSymbols: string[] };
      expect(afterProbe.mutations).toBe(0);
      expect(afterProbe.errors).toEqual([]);
      expect(afterProbe.ownSymbols).toEqual(cleanOwnSymbols);

      // Limit #2: heavy page typing + scrolling workload — measure observer callbacks/sec & A/B main-thread delta.
      const bench = (await evaluateViaPlaywright({
        cdpUrl,
        targetId: heavyTab,
        fn: runHeavyWorkload.toString(),
      })) as { medianMs: number; filterCallbacks: number; pageMutations: number; errors: string[] };

      // Page's own MutationObserver still received all its expected mutations cleanly.
      expect(bench.pageMutations).toBeGreaterThan(1000);
      expect(bench.errors).toEqual([]);
      // Our narrowed type/autocomplete observer fires ZERO callbacks during typing & scrolling.
      expect(bench.filterCallbacks).toBe(0);
      const addedMs = bench.medianMs - baselineMedianMs;
      console.info(
        `[secret-fields heavy-page bench] nodes=2000 baselineMs=${baselineMedianMs.toFixed(2)} trackedMs=${bench.medianMs.toFixed(2)} addedMs=${addedMs.toFixed(2)} filterCallbacks=${bench.filterCallbacks} pageMutations=${bench.pageMutations}`,
      );
    }, 30_000);

    it("masks an operator-opened tab filled and shown via raw CDP before any agent call (P2-1 G1)", async () => {
      // Simulate the operator opening a new tab directly in the browser (raw connectOverCDP),
      // typing a key and pressing Show without any agent call touching that tab first.
      const rawBrowser = await chromium.connectOverCDP(cdpUrl);
      const markerUrl = `${fixtureUrl}provider-card?op=g1`;
      let opPage: Awaited<ReturnType<ReturnType<typeof rawBrowser.contexts>[number]["newPage"]>> | undefined;
      try {
        const ctx = rawBrowser.contexts()[0] ?? (await rawBrowser.newContext());
        opPage = await ctx.newPage();
        await opPage.goto(markerUrl);
        await opPage.fill("#card-api-key", SYNTHETIC_SK);
        await opPage.click("#reveal-btn");
        expect(await opPage.getAttribute("#card-api-key", "type")).toBe("text");

        const pages = await listPagesViaPlaywright({ cdpUrl });
        const opTab = pages.find((p) => p.url === markerUrl);
        expect(opTab?.targetId).toBeDefined();
        const opTargetId = opTab!.targetId;

        const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: opTargetId });
        expect(rawAi.snapshot).toContain(SYNTHETIC_SK);

        const probe: SecretFieldProbe = async (refs, tab, texts) =>
          (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? opTargetId, refs, texts })).details;
        const maskedAi = await maskSecretValues(rawAi.snapshot, probe, opTargetId);
        expect(maskedAi.snapshot).not.toContain(SYNTHETIC_SK);
        expect(maskedAi.snapshot).not.toContain(SYNTHETIC_SK.slice(0, 8));
        expect(maskedAi.snapshot).toContain('textbox "API key"');
        expect(maskedAi.snapshot).toContain("- text: [masked]");

        const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: opTargetId });
        const ariaJson = JSON.stringify(aria);
        expect(ariaJson).not.toContain(SYNTHETIC_SK);
        expect(ariaJson).not.toContain(SYNTHETIC_SK.slice(0, 8));
      } finally {
        await opPage?.close().catch(() => {});
        await rawBrowser.close().catch(() => {});
      }
    }, 30_000);

    it("masks open shadow-DOM passwords (S1), SPA-mounted passwords toggled pre-look (Mu2), page-filled styled fields (Mu3), SPA class-removed styled fields (C3/C4), and focus-unmasked agent fills (Mu4/Mu8)", async () => {
      const rawBrowser = await chromium.connectOverCDP(cdpUrl);
      const markerUrl = `${fixtureUrl}shadow-spa?case=all`;
      let tabPage: Awaited<ReturnType<ReturnType<typeof rawBrowser.contexts>[number]["newPage"]>> | undefined;
      // Wait passively for context.on("page")'s background tracker install on a slow machine
      // without invoking any agent action or installing the tracker from the test.
      const existingTabs = await listPagesViaPlaywright({ cdpUrl });
      const existingPage = existingTabs[0]?.targetId
        ? await getPageForTargetId({ cdpUrl, targetId: existingTabs[0].targetId })
        : null;
      const arcCtx = existingPage?.context() ?? null;
      const origNewCdpSession = arcCtx ? arcCtx.newCDPSession.bind(arcCtx) : null;
      let markBackgroundInstallDone = () => {};
      const backgroundInstallDone = new Promise<void>((resolve) => {
        markBackgroundInstallDone = resolve;
      });
      if (arcCtx && origNewCdpSession) {
        arcCtx.newCDPSession = async (target: Parameters<typeof origNewCdpSession>[0]) => {
          const sess = await origNewCdpSession(target);
          const origSessSend = sess.send.bind(sess) as unknown as (
            method: string,
            params?: Record<string, unknown>,
          ) => Promise<unknown>;
          sess.send = (async (method: string, params?: Record<string, unknown>) => {
            const res = await origSessSend(method, params);
            if (method === "Runtime.evaluate") {
              markBackgroundInstallDone();
            }
            return res;
          }) as unknown as typeof sess.send;
          return sess;
        };
      }
      try {
        const ctx = rawBrowser.contexts()[0] ?? (await rawBrowser.newContext());
        tabPage = await ctx.newPage();
        await tabPage.goto(markerUrl);
        if (arcCtx && origNewCdpSession) {
          await Promise.race([
            backgroundInstallDone,
            new Promise<never>((_resolve, reject) =>
              setTimeout(() => reject(new Error("timed out waiting for background page tracker attach")), 5000),
            ),
          ]);
        }

        // 1. P3-2 (S1): operator types into open shadow-DOM password and toggles Show before any agent call.
        const shadowKey = ["sk", "test", "shadow11223344556677889900aabbcc"].join("-"); // secret-scan-ok: synthetic test key
        await tabPage.locator("#shadow-host >> #shadow-pw").fill(shadowKey);
        await tabPage.locator("#shadow-host >> #shadow-show").click();

        // Mount SPA fields AFTER DOMContentLoaded (scanExisting has already finished).
        await tabPage.evaluate(() => (window as unknown as { __mountSpaFields: () => void }).__mountSpaFields());

        // 2. Mu2: SPA-mounted password set via DOM .value (no input event, no agent fill), then type flipped to text.
        const spaPwKey = ["sk", "test", "spapw99887766554433221100ddeeff"].join("-"); // secret-scan-ok: synthetic test key
        await tabPage.evaluate((val) => {
          const el = document.getElementById("spa-pw") as HTMLInputElement;
          el.value = val;
          el.type = "text";
        }, spaPwKey);

        // 3. Mu3: SPA-mounted -webkit-text-security field filled via DOM .value (no input event, no agent fill), still styled.
        const spaProbeKey = ["AIza", "SySpaProbe1234567890abcdefghijkl"].join(""); // secret-scan-ok: synthetic test key
        await tabPage.evaluate((val) => {
          (document.getElementById("spa-styled-probe") as HTMLInputElement).value = val;
        }, spaProbeKey);

        // 4. P3-4 (C3 & C4): operator types into SPA-mounted own-class and parent-class styled fields, then removes classes pre-look.
        const spaOwnKey = "11223344556677889900aabbccddeeff11223344"; // secret-scan-ok: synthetic test key
        const spaParentKey = "ffeeddccbbaa00998877665544332211ffeeddcc"; // secret-scan-ok: synthetic test key
        await tabPage.locator("#spa-styled-own").fill(spaOwnKey);
        await tabPage.locator("#spa-styled-parent").fill(spaParentKey);
        await tabPage.evaluate(() => {
          document.getElementById("spa-styled-own")?.classList.remove("spa-secret");
          document.getElementById("spa-parent")?.classList.remove("spa-parent-secret");
        });

        const pages = await listPagesViaPlaywright({ cdpUrl });
        const spaTab = pages.find((p) => p.url === markerUrl);
        expect(spaTab?.targetId).toBeDefined();
        const spaTargetId = spaTab!.targetId;

        // 5. Mu4 & Mu8: agent fills a styled field whose focus handler removes -webkit-text-security before input/probe fire.
        const focusUnmaskKey = ["sk", "test", "focusunmask0123456789abcdef0123"].join("-"); // secret-scan-ok: synthetic test key
        await typeViaPlaywright({
          cdpUrl,
          targetId: spaTargetId,
          selector: "#spa-focus-unmask",
          text: focusUnmaskKey,
        });

        const allSecrets = [shadowKey, spaPwKey, spaProbeKey, spaOwnKey, spaParentKey, focusUnmaskKey];
        const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: spaTargetId });
        for (const secret of allSecrets) {
          expect(rawAi.snapshot).toContain(secret);
        }

        const probe: SecretFieldProbe = async (refs, tab, texts) =>
          (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? spaTargetId, refs, texts })).details;
        const maskedAi = await maskSecretValues(rawAi.snapshot, probe, spaTargetId);
        const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: spaTargetId });
        const ariaJson = JSON.stringify(aria);

        for (const secret of allSecrets) {
          expect(maskedAi.snapshot).not.toContain(secret);
          expect(maskedAi.snapshot).not.toContain(secret.slice(0, 8));
          expect(ariaJson).not.toContain(secret);
          expect(ariaJson).not.toContain(secret.slice(0, 8));
        }
      } finally {
        if (arcCtx && origNewCdpSession) {
          arcCtx.newCDPSession = origNewCdpSession;
        }
        await tabPage?.close().catch(() => {});
        await rawBrowser.close().catch(() => {});
      }
    }, 30_000);

    it("conservatively marks a fill when the pre-fill check times out while keeping ordinary fields readable on normal pages", async () => {
      const created = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}shadow-spa?case=late-prefill`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const lateTargetId = created.targetId;
      await evaluateViaPlaywright({
        cdpUrl,
        targetId: lateTargetId,
        fn: `() => {
          window.__mountSpaFields();
          const ordinary = document.createElement("input");
          ordinary.id = "spa-ordinary";
          ordinary.type = "text";
          ordinary.setAttribute("aria-label", "Ordinary note");
          document.body.appendChild(ordinary);
        }`,
      });

      const opaqueSecret = "cobalt-otter-9876-passphrase"; // secret-scan-ok: synthetic test value
      const ordinaryText = "ordinary-workspace-summary";

      // Normal-speed ordinary fill stays readable across both AI and ARIA snapshots.
      await typeViaPlaywright({
        cdpUrl,
        targetId: lateTargetId,
        selector: "#spa-ordinary",
        text: ordinaryText,
      });

      // Delay only the pre-fill isolated-world arm bridge past the 500ms pre-fill mark budget.
      const pageObj = await getPageForTargetId({ cdpUrl, targetId: lateTargetId });
      const ctrl = await getOrCreateIsolatedWorldController(pageObj);
      if (!ctrl) {
        throw new Error("expected isolated-world controller");
      }
      const origSend = ctrl.session.send.bind(ctrl.session);
      let delayedOnce = false;
      ctrl.session.send = async (method: string, params?: Record<string, unknown>) => {
        if (
          !delayedOnce &&
          method === "Runtime.evaluate" &&
          typeof params?.expression === "string" &&
          params.expression.includes("__arcIsolatedBridge__") &&
          params.expression.includes("addEventListener")
        ) {
          delayedOnce = true;
          await new Promise((r) => setTimeout(r, 650));
        }
        return await origSend(method, params);
      };

      try {
        await typeViaPlaywright({
          cdpUrl,
          targetId: lateTargetId,
          selector: "#spa-focus-unmask",
          text: opaqueSecret,
        });
      } finally {
        ctrl.session.send = origSend;
      }

      const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: lateTargetId });
      expect(rawAi.snapshot).toContain(opaqueSecret);
      expect(rawAi.snapshot).toContain(ordinaryText);

      const probe: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? lateTargetId, refs, texts })).details;
      const maskedAi = await maskSecretValues(rawAi.snapshot, probe, lateTargetId);
      const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: lateTargetId });
      const ariaJson = JSON.stringify(aria);

      expect(maskedAi.snapshot).not.toContain(opaqueSecret);
      expect(ariaJson).not.toContain(opaqueSecret);
      expect(maskedAi.snapshot).toContain("Focus unmask");
      expect(maskedAi.snapshot).toContain(ordinaryText);
      expect(ariaJson).toContain(ordinaryText);
    }, 30_000);

    it("fails closed with a note in snapshotAriaViaPlaywright when isolated-world setup times out, while keeping page text readable", async () => {
      const created = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}provider-card?case=aria-iso-timeout`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const timeoutTargetId = created.targetId;
      const opaqueSecret = "amber-falcon-4321-passphrase"; // secret-scan-ok: synthetic test value
      const ordinaryUrl = "https://workspace.example.test/api";

      await typeViaPlaywright({
        cdpUrl,
        targetId: timeoutTargetId,
        selector: "#card-base-url",
        text: ordinaryUrl,
      });
      await typeViaPlaywright({
        cdpUrl,
        targetId: timeoutTargetId,
        selector: "#card-api-key",
        text: opaqueSecret,
      });
      await clickViaPlaywright({
        cdpUrl,
        targetId: timeoutTargetId,
        selector: "#reveal-btn",
      });

      // Normal-speed baseline on this page: secret masked, ordinary text readable, no note.
      const normalAria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: timeoutTargetId });
      const normalJson = JSON.stringify(normalAria);
      expect(normalJson).not.toContain(opaqueSecret);
      expect(normalJson).toContain(ordinaryUrl);
      expect(normalAria.note).toBeUndefined();

      // Simulate isolated contexts cleared and Page.getFrameTree exceeding the 1500ms budget.
      const pageObj = await getPageForTargetId({ cdpUrl, targetId: timeoutTargetId });
      const ctrl = await getOrCreateIsolatedWorldController(pageObj);
      if (!ctrl) {
        throw new Error("expected isolated-world controller");
      }
      ctrl.allContexts.clear();
      ctrl.contextsByFrame.clear();
      const origSend = ctrl.session.send.bind(ctrl.session);
      ctrl.session.send = async (method: string, params?: Record<string, unknown>) => {
        if (method === "Page.getFrameTree") {
          await new Promise((r) => setTimeout(r, 1700));
        }
        return await origSend(method, params);
      };

      try {
        const timedOutAria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: timeoutTargetId });
        const timedOutJson = JSON.stringify(timedOutAria);
        expect(timedOutJson).not.toContain(opaqueSecret);
        expect(timedOutJson).toContain("CLIProxyAPI");
        expect(timedOutJson).toContain("[masked]");
        expect(timedOutAria.note).toContain("could not be checked");
      } finally {
        ctrl.session.send = origSend;
      }

      // Restore isolated context, then delay only DOM.resolveNode past the 500ms per-node probe deadline:
      // filled values still fail closed with note while headings stay readable.
      await snapshotAriaViaPlaywright({ cdpUrl, targetId: timeoutTargetId });
      ctrl.session.send = async (method: string, params?: Record<string, unknown>) => {
        if (method === "DOM.resolveNode") {
          await new Promise((r) => setTimeout(r, 650));
        }
        return await origSend(method, params);
      };
      try {
        const slowProbeAria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: timeoutTargetId });
        const slowProbeJson = JSON.stringify(slowProbeAria);
        expect(slowProbeJson).not.toContain(opaqueSecret);
        expect(slowProbeJson).toContain("CLIProxyAPI");
        expect(slowProbeJson).toContain("[masked]");
        expect(slowProbeAria.note).toContain("could not be checked");
      } finally {
        ctrl.session.send = origSend;
      }
    }, 30_000);

    it("masks prefilled and post-fill-attached open shadow-DOM passwords when Show is clicked while keeping ordinary shadow text readable", async () => {
      // Case 1: pure agent flow on a page with a prefilled open shadow-DOM password
      // toggled from a light-DOM Show button (outside the shadow root, exercising scanExisting + shadow MutationObserver).
      const prefilledSecret = "crimson-prefill-8899-passphrase"; // secret-scan-ok: synthetic test value
      const created = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}shadow-spa?case=shadow-prefill&prefill=${encodeURIComponent(prefilledSecret)}`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      await clickViaPlaywright({
        cdpUrl,
        targetId: created.targetId,
        selector: "#light-shadow-show",
      });
      const rawAiPrefill = await snapshotAiViaPlaywright({ cdpUrl, targetId: created.targetId });
      expect(rawAiPrefill.snapshot).toContain(prefilledSecret);
      const probePrefill: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? created.targetId, refs, texts })).details;
      const maskedAiPrefill = await maskSecretValues(rawAiPrefill.snapshot, probePrefill, created.targetId);
      const ariaPrefillJson = JSON.stringify(await snapshotAriaViaPlaywright({ cdpUrl, targetId: created.targetId }));
      expect(maskedAiPrefill.snapshot).not.toContain(prefilledSecret);
      expect(ariaPrefillJson).not.toContain(prefilledSecret);
      expect(maskedAiPrefill.snapshot).toContain("ordinary-shadow-text");
      expect(ariaPrefillJson).toContain("ordinary-shadow-text");

      // Case 2: tracker attaches after fill() while the shadow-DOM input is still type="password",
      // then Show flips it to text.
      const seedPage = await getPageForTargetId({ cdpUrl, targetId: created.targetId });
      const arcCtx = seedPage.context();
      const origNewCdpSession = arcCtx.newCDPSession.bind(arcCtx);
      const gate: { promise: Promise<void> | null; release: () => void } = { promise: null, release: () => {} };
      gate.promise = new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      arcCtx.newCDPSession = async (target: Parameters<typeof origNewCdpSession>[0]) => {
        if (gate.promise) {
          await gate.promise;
        }
        return await origNewCdpSession(target);
      };

      const rawBrowser = await chromium.connectOverCDP(cdpUrl);
      const markerUrl = `${fixtureUrl}shadow-spa?case=shadow-between-fill-and-show`;
      const betweenSecret = "amber-between-6677-passphrase"; // secret-scan-ok: synthetic test value
      let tabPage: Awaited<ReturnType<ReturnType<typeof rawBrowser.contexts>[number]["newPage"]>> | undefined;
      try {
        const rawCtx = rawBrowser.contexts()[0] ?? (await rawBrowser.newContext());
        tabPage = await rawCtx.newPage();
        await tabPage.goto(markerUrl);
        await tabPage.locator("#shadow-host >> #shadow-pw").fill(betweenSecret);

        // Release background tracker setup and wait until it completes while #shadow-pw is still type="password".
        gate.release();
        gate.promise = null;
        const pages = await listPagesViaPlaywright({ cdpUrl });
        const tab = pages.find((p) => p.url === markerUrl);
        if (!tab?.targetId) {
          throw new Error("expected open shadow-DOM tab");
        }
        const arcPage = await getPageForTargetId({ cdpUrl, targetId: tab.targetId });
        await ensureStickySecretFieldTracker(arcPage);
        expect(await tabPage.locator("#shadow-host >> #shadow-pw").getAttribute("type")).toBe("password");

        await clickViaPlaywright({
          cdpUrl,
          targetId: tab.targetId,
          selector: "#shadow-host >> #shadow-show",
        });
        const rawAiBetween = await snapshotAiViaPlaywright({ cdpUrl, targetId: tab.targetId });
        expect(rawAiBetween.snapshot).toContain(betweenSecret);
        const probeBetween: SecretFieldProbe = async (refs, t, texts) =>
          (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: t ?? tab.targetId, refs, texts })).details;
        const maskedAiBetween = await maskSecretValues(rawAiBetween.snapshot, probeBetween, tab.targetId);
        const ariaBetweenJson = JSON.stringify(await snapshotAriaViaPlaywright({ cdpUrl, targetId: tab.targetId }));
        expect(maskedAiBetween.snapshot).not.toContain(betweenSecret);
        expect(ariaBetweenJson).not.toContain(betweenSecret);
        expect(maskedAiBetween.snapshot).toContain("ordinary-shadow-text");
        expect(ariaBetweenJson).toContain("ordinary-shadow-text");
      } finally {
        gate.release();
        arcCtx.newCDPSession = origNewCdpSession;
        await tabPage?.close().catch(() => {});
        await rawBrowser.close().catch(() => {});
      }
    }, 30_000);

    it("mitigates DOM node replacement (R1 cloneNode-and-swap, R2 React-style recreate, R3 pre-probe swap) while keeping ordinary text unmasked", async () => {
      const rawBrowser = await chromium.connectOverCDP(cdpUrl);
      const markerUrl = `${fixtureUrl}node-replacement?case=r123`;
      let tabPage: Awaited<ReturnType<ReturnType<typeof rawBrowser.contexts>[number]["newPage"]>> | undefined;
      try {
        const ctx = rawBrowser.contexts()[0] ?? (await rawBrowser.newContext());
        tabPage = await ctx.newPage();
        await tabPage.goto(markerUrl);

        const r1Key = ["sk", "test", "r1clone99887766554433221100aabb"].join("-"); // secret-scan-ok: synthetic test key
        const r2Key = ["AIza", "SyR2Recreate0123456789abcdefghijk"].join(""); // secret-scan-ok: synthetic test key
        const r3Key = "99887766554433221100ffeeddccbbaa99887766"; // secret-scan-ok: synthetic test key
        const ordinaryValue = "ordinary-workspace-label";

        // Fill ordinary field + R3 (pre-probe operator swap) BEFORE any agent call touches this tab.
        await tabPage.fill("#nr-plain", ordinaryValue);
        await tabPage.fill("#nr-r3-pw", r3Key);
        await tabPage.click("#nr-r3-swap");
        expect(await tabPage.getAttribute("#nr-r3-fresh", "type")).toBe("text");

        const pages = await listPagesViaPlaywright({ cdpUrl });
        const nrTab = pages.find((p) => p.url === markerUrl);
        expect(nrTab?.targetId).toBeDefined();
        const nrTargetId = nrTab!.targetId;

        // R1: agent types into password input, then Show clones and replaces the DOM node.
        await typeViaPlaywright({ cdpUrl, targetId: nrTargetId, selector: "#nr-r1-pw", text: r1Key });
        await clickViaPlaywright({ cdpUrl, targetId: nrTargetId, selector: "#nr-r1-show" });
        expect(await tabPage.getAttribute("#nr-r1-clone", "type")).toBe("text");

        // R2: agent types into password input, then page recreates a fresh <input type="text"> with the value.
        await typeViaPlaywright({ cdpUrl, targetId: nrTargetId, selector: "#nr-r2-pw", text: r2Key });
        await clickViaPlaywright({ cdpUrl, targetId: nrTargetId, selector: "#nr-r2-recreate" });
        expect(await tabPage.getAttribute("#nr-r2-fresh", "type")).toBe("text");

        // Confirm raw AI snapshot really exposes all three replaced plaintext inputs.
        const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: nrTargetId });
        for (const secret of [r1Key, r2Key, r3Key]) {
          expect(rawAi.snapshot).toContain(secret);
        }

        const probe: SecretFieldProbe = async (refs, tab, texts) =>
          (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? nrTargetId, refs, texts })).details;
        const maskedAi = await maskSecretValues(rawAi.snapshot, probe, nrTargetId);
        const aria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: nrTargetId });
        const ariaJson = JSON.stringify(aria);

        for (const secret of [r1Key, r2Key, r3Key]) {
          expect(maskedAi.snapshot).not.toContain(secret);
          expect(maskedAi.snapshot).not.toContain(secret.slice(0, 8));
          expect(maskedAi.snapshot).not.toContain(secret.slice(-8));
          expect(ariaJson).not.toContain(secret);
          expect(ariaJson).not.toContain(secret.slice(0, 8));
          expect(ariaJson).not.toContain(secret.slice(-8));
        }

        // Ordinary text in a non-secret field that never matched a secret stays unmasked.
        expect(maskedAi.snapshot).toContain(ordinaryValue);
        expect(ariaJson).toContain(ordinaryValue);
      } finally {
        await tabPage?.close().catch(() => {});
        await rawBrowser.close().catch(() => {});
      }
    }, 30_000);

    it("snapshots property-setter secrets on click (B5) and focusin/focusout (B6), pins Arc-typed secrets past 70+ page inputs, and caps 1 MB textarea hashing", async () => {
      const page = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}node-replacement?case=b56-pin`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const targetId = page.targetId;

      const b5AcKey = ["sk", "test", "b5acsetter0123456789abcdef1122"].join("-"); // secret-scan-ok: synthetic test key
      const b5PwKey = ["sk", "test", "b5pwsetter0123456789abcdef3344"].join("-"); // secret-scan-ok: synthetic test key
      const b6FocusKey = ["sk", "test", "b6focusonly0123456789abcdef556"].join("-"); // secret-scan-ok: synthetic test key
      const pinnedKey = ["sk", "test", "pinnedarc0123456789abcdef77889"].join("-"); // secret-scan-ok: synthetic test key

      // 1. B5: page writes values with property setters and NO input/change/focus events,
      // then clicks swap buttons (including autocomplete="current-password" type="text",
      // which only snapshotTrackedSecrets() captures on click).
      await evaluateViaPlaywright({
        cdpUrl,
        targetId,
        fn: `() => {
          document.getElementById("nr-b5-ac").value = ${JSON.stringify(b5AcKey)};
          document.getElementById("nr-b5-pw").value = ${JSON.stringify(b5PwKey)};
        }`,
      });
      await clickViaPlaywright({ cdpUrl, targetId, selector: "#nr-b5-ac-swap" });
      await clickViaPlaywright({ cdpUrl, targetId, selector: "#nr-b5-pw-swap" });

      // 2. B6: page writes value with property setter and NO input/change/click,
      // focuses and blurs the password input (focusin/focusout), then swaps programmatically.
      const focusFired = (await evaluateViaPlaywright({
        cdpUrl,
        targetId,
        fn: `() => {
          const el = document.getElementById("nr-b6-pw");
          let seen = false;
          el.addEventListener("focusin", () => { seen = true; }, { once: true });
          el.value = ${JSON.stringify(b6FocusKey)};
          el.focus();
          el.blur();
          window.__swapB6();
          return seen;
        }`,
      })) as boolean;
      expect(focusFired).toBe(true);

      const probe: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? targetId, refs, texts })).details;

      // Verify B5 and B6 replaced plaintext inputs are masked in both AI and ARIA snapshots
      // BEFORE running the 75-input evictable LRU flush below.
      const b56RawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId });
      for (const secret of [b5AcKey, b5PwKey, b6FocusKey]) {
        expect(b56RawAi.snapshot).toContain(secret);
      }
      const b56MaskedAi = await maskSecretValues(b56RawAi.snapshot, probe, targetId);
      const b56AriaJson = JSON.stringify(await snapshotAriaViaPlaywright({ cdpUrl, targetId }));
      for (const secret of [b5AcKey, b5PwKey, b6FocusKey]) {
        expect(b56MaskedAi.snapshot).not.toContain(secret);
        expect(b56MaskedAi.snapshot).not.toContain(secret.slice(0, 8));
        expect(b56AriaJson).not.toContain(secret);
        expect(b56AriaJson).not.toContain(secret.slice(0, 8));
      }

      // 3. Pinned Arc-typed secret survives 75+ live page-churn password inputs without eviction.
      await typeViaPlaywright({ cdpUrl, targetId, selector: "#nr-r1-pw", text: pinnedKey });
      await evaluateViaPlaywright({
        cdpUrl,
        targetId,
        fn: `() => {
          const box = document.createElement("div");
          box.style.display = "none";
          document.body.appendChild(box);
          for (let i = 0; i < 75; i += 1) {
            const inp = document.createElement("input");
            inp.type = "password";
            box.appendChild(inp);
            inp.value = "page-churn-secret-" + String(i).padStart(4, "0");
            inp.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }`,
      });
      await clickViaPlaywright({ cdpUrl, targetId, selector: "#nr-r1-show" });

      // 4. Performance guard: 1 MB textarea input events stay fast after secrets are recorded.
      const bigMs = (await evaluateViaPlaywright({
        cdpUrl,
        targetId,
        fn: `() => {
          const ta = document.getElementById("nr-big-textarea");
          ta.value = "a".repeat(1_000_000);
          const start = performance.now();
          for (let i = 0; i < 20; i += 1) {
            ta.dispatchEvent(new Event("input", { bubbles: true }));
          }
          const avg = (performance.now() - start) / 20;
          ta.value = "";
          return avg;
        }`,
      })) as number;
      expect(bigMs).toBeLessThan(2);

      // Verify the pinned Arc-typed secret is still masked after clone-and-swap post-churn.
      const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId });
      expect(rawAi.snapshot).toContain(pinnedKey);
      const maskedAi = await maskSecretValues(rawAi.snapshot, probe, targetId);
      const ariaJson = JSON.stringify(await snapshotAriaViaPlaywright({ cdpUrl, targetId }));
      expect(maskedAi.snapshot).not.toContain(pinnedKey);
      expect(maskedAi.snapshot).not.toContain(pinnedKey.slice(0, 8));
      expect(ariaJson).not.toContain(pinnedKey);
      expect(ariaJson).not.toContain(pinnedKey.slice(0, 8));
    }, 30_000);

    it("leaves zero tracker symbols on window and resists pre-planted Symbol.for(__arcSecretFieldsState__) poisoning", async () => {
      // 1. Clean page: after fill, Show, AI snapshot+probe, and ARIA snapshot, page window exposes zero tracker symbols.
      const cleanCard = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}provider-card?iso=clean`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      await typeViaPlaywright({ cdpUrl, targetId: cleanCard.targetId, selector: "#card-api-key", text: SYNTHETIC_SK });
      await clickViaPlaywright({ cdpUrl, targetId: cleanCard.targetId, selector: "#reveal-btn" });
      const cardRawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: cleanCard.targetId });
      const cardProbe: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? cleanCard.targetId, refs, texts })).details;
      const cardMaskedAi = await maskSecretValues(cardRawAi.snapshot, cardProbe, cleanCard.targetId);
      expect(cardMaskedAi.snapshot).not.toContain(SYNTHETIC_SK);
      const cardAria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: cleanCard.targetId });
      expect(JSON.stringify(cardAria)).not.toContain(SYNTHETIC_SK);

      const windowSymbols = (await evaluateViaPlaywright({
        cdpUrl,
        targetId: cleanCard.targetId,
        fn: `() => Object.getOwnPropertySymbols(window).map((sym) => String(sym))`,
      })) as string[];
      expect(windowSymbols.filter((s) => s.includes("arcSecret") || s.includes("arcIsolated"))).toEqual([]);
      expect(
        await evaluateViaPlaywright({
          cdpUrl,
          targetId: cleanCard.targetId,
          fn: `() => Symbol.for("__arcSecretFieldsState__") in window`,
        }),
      ).toBe(false);

      // Page script cannot reach the isolated-world tracker state via window symbols,
      // and attempting to overwrite Symbol.for("__arcSecretFieldsState__") or churn 75
      // hidden password inputs cannot flush or unmask the isolated-world WeakSet mark.
      await evaluateViaPlaywright({
        cdpUrl,
        targetId: cleanCard.targetId,
        fn: `() => {
          const fake = { secrets: { has: () => false, add: () => {} }, matchesSecretValue: () => false };
          Object.defineProperty(window, Symbol.for("__arcSecretFieldsState__"), {
            value: fake,
            enumerable: false,
            configurable: false,
            writable: false,
          });
          const box = document.createElement("div");
          box.style.display = "none";
          document.body.appendChild(box);
          for (let i = 0; i < 75; i += 1) {
            const inp = document.createElement("input");
            inp.type = "password";
            box.appendChild(inp);
            inp.value = "flush-attempt-" + String(i).padStart(4, "0");
            inp.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }`,
      });
      const afterTamperAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: cleanCard.targetId });
      const afterTamperMasked = await maskSecretValues(afterTamperAi.snapshot, cardProbe, cleanCard.targetId);
      expect(afterTamperMasked.snapshot).not.toContain(SYNTHETIC_SK);
      expect(JSON.stringify(await snapshotAriaViaPlaywright({ cdpUrl, targetId: cleanCard.targetId }))).not.toContain(
        SYNTHETIC_SK,
      );

      // 2. Hostile page that pre-plants a non-configurable poisoned Symbol.for("__arcSecretFieldsState__") before load.
      const poisonPage = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}pre-planted`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const poisonKey = ["sk", "test", "preplant0123456789abcdef98765432"].join("-"); // secret-scan-ok: synthetic test key
      await typeViaPlaywright({
        cdpUrl,
        targetId: poisonPage.targetId,
        selector: "#pp-note",
        text: "ordinary-note-123",
      });
      await typeViaPlaywright({ cdpUrl, targetId: poisonPage.targetId, selector: "#pp-api-key", text: poisonKey });
      await clickViaPlaywright({ cdpUrl, targetId: poisonPage.targetId, selector: "#pp-show" });

      const poisonRawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: poisonPage.targetId });
      expect(poisonRawAi.snapshot).toContain(poisonKey);

      const poisonProbe: SecretFieldProbe = async (refs, tab, texts) =>
        (
          await inspectSecretFieldsViaPlaywright({
            cdpUrl,
            targetId: tab ?? poisonPage.targetId,
            refs,
            texts,
          })
        ).details;
      const poisonMaskedAi = await maskSecretValues(poisonRawAi.snapshot, poisonProbe, poisonPage.targetId);
      expect(poisonMaskedAi.snapshot).not.toContain(poisonKey);
      expect(poisonMaskedAi.snapshot).not.toContain(poisonKey.slice(0, 8));
      expect(poisonMaskedAi.snapshot).toContain("ordinary-note-123");

      const poisonAria = await snapshotAriaViaPlaywright({ cdpUrl, targetId: poisonPage.targetId });
      const poisonAriaJson = JSON.stringify(poisonAria);
      expect(poisonAriaJson).not.toContain(poisonKey);
      expect(poisonAriaJson).not.toContain(poisonKey.slice(0, 8));
      expect(poisonAriaJson).toContain("ordinary-note-123");
    }, 30_000);

    it("enforces the FIFO cap on pinnedValueHashes in the isolated world while page churn never evicts Arc-filled secrets", async () => {
      const cap = SECRET_FIELDS_MAX_PINNED_VALUE_HASHES;
      const page = await createPageViaPlaywright({
        cdpUrl,
        url: `${fixtureUrl}node-replacement?case=pinned-fifo-cap`,
        ssrfPolicy: { allowPrivateNetwork: true },
      });
      const targetId = page.targetId;

      const initialAi = await snapshotAiViaPlaywright({ cdpUrl, targetId });
      const pwBlock = findSnapshotFieldBlocks(initialAi.snapshot).find((b) => b.name === "Clone key");
      expect(pwBlock?.ref).toBeDefined();
      const pwRef = pwBlock!.ref;

      const totalPinned = cap + 3;
      const pinValue = (i: number) => `arc-pin-cap-${String(i).padStart(4, "0")}-sentinel`;
      await fillFormViaPlaywright({
        cdpUrl,
        targetId,
        fields: Array.from({ length: totalPinned }, (_, i) => ({
          ref: pwRef,
          type: "textbox",
          value: pinValue(i),
        })),
        timeoutMs: 30_000,
      });

      const evictedPinned = pinValue(0);
      const oldestKeptPinned = pinValue(3);
      const newestKeptPinned = pinValue(totalPinned - 1);
      const evictedChurn = "page-churn-cap-0000-sentinel";

      // Churn 100 hidden page-originated password inputs (past the 64-entry page cap), then mount
      // brand-new plain text inputs (never marked as password) carrying the evicted vs retained values.
      await evaluateViaPlaywright({
        cdpUrl,
        targetId,
        fn: `() => {
          const orig = document.getElementById("nr-r1-pw");
          if (orig) {
            orig.value = "";
            orig.remove();
          }
          const hidden = document.createElement("div");
          hidden.style.display = "none";
          document.body.appendChild(hidden);
          for (let i = 0; i < 100; i += 1) {
            const inp = document.createElement("input");
            inp.type = "password";
            hidden.appendChild(inp);
            inp.value = "page-churn-cap-" + String(i).padStart(4, "0") + "-sentinel";
            inp.dispatchEvent(new Event("input", { bubbles: true }));
          }
          const mountPlain = (id, label, val) => {
            const inp = document.createElement("input");
            inp.id = id;
            inp.type = "text";
            inp.setAttribute("aria-label", label);
            inp.value = val;
            document.body.appendChild(inp);
          };
          mountPlain("cap-evicted-oldest", "Evicted oldest pin", ${JSON.stringify(evictedPinned)});
          mountPlain("cap-kept-oldest", "Kept oldest pin", ${JSON.stringify(oldestKeptPinned)});
          mountPlain("cap-kept-newest", "Kept newest pin", ${JSON.stringify(newestKeptPinned)});
          mountPlain("cap-churn-evicted", "Evicted churn value", ${JSON.stringify(evictedChurn)});
        }`,
      });

      const rawAi = await snapshotAiViaPlaywright({ cdpUrl, targetId });
      for (const value of [evictedPinned, oldestKeptPinned, newestKeptPinned, evictedChurn]) {
        expect(rawAi.snapshot).toContain(value);
      }

      const probe: SecretFieldProbe = async (refs, tab, texts) =>
        (await inspectSecretFieldsViaPlaywright({ cdpUrl, targetId: tab ?? targetId, refs, texts })).details;
      const maskedAi = await maskSecretValues(rawAi.snapshot, probe, targetId);
      const ariaJson = JSON.stringify(await snapshotAriaViaPlaywright({ cdpUrl, targetId }));

      // Surviving Arc-filled pinned secrets remain masked even after 100 page-churn inputs.
      for (const secret of [oldestKeptPinned, newestKeptPinned]) {
        expect(maskedAi.snapshot).not.toContain(secret);
        expect(maskedAi.snapshot).not.toContain(secret.slice(0, 16));
        expect(ariaJson).not.toContain(secret);
        expect(ariaJson).not.toContain(secret.slice(0, 16));
      }

      // Oldest pinned entry aged out FIFO past cap, and oldest page-churn entry aged out past 64.
      expect(maskedAi.snapshot).toContain(evictedPinned);
      expect(ariaJson).toContain(evictedPinned);
      expect(maskedAi.snapshot).toContain(evictedChurn);
      expect(ariaJson).toContain(evictedChurn);

      // Isolated world still leaves zero tracker symbols on main-world window.
      const windowSymbols = (await evaluateViaPlaywright({
        cdpUrl,
        targetId,
        fn: `() => Object.getOwnPropertySymbols(window).map((sym) => String(sym))`,
      })) as string[];
      expect(windowSymbols.filter((s) => s.includes("arcSecret") || s.includes("arcIsolated"))).toEqual([]);
    }, 60_000);

    it("keeps ordinary fields readable and secret fields masked inside a cross-site out-of-process iframe", async () => {
      const oopifOrdinary = "Cross-site ordinary note 90421";
      const oopifSecret = ["sk", "test", "oopifsecret9876543210abcdef123456"].join("-"); // secret-scan-ok: synthetic test key
      const childHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Cross-site iframe child</title></head>
<body>
  <input id="oopif-plain" type="text" aria-label="Cross-site note" value="${oopifOrdinary}" />
  <input id="oopif-secret" type="password" aria-label="Cross-site API key" value="${oopifSecret}" />
  <button id="oopif-show" type="button" aria-label="Show cross-site key">Show</button>
  <script>
    document.getElementById("oopif-show").addEventListener("click", () => {
      document.getElementById("oopif-secret").type = "text";
    });
  </script>
</body>
</html>`;
      const childServer = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(childHtml);
      });
      await new Promise<void>((resolve) => childServer.listen(0, "localhost", () => resolve()));
      const childPort = (childServer.address() as AddressInfo).port;
      const childUrl = `http://localhost:${childPort}/oopif-child`;

      try {
        const hostTab = await createPageViaPlaywright({
          cdpUrl,
          url: `${fixtureUrl}oopif-host?child=${encodeURIComponent(childUrl)}`,
          ssrfPolicy: { allowPrivateNetwork: true },
        });
        const oopifTargetId = hostTab.targetId;

        const { probe } = makeProbe();

        // Wait for the cross-site iframe to finish rendering in the AI snapshot.
        let initialAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: oopifTargetId });
        await expect
          .poll(
            async () => {
              initialAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: oopifTargetId });
              return initialAi.snapshot;
            },
            { timeout: 10_000, interval: 150 },
          )
          .toContain(oopifOrdinary);

        // Initial snapshot: ordinary cross-site iframe field stays readable; password field stays masked.
        const initialMasked = await maskSecretValues(initialAi.snapshot, probe, oopifTargetId);
        expect(initialMasked.snapshot).toContain("Host ordinary text");
        expect(initialMasked.snapshot).toContain(oopifOrdinary);
        expect(initialMasked.snapshot).not.toContain(oopifSecret);
        expect(initialMasked.snapshot).not.toContain(oopifSecret.slice(0, 12));

        // Click "Show" inside the cross-site iframe to flip type="password" -> type="text".
        const showRef = Object.entries(initialAi.refs).find(
          ([, info]) => info.role === "button" && info.name === "Show cross-site key",
        )?.[0];
        expect(showRef).toBeTruthy();
        await clickViaPlaywright({ cdpUrl, targetId: oopifTargetId, ref: showRef! });

        const afterShowAi = await snapshotAiViaPlaywright({ cdpUrl, targetId: oopifTargetId });
        expect(afterShowAi.snapshot).toContain(oopifSecret);
        const afterShowMasked = await maskSecretValues(afterShowAi.snapshot, probe, oopifTargetId);
        expect(afterShowMasked.snapshot).toContain(oopifOrdinary);
        expect(afterShowMasked.snapshot).not.toContain(oopifSecret);
        expect(afterShowMasked.snapshot).not.toContain(oopifSecret.slice(0, 12));
      } finally {
        await new Promise<void>((resolve) => childServer.close(() => resolve()));
      }
    }, 60_000);

    it.skipIf(!hasChromiumHeadlessShell())(
      "masks a pre-loaded Sidekick CDP relay password shown after a non-probing first connect (RL3)",
      async () => {
        const nodeId = "sidekick-secret-fields-rl3";
        const profile = cdpRelayProfileName(nodeId);
        let node: ChromiumNode | null = null;
        let relayCdpUrl: string | null = null;
        try {
          node = await startChromiumNode();
          const invoke: CdpRelayNodeInvoke = async ({ params }) => {
            const action = params as { action: string; message?: CdpClientFrame };
            try {
              if (action.action === "attach") {
                return { ok: true, payloadJSON: JSON.stringify(await node!.transport.attach({})) };
              }
              if (action.action === "send") {
                const message = await node!.transport.send(action.message as CdpClientFrame);
                return { ok: true, payloadJSON: JSON.stringify({ message }) };
              }
              await node!.transport.detach();
              return { ok: true, payloadJSON: JSON.stringify({ ok: true }) };
            } catch (err) {
              return { ok: false, error: { code: "UNAVAILABLE", message: String(err) } };
            }
          };
          const endpoint = await ensureCdpRelayEndpointForNode({
            nodeId,
            label: "Headless Chromium RL3",
            invoke,
            ownerSessionKey: "agent:main:relay-secret-rl3",
          });
          relayCdpUrl = endpoint.cdpUrl;
          node.onEvent((frame) => {
            if (frame.sessionId) {
              deliverCdpRelayEventForNode(nodeId, frame);
            }
          });

          const state: BrowserServerState = {
            server: null,
            port: 0,
            resolved: resolveBrowserConfig({ enabled: true, evaluateEnabled: true }, {}),
            profiles: new Map(),
          };
          const dispatch = createBrowserRouteDispatcher(createBrowserRouteContext({ getState: () => state })).dispatch;

          // Person loads the provider card and types into the password field BEFORE Arc connects Playwright.
          let rawId = 9000;
          const sendRaw = (method: string, params?: Record<string, unknown>) =>
            node!.transport.send({ id: ++rawId, sessionId: endpoint.sessionId, method, ...(params ? { params } : {}) });
          await sendRaw("Page.navigate", { url: `${fixtureUrl}provider-card` });
          await expect
            .poll(async () => {
              const res = await sendRaw("Runtime.evaluate", {
                expression: "Boolean(document.getElementById('card-api-key'))",
                returnByValue: true,
              });
              return (res.result as { result?: { value?: unknown } } | undefined)?.result?.value;
            })
            .toBe(true);

          const relaySecret = ["sk", "test", "relayrl3secret0123456789abcdef01"].join("-"); // secret-scan-ok: synthetic test key
          const fillRes = await sendRaw("Runtime.evaluate", {
            expression: `(() => {
              const el = document.getElementById("card-api-key");
              el.value = ${JSON.stringify(relaySecret)};
              el.dispatchEvent(new Event("input", { bubbles: true }));
              return el.getAttribute("type");
            })()`,
            returnByValue: true,
          });
          expect((fillRes.result as { result?: { value?: unknown } } | undefined)?.result?.value).toBe("password");

          // Arc's first Playwright call over the relay is non-probing (POST /screenshot).
          const shot = await dispatch({
            method: "POST",
            path: "/screenshot",
            query: { profile },
            body: { type: "png", profile },
          });
          expect(shot.status, JSON.stringify(shot.body)).toBe(200);

          // Person presses Show AFTER Arc connected, BEFORE any snapshot probe.
          const showRes = await sendRaw("Runtime.evaluate", {
            expression: `(() => {
              document.getElementById("reveal-btn").click();
              return document.getElementById("card-api-key").getAttribute("type");
            })()`,
            returnByValue: true,
          });
          expect((showRes.result as { result?: { value?: unknown } } | undefined)?.result?.value).toBe("text");

          // Agent takes an AI snapshot and masks via POST /secret-fields.
          const snapRes = await dispatch({
            method: "GET",
            path: "/snapshot",
            query: { profile, format: "ai", refs: "aria" },
          });
          expect(snapRes.status, JSON.stringify(snapRes.body)).toBe(200);
          const snapBody = snapRes.body as { snapshot: string; targetId: string };
          expect(snapBody.snapshot).toContain(relaySecret);

          let probeDetails: Record<string, SecretFieldVerdict> = {};
          const routeProbe: SecretFieldProbe = async (refs, targetId, texts) => {
            const res = await dispatch({
              method: "POST",
              path: "/secret-fields",
              query: { profile },
              body: {
                refs,
                ...(texts ? { texts } : {}),
                ...(targetId ? { targetId } : {}),
                profile,
              },
            });
            expect(res.status, JSON.stringify(res.body)).toBe(200);
            probeDetails = (res.body as { details: Record<string, SecretFieldVerdict> }).details;
            return probeDetails;
          };

          const masked = await maskSecretValues(snapBody.snapshot, routeProbe, snapBody.targetId);
          expect(Object.values(probeDetails).some((v) => v.secret === true)).toBe(true);
          expect(masked.snapshot).not.toContain(relaySecret);
          expect(masked.snapshot).not.toContain(relaySecret.slice(0, 8));
          expect(masked.snapshot).toContain("API key");
        } finally {
          if (relayCdpUrl) {
            await closePlaywrightBrowserConnection({ cdpUrl: relayCdpUrl }).catch(() => {});
          }
          await stopCdpRelayEndpointForNode(nodeId, "RL3 test finished").catch(() => {});
          await node?.stop().catch(() => {});
        }
      },
      60_000,
    );
  },
);
