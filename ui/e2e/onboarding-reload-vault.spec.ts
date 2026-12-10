import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright proof for T-1208 (a) once-only onboarding kickoff and
 * (b) Vault & Backups pass-through during onboarding.
 *
 * Boots a real full-boot fresh install (`onboarded: false`) with one inert fake
 * account and a loopback scripted model (`player-one-test-harness`), then drives
 * the real UI:
 * 1. Opening `/` triggers exactly one onboarding kickoff turn and displays the
 *    agent's opening greeting inside BootstrapGate.
 * 2. Reloading `/` 3 times keeps the harness capture count at 1 (no extra turns).
 * 3. Opening `/admin/vault/items` and `/admin/backups` while `onboarded: false`
 *    renders the Vault and Backups pages instead of blocking behind BootstrapChat,
 *    and still fires zero extra kickoff turns.
 *
 * Opt-in, because it boots a full runtime (~80 s) and a browser:
 *
 *   PLAYWRIGHT_ONBOARDING_RELOAD_VAULT=1 npm run e2e -- --project=chromium onboarding-reload-vault.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_ONBOARDING_RELOAD_VAULT === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "a2a", "onboarding-reload-vault-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR =
  process.env.ONBOARDING_RELOAD_VAULT_SHOT_DIR ?? path.join(here, "..", "test-results", "onboarding-reload-vault");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type HarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  onboardingSessionKey: string;
  logPath: string;
};

type HarnessCapture = {
  id: string;
  protocol: string;
};

let harness: ChildProcessWithoutNullStreams | undefined;
let descriptor: HarnessDescriptor;

async function capture(page: Page, fileName: string): Promise<void> {
  await page.screenshot({
    path: path.join(SHOT_DIR, fileName),
    fullPage: true,
  });
}

async function startHarness(): Promise<HarnessDescriptor> {
  const existing = process.env.ONBOARDING_RELOAD_VAULT_DESCRIPTOR_JSON;
  if (existing) {
    return JSON.parse(await readFile(existing, "utf8")) as HarnessDescriptor;
  }

  const dir = path.join(tmpdir(), `onboarding-reload-vault-ui-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const descriptorPath = path.join(dir, "descriptor.json");

  const child = spawn(process.execPath, [TSX_CLI, HARNESS, descriptorPath], {
    cwd: path.join(REPO_ROOT, "runtime"),
    env: { ...process.env },
    detached: true,
  });
  harness = child;

  await new Promise<void>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(
      () =>
        reject(new Error(`onboarding-reload-vault harness did not come up in ${BOOT_TIMEOUT_MS}ms:\n${out.slice(-4000)}`)),
      BOOT_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("onboarding-reload-vault-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`onboarding-reload-vault harness exited with ${code}:\n${out.slice(-4000)}`));
    });
  });

  return JSON.parse(await readFile(descriptorPath, "utf8")) as HarnessDescriptor;
}

async function putScenario(origin: string, key: string, steps: ReadonlyArray<Record<string, unknown>>): Promise<void> {
  const res = await fetch(`${origin}/control/scenarios/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ steps }),
  });
  expect(res.ok, `PUT scenario failed (${res.status}): ${await res.text()}`).toBe(true);
}

async function readCaptures(origin: string, key: string): Promise<HarnessCapture[]> {
  const res = await fetch(`${origin}/control/requests/${encodeURIComponent(key)}`, { method: "GET" });
  expect(res.ok, `GET captures failed (${res.status})`).toBe(true);
  const body = (await res.json()) as { requests?: HarnessCapture[] };
  return body.requests ?? [];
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
            language: "English",
            sidecarUrl: "",
            sidecarToken: "",
          }),
        );
      }
    },
    [info.wsUrl, token, info.onboardingSessionKey] as const,
  );
}

test.describe("fresh-install onboarding kickoff once-only and Vault pass-through (T-1208)", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_ONBOARDING_RELOAD_VAULT=1; this boots a full runtime");
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    test.setTimeout(BOOT_TIMEOUT_MS + 60_000);
    await rm(SHOT_DIR, { recursive: true, force: true });
    await mkdir(SHOT_DIR, { recursive: true });
    descriptor = await startHarness();
  });

  test.afterAll(async () => {
    test.setTimeout(180_000);
    if (harness?.pid) {
      try {
        process.kill(-harness.pid, "SIGTERM");
      } catch {
        harness.kill("SIGTERM");
      }
    }
    await new Promise<void>((resolve) => {
      if (!harness || harness.exitCode !== null) return resolve();
      const timer = setTimeout(() => resolve(), 150_000);
      harness.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });

  test("fires 1 kickoff turn across 3 reloads and opens Vault & Backups during onboarding", async ({ browser }) => {
    test.setTimeout(10 * 60 * 1000);

    const greeting = "Hey, I've got no name right now. What would you like to call me?";
    await putScenario(descriptor.harnessOrigin, descriptor.onboardingSessionKey, [
      { type: "text", text: greeting },
      { type: "text", text: "UNEXPECTED_SECOND_KICKOFF" },
      { type: "text", text: "UNEXPECTED_THIRD_KICKOFF" },
      { type: "text", text: "UNEXPECTED_FOURTH_KICKOFF" },
    ]);

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await authenticateContext(context, descriptor);
    const page = await context.newPage();

    await test.step("1. First load of / starts exactly one onboarding kickoff turn", async () => {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(page.getByText(greeting)).toBeVisible({ timeout: 90_000 });
      await capture(page, "01-initial-greeting.png");

      const captures = await readCaptures(descriptor.harnessOrigin, descriptor.onboardingSessionKey);
      expect(captures).toHaveLength(1);
    });

    await test.step("2. Reloading / three times keeps total kickoff turns at 1", async () => {
      for (let reload = 1; reload <= 3; reload += 1) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(page.getByText(greeting)).toBeVisible({ timeout: 60_000 });
        await page.waitForTimeout(1_000);
        const captures = await readCaptures(descriptor.harnessOrigin, descriptor.onboardingSessionKey);
        expect(captures, `extra kickoff fired on reload ${reload}`).toHaveLength(1);
        await expect(page.getByText("UNEXPECTED_SECOND_KICKOFF")).toHaveCount(0);
      }
      await capture(page, "02-after-3-reloads.png");
    });

    await test.step("3. /admin/vault/items opens during onboarding without blocking or re-firing kickoff", async () => {
      await page.goto("/admin/vault/items", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: /^Vault$/i }).first()).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText("Welcome to Arc")).toHaveCount(0);
      await capture(page, "03-vault-during-onboarding.png");

      const captures = await readCaptures(descriptor.harnessOrigin, descriptor.onboardingSessionKey);
      expect(captures).toHaveLength(1);
    });

    await test.step("4. /admin/backups opens during onboarding without blocking or re-firing kickoff", async () => {
      await page.goto("/admin/backups", { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: /^Backup$/i }).first()).toBeVisible({ timeout: 60_000 });
      await expect(page.getByText("Welcome to Arc")).toHaveCount(0);
      await capture(page, "04-backups-during-onboarding.png");

      const captures = await readCaptures(descriptor.harnessOrigin, descriptor.onboardingSessionKey);
      expect(captures).toHaveLength(1);
    });

    await context.close();
  });
});
