import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveChromiumHeadlessShell } from "./cdp-relay/cdp-relay.test-harness.js";
import { DEFAULT_UPLOAD_DIR } from "./paths.js";
import { closePlaywrightBrowserConnection, createPageViaPlaywright, getPageForTargetId } from "./pw-session.js";
import { armFileUploadViaPlaywright } from "./pw-tools-core.downloads.js";
import { clickViaPlaywright, setInputFilesViaPlaywright } from "./pw-tools-core.interactions.js";

/**
 * The upload action through real headless Chromium and Playwright over CDP, on a page shaped
 * like Arc's composer: a hidden file input, a paperclip that opens a menu (not a chooser), and
 * a menu item that clicks the input. A second hidden input keeps its `value` after `change`,
 * as many pages do, so a duplicate `change` shows up as a second attachment.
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
<head><meta charset="utf-8"><title>Upload fixture</title></head>
<body>
  <button id="clip" aria-label="Attach">Attach</button>
  <div id="menu" hidden>
    <button id="files-item">Files</button>
    <button id="keep-item">Keep</button>
  </div>
  <input id="composer" type="file" multiple class="hidden" style="display:none" data-composer-input="files">
  <input id="keep" type="file" multiple style="display:none">
  <iframe id="framed" srcdoc="<input id='myfile' type='file'><script>document.getElementById('myfile').addEventListener('change', (e) => { window.framedFiles = Array.from(e.target.files).map((f) => f.name); });</script>"></iframe>
  <script>
    window.attached = [];
    window.changes = { composer: 0, keep: 0 };
    document.getElementById("clip").addEventListener("click", () => {
      document.getElementById("menu").hidden = false;
    });
    document.getElementById("files-item").addEventListener("click", () => {
      document.getElementById("composer").click();
    });
    document.getElementById("keep-item").addEventListener("click", () => {
      document.getElementById("keep").click();
    });
    const composer = document.getElementById("composer");
    composer.addEventListener("change", () => {
      window.changes.composer += 1;
      for (const f of Array.from(composer.files || [])) window.attached.push(f.name);
      composer.value = "";
    });
    const keep = document.getElementById("keep");
    keep.addEventListener("change", () => {
      window.changes.keep += 1;
      for (const f of Array.from(keep.files || [])) window.attached.push(f.name);
    });
  </script>
</body>
</html>`;

const BROWSER_EXECUTABLE = resolveBrowserExecutable();

type PageFacts = { attached: string[]; changes: { composer: number; keep: number } };

describe.skipIf(!BROWSER_EXECUTABLE)("upload through a real browser", () => {
  let fixture: http.Server;
  let fixtureUrl: string;
  let chromeProc: ChildProcess;
  let userDataDir: string;
  let uploadDir: string;
  let filePath: string;
  let cdpUrl: string;
  let targetId: string;

  const facts = async (): Promise<PageFacts> => {
    const page = await getPageForTargetId({ cdpUrl, targetId });
    return (await page.evaluate("({ attached: window.attached, changes: window.changes })")) as PageFacts;
  };

  beforeAll(async () => {
    fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(FIXTURE_HTML);
    });
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", () => resolve()));
    fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/`;

    fs.mkdirSync(DEFAULT_UPLOAD_DIR, { recursive: true });
    uploadDir = fs.mkdtempSync(path.join(DEFAULT_UPLOAD_DIR, "vitest-upload-"));
    filePath = path.join(uploadDir, "r140-audio.webm");
    fs.writeFileSync(filePath, "not really audio", "utf8");

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-upload-"));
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
    cdpUrl = `http://127.0.0.1:${new URL(wsUrl).port}`;
    const created = await createPageViaPlaywright({
      cdpUrl,
      url: fixtureUrl,
      ssrfPolicy: { allowPrivateNetwork: true },
    });
    targetId = created.targetId;
  }, 60_000);

  beforeEach(async () => {
    const page = await getPageForTargetId({ cdpUrl, targetId });
    await page.goto(fixtureUrl);
  });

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
    for (const dir of [userDataDir, uploadDir]) {
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
    await new Promise<void>((resolve) => fixture?.close(() => resolve()));
  });

  it("sets the files on the composer's hidden input by selector, and its change handler runs", async () => {
    await setInputFilesViaPlaywright({
      cdpUrl,
      targetId,
      element: 'input[data-composer-input="files"]',
      paths: [filePath],
    });

    expect(await facts()).toEqual({ attached: ["r140-audio.webm"], changes: { composer: 1, keep: 0 } });
  });

  it("fires one change on a page that keeps the input's value, so the file is attached once", async () => {
    await setInputFilesViaPlaywright({ cdpUrl, targetId, element: "#keep", paths: [filePath] });

    expect(await facts()).toEqual({ attached: ["r140-audio.webm"], changes: { composer: 0, keep: 1 } });
  });

  it("sets the files on an input that exists only inside the frame it names", async () => {
    await setInputFilesViaPlaywright({ cdpUrl, targetId, element: "#myfile", frame: "#framed", paths: [filePath] });

    const page = await getPageForTargetId({ cdpUrl, targetId });
    const frame = page.frames().find((f) => f !== page.mainFrame());
    expect(await frame?.evaluate("window.framedFiles")).toEqual(["r140-audio.webm"]);
    expect(await facts()).toEqual({ attached: [], changes: { composer: 0, keep: 0 } });
  });

  it("reports no_chooser when the click opens a menu instead of a chooser", async () => {
    const arm = await armFileUploadViaPlaywright({ cdpUrl, targetId, paths: [filePath], timeoutMs: 500 });
    await clickViaPlaywright({ cdpUrl, targetId, selector: "#clip" });

    expect(await arm.outcome).toEqual({ status: "no_chooser" });
    expect((await facts()).attached).toEqual([]);
  });

  it("reports set once a click opens the chooser, with one change on a page that keeps value", async () => {
    await clickViaPlaywright({ cdpUrl, targetId, selector: "#clip" });
    const arm = await armFileUploadViaPlaywright({ cdpUrl, targetId, paths: [filePath], timeoutMs: 5_000 });
    await clickViaPlaywright({ cdpUrl, targetId, selector: "#keep-item" });

    expect(await arm.outcome).toEqual({ status: "set" });
    expect(await facts()).toEqual({ attached: ["r140-audio.webm"], changes: { composer: 0, keep: 1 } });
  });

  it("a cancelled arm leaves a later chooser alone", async () => {
    await clickViaPlaywright({ cdpUrl, targetId, selector: "#clip" });
    const arm = await armFileUploadViaPlaywright({ cdpUrl, targetId, paths: [filePath], timeoutMs: 2_000 });
    arm.cancel();
    await clickViaPlaywright({ cdpUrl, targetId, selector: "#keep-item" });

    expect(await arm.outcome).toEqual({ status: "superseded" });
    expect((await facts()).attached).toEqual([]);
  });
});
