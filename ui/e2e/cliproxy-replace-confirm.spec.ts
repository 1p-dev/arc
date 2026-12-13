import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * Full-boot Playwright E2E proof for T-1212 (PR 1 confirm + PR 2 in-place rotation):
 * 1. Connect CLIProxyAPI against fake router A (KEY_ONE) -> connected line names router -> set ownerBilling -> wire receives KEY_ONE.
 * 2. Same-address pasted rotation via Add an account -> CLIProxyAPI with `${fakeRouterUrl}/v1/` and KEY_TWO ->
 *    NO replace confirm, shows inline same-address rotation notice, saves -> ownerBilling & places preserved,
 *    very next wire request carries KEY_TWO (never KEY_ONE).
 * 3. Router Settings -> Change key (pasted) -> rotates to KEY_THREE on same address -> ownerBilling preserved, wire carries KEY_THREE.
 * 4. Router Settings -> Rotate client key (Arc-minted key + linked management key on fake router A) ->
 *    zero-401 add -> verify -> Vault swap -> remove old on fake router A -> ownerBilling preserved,
 *    old minted key removed from router, fresh minted key used on wire with zero 401s.
 * 5. Different-address replace confirm (fake router B) -> replace confirm appears BEFORE Vault capture ->
 *    Keep existing makes zero writes and leaves wire on router A -> Replace connection cuts over to router B (KEY_B, zero router A keys).
 * 6. Same-key address move & A -> B -> A move still reach each target router with HTTP 200.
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
  keyThree: string;
  keyMintedOne: string;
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

async function readRouterKeys(routerUrl: string): Promise<{ keys: string[]; mgmtWrites: string[] }> {
  const res = await fetch(`${routerUrl}/__test__/keys`, { method: "GET" });
  expect(res.ok).toBe(true);
  return (await res.json()) as { keys: string[]; mgmtWrites: string[] };
}

async function triggerLiveRouterTest(controlUrl: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${controlUrl}/test-cliproxy`, { method: "POST" });
  const text = await res.text();
  expect(res.ok, `providers.testAccount failed: ${text}`).toBe(true);
  const body = JSON.parse(text) as {
    ok?: boolean;
    result?: { result?: Record<string, unknown> } & Record<string, unknown>;
  };
  return (body.result?.result as Record<string, unknown> | undefined) ?? body.result ?? {};
}

async function readProvidersGet(controlUrl: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${controlUrl}/providers-get`, { method: "GET" });
  expect(res.ok).toBe(true);
  const body = (await res.json()) as { result: Record<string, unknown> };
  return body.result;
}

async function setOwnerBilling(controlUrl: string): Promise<void> {
  const res = await fetch(`${controlUrl}/set-owner-billing`, { method: "POST" });
  const text = await res.text();
  expect(res.ok, `set-owner-billing failed: ${text}`).toBe(true);
}

async function readProfileState(controlUrl: string): Promise<{
  ownerBilling: Record<string, unknown> | null;
  keyRef: Record<string, unknown> | null;
  order: string[] | null;
  provider: Record<string, unknown>;
  panelStatus: Record<string, unknown>;
}> {
  const res = await fetch(`${controlUrl}/profile-state`, { method: "GET" });
  const text = await res.text();
  expect(res.ok, `profile-state failed: ${text}`).toBe(true);
  return JSON.parse(text) as {
    ownerBilling: Record<string, unknown> | null;
    keyRef: Record<string, unknown> | null;
    order: string[] | null;
    provider: Record<string, unknown>;
    panelStatus: Record<string, unknown>;
  };
}

async function seedMintedRouter(controlUrl: string): Promise<void> {
  const res = await fetch(`${controlUrl}/seed-minted-router`, { method: "POST" });
  const text = await res.text();
  expect(res.ok, `seed-minted-router failed: ${text}`).toBe(true);
}

test.describe("CLIProxyAPI in-place rotation and different-address replace confirmation (T-1212)", () => {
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

  test("rotates pasted & minted keys in place preserving billing, and confirms only on a different router address", async ({
    browser,
  }) => {
    test.setTimeout(10 * 60 * 1000);
    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    await authenticateContext(context, descriptor);
    const page = await context.newPage();
    const pageErrors: string[] = [];
    const connectPayloads: unknown[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    page.on("websocket", (ws) => {
      ws.on("framereceived", (frame) => {
        if (typeof frame.payload !== "string" || !frame.payload.includes("cliproxy:default")) return;
        try {
          const parsed = JSON.parse(frame.payload) as { type?: string; ok?: boolean; payload?: Record<string, unknown>; error?: unknown };
          if (parsed.type === "res" && (parsed.payload?.profileId === "cliproxy:default" || parsed.error)) {
            connectPayloads.push({
              ok: parsed.ok,
              profileId: parsed.payload?.profileId,
              baseUrl: parsed.payload?.baseUrl,
              rotated: parsed.payload?.rotated,
              error: parsed.error,
            });
          }
        } catch {
          // ignore non-JSON frames
        }
      });
    });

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

    const fillAndSubmitRouterForm = async (routerUrl: string, keyValue: string) => {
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
    };

    await test.step("1. Connect CLIProxyAPI (KEY_ONE), set ownerBilling, verify wire receives KEY_ONE", async () => {
      await clearRouterRequests(descriptor.fakeRouterUrl);
      await openCliProxyChooser();
      await fillAndSubmitRouterForm(descriptor.fakeRouterUrl, descriptor.keyOne);

      await expect(
        page.getByText(`CLIProxyAPI (${descriptor.fakeRouterUrl}) is connected`, { exact: false }),
      ).toBeVisible({ timeout: 30_000 });
      await capture(page, "01-connected-first.png");
      await closeDialog();

      await setOwnerBilling(descriptor.controlUrl);
      const state = await readProfileState(descriptor.controlUrl);
      expect(state.ownerBilling).toMatchObject({
        default: { mode: "flat_rate" },
        models: { "claude-sonnet-5-5": { mode: "free" } },
      });

      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testRes = await triggerLiveRouterTest(descriptor.controlUrl);
      const reqs = await readRouterRequests(descriptor.fakeRouterUrl);
      const authReqs = reqs.filter((r) => r.auth !== null);
      expect(authReqs.length, `testRes=${JSON.stringify(testRes)} reqs=${JSON.stringify(reqs)}`).toBeGreaterThan(0);
      expect(authReqs.every((r) => r.auth === `Bearer ${descriptor.keyOne}` && r.status === 200)).toBe(true);
    });

    await test.step("2. Same-address pasted rotation (Add -> CLIProxyAPI with /v1/ + KEY_TWO): no replace confirm, billing kept, wire uses KEY_TWO", async () => {
      await openCliProxyChooser();
      // Opens directly on the form pre-filled with the existing router address and inline rotation notice.
      await expect(page.locator("[data-router-same-address-rotation]")).toBeVisible({ timeout: 20_000 });
      await expect(page.locator("[data-router-replace-confirm]")).toHaveCount(0);
      await capture(page, "02-same-address-rotation-form.png");

      // Submit equivalent canonical address with trailing `/v1/` and KEY_TWO.
      await fillAndSubmitRouterForm(`${descriptor.fakeRouterUrl}/v1/`, descriptor.keyTwo);
      // No replace confirm appears, and dialog closes cleanly after rotation completes (skipping `used-for`).
      await expect(page.locator("[data-router-replace-confirm]")).toHaveCount(0);
      await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 30_000 });

      const afterRotate = await readProfileState(descriptor.controlUrl);
      expect(afterRotate.ownerBilling).toMatchObject({
        default: { mode: "flat_rate" },
        models: { "claude-sonnet-5-5": { mode: "free" } },
      });

      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testRes = await triggerLiveRouterTest(descriptor.controlUrl);
      const reqs = await readRouterRequests(descriptor.fakeRouterUrl);
      const authReqs = reqs.filter((r) => r.auth !== null);
      expect(authReqs.length, `testRes=${JSON.stringify(testRes)} reqs=${JSON.stringify(reqs)}`).toBeGreaterThan(0);
      expect(authReqs.every((r) => r.auth === `Bearer ${descriptor.keyTwo}` && r.status === 200)).toBe(true);
      expect(authReqs.some((r) => r.auth === `Bearer ${descriptor.keyOne}`)).toBe(false);
    });

    await test.step("3. Router Settings -> Change key (pasted) rotates to KEY_THREE and keeps billing", async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
      const settingsBtn = page.locator('[data-router-settings="cliproxy:default"]');
      await expect(settingsBtn).toBeVisible({ timeout: 60_000 });
      await settingsBtn.click();

      const changeKeyBtn = page.locator("[data-router-change-client-key]");
      await expect(changeKeyBtn).toBeVisible({ timeout: 20_000 });
      await capture(page, "03-router-settings-pasted-change-key.png");
      await changeKeyBtn.click();

      await expect(page.locator("[data-router-same-address-rotation]")).toBeVisible({ timeout: 20_000 });
      await fillAndSubmitRouterForm(descriptor.fakeRouterUrl, descriptor.keyThree);
      await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 30_000 });

      const state = await readProfileState(descriptor.controlUrl);
      expect(state.ownerBilling).toMatchObject({
        default: { mode: "flat_rate" },
        models: { "claude-sonnet-5-5": { mode: "free" } },
      });

      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testRes = await triggerLiveRouterTest(descriptor.controlUrl);
      const reqs = await readRouterRequests(descriptor.fakeRouterUrl);
      const authReqs = reqs.filter((r) => r.auth !== null);
      expect(authReqs.length, `testRes=${JSON.stringify(testRes)} reqs=${JSON.stringify(reqs)}`).toBeGreaterThan(0);
      expect(
        authReqs.every((r) => r.auth === `Bearer ${descriptor.keyThree}` && r.status === 200),
        `reqs=${JSON.stringify(reqs)}`,
      ).toBe(true);
    });

    let freshMintedKey = "";

    await test.step("4. Router Settings -> Rotate client key (minted + linked): zero-401 rotation on fake router, billing kept", async () => {
      await seedMintedRouter(descriptor.controlUrl);
      const preState = await readProfileState(descriptor.controlUrl);
      expect(preState.panelStatus).toMatchObject({
        clientKeyKind: "minted",
        canRotateMintedKey: true,
        managementKeyLinked: true,
      });
      expect(preState.ownerBilling).toMatchObject({
        default: { mode: "flat_rate" },
        models: { "claude-sonnet-5-5": { mode: "free" } },
      });

      await page.reload({ waitUntil: "domcontentloaded" });
      const settingsBtn = page.locator('[data-router-settings="cliproxy:default"]');
      await expect(settingsBtn).toBeVisible({ timeout: 60_000 });
      await settingsBtn.click();

      const rotateBtn = page.locator("[data-router-rotate-client-key]");
      await expect(rotateBtn).toBeVisible({ timeout: 20_000 });
      await capture(page, "04-router-settings-minted-rotate.png");
      await rotateBtn.click();

      const rotateDialog = page.locator("[data-router-rotate-key-dialog]");
      await expect(rotateDialog).toBeVisible({ timeout: 10_000 });
      await clearRouterRequests(descriptor.fakeRouterUrl);
      await rotateDialog.getByRole("button", { name: "Rotate client key" }).click();

      // Wait until the confirm dialog closes and the rotation RPC settles (button re-enabled).
      await expect(rotateDialog).toBeHidden({ timeout: 30_000 });
      await expect(rotateBtn).toBeEnabled({ timeout: 30_000 });
      const panelAlert = page.locator('[role="alert"]');
      if (await panelAlert.isVisible().catch(() => false)) {
        const alertText = await panelAlert.textContent();
        const keyState = await readRouterKeys(descriptor.fakeRouterUrl);
        const reqs = await readRouterRequests(descriptor.fakeRouterUrl);
        const curState = await readProfileState(descriptor.controlUrl);
        const logRes = await fetch(`${descriptor.controlUrl}/gateway-log`).then((r) => r.text());
        throw new Error(
          `Rotate client key surfaced alert: ${alertText} | fakeRouterUrl=${descriptor.fakeRouterUrl} | provider=${JSON.stringify(curState.provider)} | keys=${JSON.stringify(keyState)} | reqs=${JSON.stringify(reqs)} | log=${logRes.slice(-2000)}`,
        );
      }
      await expect(page.getByText(/Router client key rotated/i)).toBeVisible({ timeout: 15_000 });
      await capture(page, "05-router-settings-minted-rotated.png");
      await page.keyboard.press("Escape");

      // Fake router A must have added a new key, removed KEY_MINTED_ONE, and seen zero 401s.
      const routerKeyState = await readRouterKeys(descriptor.fakeRouterUrl);
      expect(routerKeyState.mgmtWrites).toEqual(["add", "delete"]);
      expect(routerKeyState.keys).not.toContain(descriptor.keyMintedOne);
      const addedKeys = routerKeyState.keys.filter(
        (k) => k !== descriptor.keyOne && k !== descriptor.keyTwo && k !== descriptor.keyThree,
      );
      expect(addedKeys).toHaveLength(1);
      freshMintedKey = addedKeys[0]!;

      const postState = await readProfileState(descriptor.controlUrl);
      expect(postState.ownerBilling).toMatchObject({
        default: { mode: "flat_rate" },
        models: { "claude-sonnet-5-5": { mode: "free" } },
      });

      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testRes = await triggerLiveRouterTest(descriptor.controlUrl);
      const reqs = await readRouterRequests(descriptor.fakeRouterUrl);
      const authReqs = reqs.filter((r) => r.auth !== null);
      expect(authReqs.length, `testRes=${JSON.stringify(testRes)} reqs=${JSON.stringify(reqs)}`).toBeGreaterThan(0);
      expect(authReqs.every((r) => r.auth === `Bearer ${freshMintedKey}` && r.status === 200)).toBe(true);
      expect(reqs.some((r) => r.status === 401)).toBe(false);
    });

    await test.step("5. Different-address replace confirm: Keep existing makes zero writes; Replace connection cuts over to router B", async () => {
      const beforeGet = await readProvidersGet(descriptor.controlUrl);
      const fingerprintBeforeNo = (beforeGet.replaceConfirm as { fingerprint?: string } | undefined)?.fingerprint;
      expect(fingerprintBeforeNo).toBeTruthy();

      await openCliProxyChooser();
      await fillAndSubmitRouterForm(descriptor.fakeRouterBUrl, descriptor.keyB);

      const confirmPanel = page.locator("[data-router-replace-confirm]");
      await expect(confirmPanel).toBeVisible({ timeout: 20_000 });
      await expect(confirmPanel).toContainText(descriptor.fakeRouterUrl);
      await expect(confirmPanel).toContainText("loses its places and billing settings");
      await capture(page, "06-different-address-replace-confirm.png");

      // Keep existing -> returns to form / makes zero writes.
      await page.locator("[data-router-replace-keep]").click();
      await expect(confirmPanel).toBeHidden({ timeout: 10_000 });
      await closeDialog();

      const afterNoGet = await readProvidersGet(descriptor.controlUrl);
      expect((afterNoGet.replaceConfirm as { fingerprint?: string } | undefined)?.fingerprint).toBe(fingerprintBeforeNo);

      await clearRouterRequests(descriptor.fakeRouterUrl);
      const keepTest = await triggerLiveRouterTest(descriptor.controlUrl);
      expect(keepTest.ok, `keepTest=${JSON.stringify(keepTest)}`).toBe(true);
      const keepReqs = (await readRouterRequests(descriptor.fakeRouterUrl)).filter((r) => r.auth !== null);
      expect(keepReqs.length).toBeGreaterThan(0);
      expect(keepReqs.every((r) => r.auth === `Bearer ${freshMintedKey}` && r.status === 200)).toBe(true);

      // Now proceed with Replace connection to router B (KEY_B).
      await clearRouterRequests(descriptor.fakeRouterBUrl);
      await openCliProxyChooser();
      await fillAndSubmitRouterForm(descriptor.fakeRouterBUrl, descriptor.keyB);
      await expect(confirmPanel).toBeVisible({ timeout: 20_000 });
      await page.locator("[data-router-replace-proceed]").click();

      await expect(page.getByText(`CLIProxyAPI (${descriptor.fakeRouterBUrl}) is connected`, { exact: false })).toBeVisible({
        timeout: 30_000,
      });
      await capture(page, "07-replaced-to-router-b.png");
      await closeDialog();

      await clearRouterRequests(descriptor.fakeRouterBUrl);
      const testB = await triggerLiveRouterTest(descriptor.controlUrl);
      expect(testB.ok, `testB=${JSON.stringify(testB)}`).toBe(true);
      const reqsB = (await readRouterRequests(descriptor.fakeRouterBUrl)).filter((r) => r.auth !== null);
      expect(reqsB.length).toBeGreaterThan(0);
      expect(reqsB.every((r) => r.auth === `Bearer ${descriptor.keyB}` && r.status === 200)).toBe(true);
      expect(reqsB.some((r) => r.auth === `Bearer ${freshMintedKey}`)).toBe(false);
    });

    const confirmReplaceTo = async (routerUrl: string, keyValue: string) => {
      await openCliProxyChooser();
      await fillAndSubmitRouterForm(routerUrl, keyValue);
      const confirmPanel = page.locator("[data-router-replace-confirm]");
      await expect(confirmPanel).toBeVisible({ timeout: 20_000 });
      await page.locator("[data-router-replace-proceed]").click();
      try {
        await expect(page.getByText(`CLIProxyAPI (${routerUrl}) is connected`, { exact: false })).toBeVisible({
          timeout: 15_000,
        });
      } catch (err) {
        const dialogText = await page
          .getByRole("dialog")
          .first()
          .textContent()
          .catch(() => "<no dialog>");
        const curState = await readProfileState(descriptor.controlUrl).catch(() => null);
        throw new Error(
          `confirmReplaceTo(${routerUrl}) failed: ${err instanceof Error ? err.message : String(err)} | dialogText=${JSON.stringify(dialogText)} | connectPayloads=${JSON.stringify(connectPayloads)} | pageErrors=${JSON.stringify(pageErrors)} | provider=${JSON.stringify(curState?.provider)}`,
        );
      }
      await closeDialog();
    };

    await test.step("6. Same-key move (B -> A with KEY_TWO) and B -> A -> B return still reach each router with HTTP 200", async () => {
      // Same-address rotate on router B to KEY_TWO first, then move to router A keeping KEY_TWO.
      await openCliProxyChooser();
      await fillAndSubmitRouterForm(descriptor.fakeRouterBUrl, descriptor.keyTwo);
      await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 30_000 });

      await confirmReplaceTo(descriptor.fakeRouterUrl, descriptor.keyTwo);
      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testSameKey = await triggerLiveRouterTest(descriptor.controlUrl);
      expect(testSameKey.ok, `testSameKey=${JSON.stringify(testSameKey)}`).toBe(true);
      const reqsSameKey = (await readRouterRequests(descriptor.fakeRouterUrl)).filter((r) => r.auth !== null);
      expect(reqsSameKey.length).toBeGreaterThan(0);
      expect(reqsSameKey.every((r) => r.auth === `Bearer ${descriptor.keyTwo}` && r.status === 200)).toBe(true);

      // Move to router B (KEY_B), then back to router A (KEY_ONE) -> un-retired and 200 on A.
      await confirmReplaceTo(descriptor.fakeRouterBUrl, descriptor.keyB);
      await confirmReplaceTo(descriptor.fakeRouterUrl, descriptor.keyOne);
      await clearRouterRequests(descriptor.fakeRouterUrl);
      const testReturn = await triggerLiveRouterTest(descriptor.controlUrl);
      expect(testReturn.ok, `testReturn=${JSON.stringify(testReturn)}`).toBe(true);
      const reqsReturn = (await readRouterRequests(descriptor.fakeRouterUrl)).filter((r) => r.auth !== null);
      expect(reqsReturn.length).toBeGreaterThan(0);
      expect(reqsReturn.every((r) => r.auth === `Bearer ${descriptor.keyOne}` && r.status === 200)).toBe(true);
    });

    await context.close();
  });
});
