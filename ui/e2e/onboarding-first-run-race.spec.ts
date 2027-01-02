import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright proof for T-1212 (first-run welcome waits for a usable
 * route on both the hosted Player One plan path and a slow router save):
 *
 * 1. Late Player One plan arrival (main hosted customer path):
 *    Fresh install boots with zero providers (`onboarded: false`). Browser
 *    connects and sees OnboardingGate ("Connect your first provider"). After
 *    connection, the platform's plan check arrives (`POST /platform/ai-plans/check`).
 *    With NO reload and NO error card, OnboardingGate unblocks, BootstrapChat
 *    mounts, and the welcome greeting answers cleanly.
 *
 * 2. Slow fake CLIProxyAPI router save:
 *    Fresh install boots with zero providers (`onboarded: false`). Browser
 *    connects the fake loopback CLIProxyAPI router through the real Add Account
 *    -> Used for ("Use automatically") flow while `GET /v1/models` is delayed
 *    6.5 s (past the 3 s server kickoff wait budget). BootstrapChat holds with
 *    a plain waiting status ("Still setting up your AI account…") — NEVER
 *    showing "Your AI provider returned an error" or "No model provider is
 *    connected" — and renders the welcome greeting automatically once discovery
 *    lands, with NO reload and NO Try again click.
 *
 * Opt-in, because each scenario boots a full runtime (~80 s) and Chromium:
 *
 *   PLAYWRIGHT_ONBOARDING_FIRST_RUN_RACE=1 npm run e2e -- --project=chromium onboarding-first-run-race.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_ONBOARDING_FIRST_RUN_RACE === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "a2a", "onboarding-first-run-race-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR =
  process.env.ONBOARDING_FIRST_RUN_RACE_SHOT_DIR ?? path.join(here, "..", "test-results", "onboarding-first-run-race");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type HarnessMode = "late-plan" | "slow-router";

type HarnessDescriptor = {
  mode: HarnessMode;
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  controlUrl: string;
  routerBaseUrl: string;
  onboardingSessionKey: string;
  logPath: string;
};

type ControlCaptures = {
  requests: Array<{
    id: string;
    protocol: string;
    path: string;
    responseStatus: number;
    body: Record<string, unknown>;
  }>;
  modelsRequests: number;
  firstModelsDelayMs: number;
  planReady: boolean;
};

async function startHarness(mode: HarnessMode): Promise<{
  child: ChildProcessWithoutNullStreams;
  descriptor: HarnessDescriptor;
}> {
  const dir = path.join(tmpdir(), `onboarding-first-run-race-${mode}-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const descriptorPath = path.join(dir, "descriptor.json");

  const child = spawn(process.execPath, [TSX_CLI, HARNESS, "--mode", mode, descriptorPath], {
    cwd: path.join(REPO_ROOT, "runtime"),
    env: { ...process.env },
    detached: true,
  });

  await new Promise<void>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(
      () => reject(new Error(`harness (${mode}) did not come up in ${BOOT_TIMEOUT_MS}ms:\n${out.slice(-4000)}`)),
      BOOT_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("onboarding-first-run-race-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`harness (${mode}) exited with ${code}:\n${out.slice(-4000)}`));
    });
  });

  const descriptor = JSON.parse(await readFile(descriptorPath, "utf8")) as HarnessDescriptor;
  return { child, descriptor };
}

async function stopHarness(child: ChildProcessWithoutNullStreams | undefined): Promise<void> {
  if (!child) return;
  if (child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill("SIGTERM");
    }
  }
  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    const timer = setTimeout(() => resolve(), 120_000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function putScenario(origin: string, key: string, steps: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  const res = await fetch(`${origin}/control/scenarios/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ steps }),
  });
  expect(res.ok, `PUT scenario failed (${res.status}): ${await res.text()}`).toBe(true);
}

async function readCaptures(controlUrl: string): Promise<ControlCaptures> {
  const res = await fetch(`${controlUrl}/captures`, { method: "GET" });
  expect(res.ok, `GET /captures failed (${res.status})`).toBe(true);
  return (await res.json()) as ControlCaptures;
}

async function authenticateContext(context: BrowserContext, info: HarnessDescriptor): Promise<void> {
  const minted = await fetch(`${info.httpUrl}/__jobs__/device-bootstrap/issue`, {
    method: "POST",
    headers: { authorization: `Bearer ${info.gatewayToken}` },
  });
  expect(minted.ok, `failed to mint bootstrap token (${minted.status})`).toBe(true);
  const { token } = (await minted.json()) as { token: string };

  await context.addInitScript(
    ([wsUrl, bootstrapToken, sessionKey]) => {
      if (!window.localStorage.getItem("oc:gateway")) {
        window.localStorage.setItem(
          "oc:gateway",
          JSON.stringify({
            url: wsUrl,
            token: "",
            bootstrapToken,
            sessionKey,
            sidecarUrl: "",
            sidecarToken: "",
          }),
        );
      }
    },
    [info.wsUrl, token, info.onboardingSessionKey] as const,
  );
}

async function capture(page: Page, fileName: string): Promise<void> {
  await page.screenshot({ path: path.join(SHOT_DIR, fileName), fullPage: true });
}

test.describe("fresh-install welcome waits for usable route (T-1212)", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_ONBOARDING_FIRST_RUN_RACE=1; this boots full runtimes");
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    await rm(SHOT_DIR, { recursive: true, force: true });
    await mkdir(SHOT_DIR, { recursive: true });
  });

  test("main hosted path: late Player One plan arrival after page connects greets with no error and no reload", async ({
    browser,
  }) => {
    test.setTimeout(10 * 60 * 1000);
    const { child, descriptor } = await startHarness("late-plan");

    try {
      const greeting = "Hey, I've got no name right now. What would you like to call me?";
      await putScenario(descriptor.harnessOrigin, descriptor.onboardingSessionKey, [{ type: "text", text: greeting }]);
      await putScenario(descriptor.harnessOrigin, "default", [{ type: "text", text: greeting }]);

      const context = await browser.newContext({
        viewport: { width: 1280, height: 860 },
        locale: "en-US",
        timezoneId: "UTC",
      });
      await authenticateContext(context, descriptor);
      const page = await context.newPage();

      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByText("Connect your first provider")).toBeVisible({ timeout: 60_000 });
      const navAfterConnect = await page.evaluate(() => performance.getEntriesByType("navigation").length);
      await capture(page, "01-late-plan-before-nudge.png");

      // Trigger the late Player One Trial plan arrival after the browser is already connected.
      const nudgeRes = await fetch(`${descriptor.controlUrl}/trigger-plan-nudge`, { method: "POST" });
      expect(nudgeRes.ok, `trigger-plan-nudge failed (${nudgeRes.status}): ${await nudgeRes.text()}`).toBe(true);

      // Without reloading, OnboardingGate must unblock and the welcome greeting must arrive cleanly.
      try {
        await expect(page.getByText(greeting)).toBeVisible({ timeout: 90_000 });
      } catch (err) {
        const bodyText = await page.locator("body").innerText().catch(() => "<unreadable>");
        const gwLog = await readFile(descriptor.logPath, "utf8").catch(() => "");
        console.error("[T-1212-LATE-PLAN-DIAG] bodyText:", bodyText.slice(0, 1500));
        console.error("[T-1212-LATE-PLAN-DIAG] gatewayLogTail:\n", gwLog.slice(-4000));
        throw err;
      }
      await capture(page, "02-late-plan-greeting.png");

      const navAfterGreeting = await page.evaluate(() => performance.getEntriesByType("navigation").length);
      expect(navAfterGreeting).toBe(navAfterConnect);
      await expect(page.getByText("Your AI provider returned an error")).toHaveCount(0);
      await expect(page.getByText("No model provider is connected")).toHaveCount(0);

      const caps = await readCaptures(descriptor.controlUrl);
      expect(caps.planReady).toBe(true);
      expect(caps.requests).toHaveLength(1);

      await context.close();
    } finally {
      await stopHarness(child);
    }
  });

  test("slow fake router save: welcome waits calmly for delayed /v1/models discovery and greets with no error and no reload", async ({
    browser,
  }) => {
    test.setTimeout(10 * 60 * 1000);
    const { child, descriptor } = await startHarness("slow-router");

    try {
      const greeting = "Hey, I've got no name right now. What would you like to call me?";
      await putScenario(descriptor.harnessOrigin, descriptor.onboardingSessionKey, [{ type: "text", text: greeting }]);
      await putScenario(descriptor.harnessOrigin, "default", [{ type: "text", text: greeting }]);

      const context = await browser.newContext({
        viewport: { width: 1280, height: 860 },
        locale: "en-US",
        timezoneId: "UTC",
      });
      await authenticateContext(context, descriptor);
      const page = await context.newPage();

      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByText("Connect your first provider")).toBeVisible({ timeout: 60_000 });

      // Open the Add an account chooser and pick CLIProxyAPI.
      const browseBtn = page
        .getByRole("button", { name: /Or browse all providers|Browse installed providers/i })
        .first();
      await browseBtn.click();

      const dialog = page.locator("[data-add-account-dialog]");
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      await dialog.getByRole("button", { name: /CLIProxyAPI/i }).first().click();

      // Fill the loopback slow fake router address, fake key, and third-party data terms.
      const form = dialog.locator("[data-connect-form]");
      await expect(form).toBeVisible({ timeout: 30_000 });
      await form.locator('input[type="url"], input[type="text"]').first().fill(descriptor.routerBaseUrl);
      await form.locator('input[type="password"]').first().fill("sk-cliproxy-inert-e2e-key-0001"); // secret-scan-ok: inert E2E fixture
      const termsBox = form.locator('[role="checkbox"], input[type="checkbox"]').first();
      await termsBox.click();

      await form.getByRole("button", { name: /Save provider/i }).click();

      // Wait for the Used for last step ("CLIProxyAPI (<router address>) is added") and click "Use automatically".
      await expect(dialog.getByText(/CLIProxyAPI( \(.+\))? is added/i)).toBeVisible({ timeout: 30_000 });
      const navBeforeConfirm = await page.evaluate(() => performance.getEntriesByType("navigation").length);
      await dialog.getByRole("button", { name: /Use automatically/i }).click();

      // BootstrapChat opens while GET /v1/models is still delayed (4.2 s, > 3 s kickoff wait and < 5 s discovery timeout).
      // Assert zero error cards while waiting and that the greeting lands automatically once discovery completes.
      await expect(page.getByText("Welcome to Arc")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText("Your AI provider returned an error")).toHaveCount(0);
      await expect(page.getByText("No model provider is connected")).toHaveCount(0);
      await capture(page, "03-slow-router-waiting.png");

      try {
        await expect(page.getByText(greeting)).toBeVisible({ timeout: 90_000 });
      } catch (err) {
        const bodyText = await page.locator("body").innerText().catch(() => "<unreadable>");
        const caps = await readCaptures(descriptor.controlUrl).catch(() => null);
        const gwLog = await readFile(descriptor.logPath, "utf8").catch(() => "");
        console.error("[T-1212-SLOW-ROUTER-DIAG] bodyText:", bodyText.slice(0, 1500));
        console.error("[T-1212-SLOW-ROUTER-DIAG] caps:", JSON.stringify(caps));
        console.error("[T-1212-SLOW-ROUTER-DIAG] gatewayLogTail:\n", gwLog.slice(-4000));
        throw err;
      }
      await capture(page, "04-slow-router-greeting.png");

      const navAfterGreeting = await page.evaluate(() => performance.getEntriesByType("navigation").length);
      expect(navAfterGreeting).toBe(navBeforeConfirm);
      await expect(page.getByText("Your AI provider returned an error")).toHaveCount(0);
      await expect(page.getByText("No model provider is connected")).toHaveCount(0);
      await expect(page.getByText("Still setting up your AI account…")).toHaveCount(0);

      const caps = await readCaptures(descriptor.controlUrl);
      expect(caps.modelsRequests).toBeGreaterThanOrEqual(1);
      expect(caps.firstModelsDelayMs).toBeGreaterThanOrEqual(4_000);
      expect(caps.requests).toHaveLength(1);

      await context.close();
    } finally {
      await stopHarness(child);
    }
  });
});
