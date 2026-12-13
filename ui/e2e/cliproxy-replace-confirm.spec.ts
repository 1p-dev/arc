import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * Full-boot Playwright E2E proof for T-1212:
 * 1. Connect CLIProxyAPI against a fake loopback router (KEY_ONE) -> connected line names router -> wire receives KEY_ONE.
 * 2. Open Add an account -> CLIProxyAPI again -> replace confirm appears naming router, key label and plain places/billing loss ->
 *    click Keep existing -> zero change, wire still receives KEY_ONE.
 * 3. Open Add an account -> CLIProxyAPI again -> click Replace connection -> enter KEY_TWO -> connected line names router ->
 *    very next wire request carries KEY_TWO (never KEY_ONE).
 *
 * Opt-in (full runtime boot + Chromium):
 *   PLAYWRIGHT_CLIPROXY_REPLACE=1 npm run e2e -- --project=chromium cliproxy-replace-confirm.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_CLIPROXY_REPLACE === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "a2a", "cliproxy-replace-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR =
  process.env.CLIPROXY_REPLACE_SHOT_DIR ?? path.join(here, "..", "test-results", "cliproxy-replace-confirm");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type HarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  fakeRouterUrl: string;
  fakeRouterBUrl: string;
  controlUrl: string;
  keyOne: string;
  keyTwo: string;
  keyB: string;
  sessionKey: string;
  logPath: string;
};

type RecordedRequest = {
  method: string;
  url: string;
  auth: string | null;
  status: number;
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
  const existing = process.env.CLIPROXY_REPLACE_DESCRIPTOR_JSON;
  if (existing) {
    return JSON.parse(await readFile(existing, "utf8")) as HarnessDescriptor;
  }

  const dir = path.join(tmpdir(), `cliproxy-replace-ui-${Date.now()}`);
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
      () => reject(new Error(`cliproxy-replace harness did not come up in ${BOOT_TIMEOUT_MS}ms:\n${out.slice(-4000)}`)),
      BOOT_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("cliproxy-replace-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`cliproxy-replace harness exited with ${code}:\n${out.slice(-4000)}`));
    });
  });

  return JSON.parse(await readFile(descriptorPath, "utf8")) as HarnessDescriptor;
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
    [info.wsUrl, token, info.sessionKey] as const,
  );
}

async function clearRouterRequests(routerUrl: string): Promise<void> {
  const res = await fetch(`${routerUrl}/__test__/requests`, { method: "DELETE" });
  expect(res.ok).toBe(true);
}

async function readRouterRequests(routerUrl: string): Promise<RecordedRequest[]> {
  const res = await fetch(`${routerUrl}/__test__/requests`, { method: "GET" });
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { requests?: RecordedRequest[] };
  return body.requests ?? [];
}

async function triggerLiveRouterTest(controlUrl: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${controlUrl}/test-cliproxy`, { method: "POST" });
  const text = await res.text();
  expect(res.ok, `providers.testAccount failed: ${text}`).toBe(true);
  const body = JSON.parse(text) as { ok?: boolean; result?: { result?: Record<string, unknown> } & Record<string, unknown> };
  return (body.result?.result as Record<string, unknown> | undefined) ?? body.result ?? {};
}

async function readProvidersGet(controlUrl: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${controlUrl}/providers-get`, { method: "GET" });
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { result: Record<string, unknown> };
  return body.result;
}

test.describe("CLIProxyAPI replace confirmation and wire key cutover (T-1212)", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_CLIPROXY_REPLACE=1; this boots a full runtime");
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

  test("confirms before replacing CLIProxyAPI, Keep existing makes no write, Yes switches the wire key immediately", async ({
    browser,
  }) => {
    test.setTimeout(10 * 60 * 1000);
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await authenticateContext(context, descriptor);
    const page = await context.newPage();

    await page.goto("/admin/accounts", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: /Add an account/i }).first()).toBeVisible({ timeout: 60_000 });

    const openCliProxyChooser = async () => {
      await page.getByRole("button", { name: /Add an account/i }).first().click();
      const card = page.locator("button").filter({ hasText: "CLIProxyAPI" }).first();
      await expect(card).toBeVisible({ timeout: 30_000 });
      await card.click();
    };

    const closeDialog = async () => {
      const doneBtn = page.getByRole("button", { name: /^Done$/i });
      if (await doneBtn.isVisible().catch(() => false)) {
        await doneBtn.click();
        return;
      }
      await page.keyboard.press("Escape");
    };

    await test.step("1. Connect CLIProxyAPI (KEY_ONE) and verify connected line + wire key", async () => {
      await clearRouterRequests(descriptor.fakeRouterUrl);
      await openCliProxyChooser();

      const addressInput = page.getByPlaceholder("https://router.example.com");
      const keyInput = page.getByPlaceholder("CLIProxyAPI client key");
      await expect(addressInput).toBeVisible({ timeout: 20_000 });
      await addressInput.fill(descriptor.fakeRouterUrl);
      await keyInput.fill(descriptor.keyOne);
      const consent = page.getByRole("checkbox");
      if ((await consent.isVisible().catch(() => false)) && !(await consent.isChecked())) {
        await consent.click();
      }
      await page.getByRole("button", { name: "Save provider" }).click();

      await expect(
        page.getByText(`CLIProxyAPI (${descriptor.fakeRouterUrl}) is connected`, { exact: false }),
      ).toBeVisible({ timeout: 30_000 });
      await capture(page, "01-connected-first.png");
      await closeDialog();

      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testRes = await triggerLiveRouterTest(descriptor.controlUrl);
      const reqs = await readRouterRequests(descriptor.fakeRouterUrl);
      const authReqs = reqs.filter((r) => r.auth !== null);
      expect(
        authReqs.length,
        `expected authenticated router request; testRes=${JSON.stringify(testRes)} reqs=${JSON.stringify(reqs)}`,
      ).toBeGreaterThan(0);
      expect(authReqs.every((r) => r.auth === `Bearer ${descriptor.keyOne}`), `reqs=${JSON.stringify(reqs)}`).toBe(
        true,
      );
    });

    let fingerprintBeforeNo: string | undefined;

    await test.step("2. Second add shows replace confirm; Keep existing makes no change and wire still sends KEY_ONE", async () => {
      const beforeGet = await readProvidersGet(descriptor.controlUrl);
      fingerprintBeforeNo = (beforeGet.replaceConfirm as { fingerprint?: string } | undefined)?.fingerprint;
      expect(fingerprintBeforeNo).toBeTruthy();

      await openCliProxyChooser();
      const confirmPanel = page.locator("[data-router-replace-confirm]");
      await expect(confirmPanel).toBeVisible({ timeout: 20_000 });
      await expect(confirmPanel).toContainText(descriptor.fakeRouterUrl);
      await expect(confirmPanel).toContainText("loses its places and billing settings");
      await capture(page, "02-replace-confirm.png");

      await page.locator("[data-router-replace-keep]").click();
      await expect(confirmPanel).toBeHidden({ timeout: 10_000 });
      await expect(page.getByPlaceholder("CLIProxyAPI client key")).toHaveCount(0);
      await closeDialog();

      const afterNoGet = await readProvidersGet(descriptor.controlUrl);
      expect((afterNoGet.replaceConfirm as { fingerprint?: string } | undefined)?.fingerprint).toBe(fingerprintBeforeNo);

      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testRes = await triggerLiveRouterTest(descriptor.controlUrl);
      const reqs = await readRouterRequests(descriptor.fakeRouterUrl);
      const authReqs = reqs.filter((r) => r.auth !== null);
      expect(
        authReqs.length,
        `expected authenticated router request; testRes=${JSON.stringify(testRes)} reqs=${JSON.stringify(reqs)}`,
      ).toBeGreaterThan(0);
      expect(authReqs.every((r) => r.auth === `Bearer ${descriptor.keyOne}`), `reqs=${JSON.stringify(reqs)}`).toBe(
        true,
      );
    });

    await test.step("3. Replace connection (KEY_TWO) replaces and very next wire request carries KEY_TWO", async () => {
      await openCliProxyChooser();
      const confirmPanel = page.locator("[data-router-replace-confirm]");
      await expect(confirmPanel).toBeVisible({ timeout: 20_000 });
      await page.locator("[data-router-replace-proceed]").click();

      const addressInput = page.getByPlaceholder("https://router.example.com");
      const keyInput = page.getByPlaceholder("CLIProxyAPI client key");
      await expect(addressInput).toBeVisible({ timeout: 20_000 });
      await addressInput.fill(descriptor.fakeRouterUrl);
      await keyInput.fill(descriptor.keyTwo);
      const consent = page.getByRole("checkbox");
      if ((await consent.isVisible().catch(() => false)) && !(await consent.isChecked())) {
        await consent.click();
      }
      await page.getByRole("button", { name: "Save provider" }).click();

      await expect(
        page.getByText(`CLIProxyAPI (${descriptor.fakeRouterUrl}) is connected`, { exact: false }),
      ).toBeVisible({ timeout: 30_000 });
      await capture(page, "03-connected-replaced.png");
      await closeDialog();

      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testRes2 = await triggerLiveRouterTest(descriptor.controlUrl);
      const reqs = await readRouterRequests(descriptor.fakeRouterUrl);
      const authReqs = reqs.filter((r) => r.auth !== null);
      expect(
        authReqs.length,
        `expected authenticated router request after replace; testRes=${JSON.stringify(testRes2)} reqs=${JSON.stringify(reqs)}`,
      ).toBeGreaterThan(0);
      expect(authReqs.every((r) => r.auth === `Bearer ${descriptor.keyTwo}`), `reqs=${JSON.stringify(reqs)}`).toBe(
        true,
      );
      expect(authReqs.some((r) => r.auth === `Bearer ${descriptor.keyOne}`), `reqs=${JSON.stringify(reqs)}`).toBe(
        false,
      );
    });

    const confirmReplaceTo = async (routerUrl: string, keyValue: string) => {
      await openCliProxyChooser();
      const confirmPanel = page.locator("[data-router-replace-confirm]");
      await expect(confirmPanel).toBeVisible({ timeout: 20_000 });
      await page.locator("[data-router-replace-proceed]").click();

      const addressInput = page.getByPlaceholder("https://router.example.com");
      const keyInput = page.getByPlaceholder("CLIProxyAPI client key");
      await expect(addressInput).toBeVisible({ timeout: 20_000 });
      await addressInput.fill(routerUrl);
      await keyInput.fill(keyValue);
      const consent = page.getByRole("checkbox");
      if ((await consent.isVisible().catch(() => false)) && !(await consent.isChecked())) {
        await consent.click();
      }
      await page.getByRole("button", { name: "Save provider" }).click();

      await expect(page.getByText(`CLIProxyAPI (${routerUrl}) is connected`, { exact: false })).toBeVisible({
        timeout: 30_000,
      });
      await closeDialog();
    };

    await test.step("4. Same-key address change (router A -> router B with KEY_TWO) still gets HTTP 200 on router B", async () => {
      await confirmReplaceTo(descriptor.fakeRouterBUrl, descriptor.keyTwo);
      await clearRouterRequests(descriptor.fakeRouterBUrl);
      const testRes = await triggerLiveRouterTest(descriptor.controlUrl);
      expect(testRes.ok, `same-key move testAccount failed: ${JSON.stringify(testRes)}`).toBe(true);
      const reqs = await readRouterRequests(descriptor.fakeRouterBUrl);
      const authReqs = reqs.filter((r) => r.auth !== null);
      expect(authReqs.length, `reqs=${JSON.stringify(reqs)}`).toBeGreaterThan(0);
      expect(
        authReqs.every((r) => r.auth === `Bearer ${descriptor.keyTwo}` && r.status === 200),
        `reqs=${JSON.stringify(reqs)}`,
      ).toBe(true);
    });

    await test.step("5. A -> B -> A move (A(KEY_ONE) -> B(KEY_B) -> A(KEY_ONE)) gets HTTP 200 at each step", async () => {
      // Move to router A with KEY_ONE -> 200 on A.
      await confirmReplaceTo(descriptor.fakeRouterUrl, descriptor.keyOne);
      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testA1 = await triggerLiveRouterTest(descriptor.controlUrl);
      expect(testA1.ok, `A(KEY_ONE) testAccount failed: ${JSON.stringify(testA1)}`).toBe(true);
      const reqsA1 = (await readRouterRequests(descriptor.fakeRouterUrl)).filter((r) => r.auth !== null);
      expect(reqsA1.length).toBeGreaterThan(0);
      expect(reqsA1.every((r) => r.auth === `Bearer ${descriptor.keyOne}` && r.status === 200)).toBe(true);

      // Move to router B with KEY_B -> 200 on B, zero KEY_ONE on B.
      await clearRouterRequests(descriptor.fakeRouterBUrl);
      await confirmReplaceTo(descriptor.fakeRouterBUrl, descriptor.keyB);
      await clearRouterRequests(descriptor.fakeRouterBUrl);
      const testB = await triggerLiveRouterTest(descriptor.controlUrl);
      expect(testB.ok, `B(KEY_B) testAccount failed: ${JSON.stringify(testB)}`).toBe(true);
      const reqsB = (await readRouterRequests(descriptor.fakeRouterBUrl)).filter((r) => r.auth !== null);
      expect(reqsB.length).toBeGreaterThan(0);
      expect(reqsB.every((r) => r.auth === `Bearer ${descriptor.keyB}` && r.status === 200)).toBe(true);
      expect(reqsB.some((r) => r.auth === `Bearer ${descriptor.keyOne}`)).toBe(false);

      // Move back to router A with KEY_ONE -> un-retired and 200 on A.
      await confirmReplaceTo(descriptor.fakeRouterUrl, descriptor.keyOne);
      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testA2 = await triggerLiveRouterTest(descriptor.controlUrl);
      expect(testA2.ok, `A(KEY_ONE) return testAccount failed: ${JSON.stringify(testA2)}`).toBe(true);
      const reqsA2 = (await readRouterRequests(descriptor.fakeRouterUrl)).filter((r) => r.auth !== null);
      expect(reqsA2.length).toBeGreaterThan(0);
      expect(reqsA2.every((r) => r.auth === `Bearer ${descriptor.keyOne}` && r.status === 200)).toBe(true);
    });

    await context.close();
  });
});
