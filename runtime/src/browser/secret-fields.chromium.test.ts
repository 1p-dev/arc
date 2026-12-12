import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveChromiumHeadlessShell } from "./cdp-relay/cdp-relay.test-harness.js";
import { buildLocateCandidates } from "./locate/candidates.js";
import { actedLine, stoppedLine } from "./locate/decide.js";
import { closePlaywrightBrowserConnection, createPageViaPlaywright } from "./pw-session.js";
import { coverViaPlaywright } from "./pw-tools-core.cover.js";
import { typeViaPlaywright } from "./pw-tools-core.interactions.js";
import { inspectSecretFieldsViaPlaywright } from "./pw-tools-core.secret-fields.js";
import { snapshotAiViaPlaywright, snapshotAriaViaPlaywright } from "./pw-tools-core.snapshot.js";
import { maskSecretValues, type SecretFieldProbe } from "./secret-fields.js";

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
      fixture = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(FIXTURE_HTML);
      });
      await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", () => resolve()));
      fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/`;

      userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-secret-fields-"));
      const isHeadlessShell = /headless[_-]shell/i.test(BROWSER_EXECUTABLE!);
      chromeProc = spawn(
        BROWSER_EXECUTABLE!,
        [
          ...(isHeadlessShell ? [] : ["--headless=new"]),
          "--remote-debugging-port=0",
          `--user-data-dir=${userDataDir}`,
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

        // 1. Raw AI snapshot from real Playwright really DOES emit block form for #api-key (confirming reproduction!).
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
      const { evaluateViaPlaywright } = await import("./pw-tools-core.interactions.js");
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
  },
);
