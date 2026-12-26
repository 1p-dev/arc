import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withAgentBrowserExecution } from "../agent-activity.js";
import { resolveChromiumHeadlessShell } from "../cdp-relay/cdp-relay.test-harness.js";
import { closePlaywrightBrowserConnection } from "../pw-session.js";
import { createBrowserRouteContext } from "../server-context.js";
import { makeState } from "../server-context.remote-tab-ops.harness.js";
import { createBrowserRouteDispatcher } from "./dispatcher.js";

/**
 * A page script that never ends, in one of several tabs of a real Chromium,
 * through the real routes: only that tab goes, and the others still work.
 */

function resolveBrowserExecutable(): string | null {
  const candidates: string[] = [];
  try {
    candidates.push(chromium.executablePath());
  } catch {
    // Playwright has no browser of its own here.
  }
  const shell = resolveChromiumHeadlessShell();
  if (shell) {
    candidates.push(shell);
  }
  return (
    candidates.find(
      (candidate) =>
        fs.existsSync(candidate) &&
        spawnSync(candidate, ["--version"], { stdio: "ignore", timeout: 15_000 }).status === 0,
    ) ?? null
  );
}

const BROWSER_EXECUTABLE = resolveBrowserExecutable();
/** Set on a machine that must have a browser, so a missing one fails this test instead of skipping it. */
const REQUIRE_BROWSER = process.env.PLAYER_ONE_TEST_REQUIRE_CHROMIUM === "1";
const CHAT_A = "agent:main:chat-a";
const CHAT_B = "agent:main:chat-b";

describe.skipIf(!BROWSER_EXECUTABLE && !REQUIRE_BROWSER)("a hung page script in a real browser", () => {
  let site: http.Server;
  let siteUrl = "";
  let userDataDir = "";
  let chromeProc: ChildProcess | undefined;
  let cdpUrl = "";

  const openTabIds = async (): Promise<string[]> => {
    const listed = (await (await fetch(`${cdpUrl}/json/list`)).json()) as Array<{ id: string; type: string }>;
    return listed.filter((tab) => tab.type === "page").map((tab) => tab.id);
  };

  beforeAll(async () => {
    if (!BROWSER_EXECUTABLE) {
      throw new Error("PLAYER_ONE_TEST_REQUIRE_CHROMIUM is set, but no Chromium starts on this machine");
    }
    site = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>${req.url ?? ""}</title>page`);
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", () => resolve()));
    siteUrl = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;

    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-watchdog-"));
    const isHeadlessShell = /headless[_-]shell/i.test(BROWSER_EXECUTABLE);
    const proc = spawn(
      BROWSER_EXECUTABLE,
      [
        ...(isHeadlessShell ? [] : ["--headless=new"]),
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "--no-sandbox",
        "--disable-gpu",
        "--no-first-run",
        // One renderer per tab, as on a machine with room, so a hung tab cannot take its neighbor's with it.
        "--site-per-process",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"], detached: true },
    );
    chromeProc = proc;
    const port = await new Promise<string>((resolve, reject) => {
      let stderr = "";
      const timer = setTimeout(() => reject(new Error(`chromium startup timed out: ${stderr}`)), 30_000);
      proc.stderr.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-3000);
        const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
        if (match?.[1]) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`chromium exited with code ${code}: ${stderr}`));
      });
    });
    cdpUrl = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    if (cdpUrl) {
      await closePlaywrightBrowserConnection({ cdpUrl }).catch(() => {});
    }
    const proc = chromeProc;
    if (proc?.pid && proc.exitCode === null) {
      const exited = new Promise<void>((resolve) => proc.once("exit", () => resolve()));
      process.kill(-proc.pid, "SIGKILL");
      await exited;
    }
    site?.closeAllConnections();
    await new Promise<void>((resolve) => (site ? site.close(() => resolve()) : resolve()));
    if (userDataDir) {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("closes that tab only, tells its chat, and leaves another chat's tab usable", async () => {
    const state = makeState("player-one");
    state.resolved.evaluateEnabled = true;
    // This browser is the test's own, so the routes may attach to it but never start or stop one.
    state.resolved.attachOnly = true;
    state.resolved.profiles["player-one"] = { cdpPort: Number(new URL(cdpUrl).port), color: "#FF4500" };
    const ctx = createBrowserRouteContext({ getState: () => state });
    const dispatcher = createBrowserRouteDispatcher(ctx);
    const profile = ctx.forProfile("player-one");
    const evaluate = (chat: string, fn: string, targetId?: string) =>
      withAgentBrowserExecution(chat, () =>
        dispatcher.dispatch({
          method: "POST",
          path: "/act",
          body: { kind: "evaluate", fn, ...(targetId ? { targetId } : {}) },
          transportTimeoutMs: 5_500,
        }),
      );

    const hung = await profile.openTab(`${siteUrl}/hung`);
    const other = await profile.openTab(`${siteUrl}/other`);
    expect((await evaluate(CHAT_A, "() => 1", hung.targetId)).status).toBe(200);
    expect((await evaluate(CHAT_B, "() => 2", other.targetId)).status).toBe(200);

    // Chat A names no tab, so the runtime must know which one the call was using.
    const abandoned = await evaluate(CHAT_A, "() => { for (;;) {} }");
    expect(abandoned.status).toBe(504);
    expect(String((abandoned.body as { error: string }).error)).toContain("its tab was closed because the call hung");

    await expect.poll(openTabIds, { timeout: 5_000 }).not.toContain(hung.targetId);
    expect(await openTabIds()).toContain(other.targetId);
    expect(await evaluate(CHAT_B, "() => 2 + 2", other.targetId)).toMatchObject({ status: 200, body: { result: 4 } });

    const again = await evaluate(CHAT_A, "() => 1", hung.targetId);
    expect(again.status).toBe(404);
    expect(String((again.body as { error: string }).error)).toContain("was closed by the browser's recovery");
  }, 60_000);
});
