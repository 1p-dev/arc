import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright proof for T-1209: disconnecting a provider's last account through the real
 * Accounts UI confirms every `1p.json` entry (`models.providers.<id>`, `auth.profiles.<id>`) and leaves
 * no trace in `1p.json`, any agent's `models.json`, or `providers.db`.
 *
 * Uses a fake Anthropic OAuth account (never a real sign-in) against the real full-boot Player One
 * runtime and real Accounts UI.
 *
 * Opt-in, because it boots one full runtime and a browser:
 *
 *   PLAYWRIGHT_DISCONNECT_1P_JSON=1 \
 *   DISCONNECT_SHOT_DIR=/tmp/disconnect-1p-json-shots \
 *   npm run e2e -- disconnect-1p-json.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_DISCONNECT_1P_JSON === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "account-pools", "account-pools-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR = process.env.DISCONNECT_SHOT_DIR ?? path.join(here, "..", "test-results", "disconnect-1p-json");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type HarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  logPath: string;
  fakeOAuthUrl: string;
  controlUrl: string;
  g1PoolId: string;
  stateDir: string;
  configPath: string;
};

let harness: ChildProcessWithoutNullStreams | undefined;
let envInfo: HarnessDescriptor;
let shot = 0;

async function capture(page: Page, name: string): Promise<void> {
  const openDialogs = page.locator('[role="alertdialog"], [role="dialog"]');
  const count = await openDialogs.count();
  for (let i = 0; i < count; i += 1) {
    const dlg = openDialogs.nth(i);
    if (await dlg.isVisible()) {
      await expect(dlg).toHaveCSS("opacity", "1", { timeout: 5_000 });
    }
  }
  shot += 1;
  await page.screenshot({
    path: path.join(SHOT_DIR, `${String(shot).padStart(2, "0")}-${name}.png`),
    fullPage: true,
  });
}

async function startHarness(): Promise<HarnessDescriptor> {
  const existing = process.env.ACCOUNT_POOLS_HARNESS_JSON;
  if (existing) {
    return JSON.parse(await readFile(existing, "utf8")) as HarnessDescriptor;
  }
  const dir = path.join(tmpdir(), `disconnect-1p-json-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const descriptorPath = path.join(dir, "harness.json");
  const child = spawn(process.execPath, [TSX_CLI, HARNESS, descriptorPath], {
    cwd: path.join(REPO_ROOT, "runtime"),
    env: { ...process.env },
    detached: true,
  });
  harness = child;

  const ready = new Promise<void>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(
      () => reject(new Error(`harness did not come up in ${BOOT_TIMEOUT_MS}ms:\n${out.slice(-4000)}`)),
      BOOT_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("account-pools-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`harness exited with ${code}:\n${out.slice(-4000)}`));
    });
  });

  await ready;
  return JSON.parse(await readFile(descriptorPath, "utf8")) as HarnessDescriptor;
}

async function controlRpc<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${envInfo.controlUrl}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  expect(res.ok, `POST /rpc ${method} failed (${res.status})`).toBe(true);
  return (await res.json()) as T;
}

async function openAccountsPage(context: BrowserContext): Promise<Page> {
  const minted = await fetch(`${envInfo.httpUrl}/__jobs__/device-bootstrap/issue`, {
    method: "POST",
    headers: { authorization: `Bearer ${envInfo.gatewayToken}` },
  });
  expect(minted.ok, `runtime refused to mint bootstrap token (${minted.status})`).toBe(true);
  const { token } = (await minted.json()) as { token: string };

  await context.addInitScript(
    ([wsUrl, bootstrapToken]) => {
      if (!window.localStorage.getItem("oc:gateway")) {
        window.localStorage.setItem(
          "oc:gateway",
          JSON.stringify({
            url: wsUrl,
            token: "",
            bootstrapToken,
            sessionKey: "team-agent-main",
            language: "English",
            sidecarUrl: "",
            sidecarToken: "",
          }),
        );
      }
    },
    [envInfo.wsUrl, token] as const,
  );

  const page = await context.newPage();
  await page.goto("/admin/accounts", { waitUntil: "domcontentloaded" });
  await expect(page.locator("[data-pool-header-strip]")).toBeVisible({ timeout: 90_000 });
  return page;
}

async function findAllModelsJsonPaths(stateDir: string): Promise<string[]> {
  const agentsRoot = path.join(stateDir, "agents");
  const out: string[] = [];
  let entries;
  try {
    entries = await readdir(agentsRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(agentsRoot, entry.name, "agent", "models.json");
    try {
      await readFile(candidate, "utf8");
      out.push(candidate);
    } catch {
      // agent has no models.json
    }
  }
  return out;
}

test.describe("T-1209: real Accounts click disconnect removes 1p.json, models.json, and providers.db", () => {
  test.skip(!ENABLED, "Set PLAYWRIGHT_DISCONNECT_1P_JSON=1 to run against a full-boot Player One runtime.");
  test.setTimeout(BOOT_TIMEOUT_MS);

  test.beforeAll(async () => {
    test.setTimeout(BOOT_TIMEOUT_MS + 60_000);
    await rm(SHOT_DIR, { recursive: true, force: true });
    await mkdir(SHOT_DIR, { recursive: true });
    envInfo = await startHarness();
  });

  test.afterAll(async () => {
    test.setTimeout(180_000);
    if (harness && harness.pid && harness.exitCode === null) {
      try {
        process.kill(-harness.pid, "SIGTERM");
      } catch {
        harness.kill("SIGTERM");
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            if (harness?.pid) process.kill(-harness.pid, "SIGKILL");
          } catch {
            // already gone
          }
          resolve();
        }, 15_000);
        harness?.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });

  test("fake account connect + 1p.json provider row -> real Accounts click disconnect confirms 1p.json entries and leaves zero trace", async ({
    context,
  }) => {
    const consoleErrors: string[] = [];
    const page = await openAccountsPage(context);
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => consoleErrors.push(String(err)));

    // 1. Connect a fake Anthropic OAuth account through the real Add an account flow.
    // With several pools the open pool's Add account lists the connected accounts first; a new one is under them.
    await page.locator("[data-pool-add-account]").click();
    await page.locator("[data-pool-connect-new-account]").click();
    const dialog = page.locator("[data-add-account-dialog]");
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await dialog.locator('[data-provider-card="claude-code"]').click();

    const codeInput = dialog.getByLabel("Your Authorization Code");
    await expect(codeInput).toBeVisible({ timeout: 30_000 });
    const termsBox = dialog.locator('[data-provider-data-terms] input[type="checkbox"]');
    if ((await termsBox.isVisible()) && !(await termsBox.isChecked())) {
      await termsBox.check();
    }
    await codeInput.fill("t1209-fake");
    await dialog.getByRole("button", { name: "Complete setup" }).click();

    const lastStep = dialog.locator("[data-last-step]");
    await expect(lastStep).toBeVisible({ timeout: 30_000 });
    const profileId = (await lastStep.getAttribute("data-last-step")) ?? "";
    expect(profileId).toMatch(/^anthropic:/);
    const useAutoBtn = lastStep.getByRole("button", { name: "Use automatically" });
    if ((await useAutoBtn.isVisible()) && (await useAutoBtn.isEnabled())) {
      await useAutoBtn.click();
    } else {
      await dialog.locator("[data-add-account-close]").click();
    }
    await expect(dialog).toBeHidden({ timeout: 30_000 });

    // 2. Also declare models.providers.anthropic in 1p.json (the exact T-1209 state where a provider
    //    has both auth.profiles.<id> and models.providers.<id> in 1p.json) and materialize models.json.
    const cfgSnap = await controlRpc<{ hash?: string }>("config.get", {});
    await controlRpc("config.patch", {
      raw: JSON.stringify({
        models: {
          providers: {
            anthropic: {
              baseUrl: "https://api.anthropic.com",
              api: "anthropic-messages",
              models: [
                {
                  id: "claude-sonnet-5-5",
                  name: "Claude Sonnet 5.5 (1p.json test)",
                  api: "anthropic-messages",
                  reasoning: true,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 200000,
                  maxTokens: 16384,
                },
              ],
            },
          },
        },
      }),
      baseHash: cfgSnap.hash,
      acknowledged_skills_loaded: true,
    });
    await controlRpc("models.list", {});

    // Verify 1p.json holds both models.providers.anthropic and auth.profiles.<profileId> BEFORE disconnect.
    const beforeCfg = JSON.parse(await readFile(envInfo.configPath, "utf8")) as {
      models?: { providers?: Record<string, unknown> };
      auth?: { profiles?: Record<string, unknown> };
    };
    expect(beforeCfg.models?.providers?.anthropic).toBeDefined();
    expect(beforeCfg.auth?.profiles?.[profileId]).toBeDefined();

    // 3. Click the account row in Accounts -> Disconnect -> confirm pool -> confirm 1p.json entries dialog!
    const row = page.locator(`[data-routing-row="${profileId}"]`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await capture(page, "01-connected-before-disconnect");

    await row.getByRole("button", { name: /: details$/ }).click();
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();

    const poolDialog = page.locator('[data-pool-membership-dialog="disconnect"]');
    await expect(poolDialog).toBeVisible({ timeout: 15_000 });
    await capture(page, "02-pool-disconnect-dialog");
    await poolDialog.locator("[data-pool-membership-confirm]").click();

    // T-1209: the 1p.json confirm dialog appears naming both models.providers.anthropic and auth.profiles.<profileId>.
    const cfgDialog = page.locator("[data-disconnect-config-entries]");
    await expect(cfgDialog).toBeVisible({ timeout: 15_000 });
    await expect(cfgDialog).toContainText("models.providers.anthropic");
    await expect(cfgDialog).toContainText(`auth.profiles.${profileId}`);
    await capture(page, "03-config-entries-confirm-dialog");

    await cfgDialog.getByRole("button", { name: "Disconnect and remove" }).click();
    await expect(cfgDialog).toBeHidden({ timeout: 15_000 });
    await expect(row).toBeHidden({ timeout: 30_000 });
    await capture(page, "04-after-disconnect");

    // 4. Verify ZERO trace in 1p.json, providers.db, and every agent's models.json (even after models.list rebuild).
    const afterCfg = JSON.parse(await readFile(envInfo.configPath, "utf8")) as {
      models?: { providers?: Record<string, unknown> };
      auth?: { profiles?: Record<string, unknown>; order?: Record<string, unknown> };
    };
    expect(afterCfg.models?.providers?.anthropic).toBeUndefined();
    expect(afterCfg.auth?.profiles?.[profileId]).toBeUndefined();
    expect(afterCfg.auth?.order?.anthropic).toBeUndefined();

    const providersList = await controlRpc<{ providers?: Array<{ id: string }> }>("providers.list", {});
    expect((providersList.providers ?? []).some((p) => p.id === "anthropic")).toBe(false);

    await controlRpc("models.flushCaches", {});
    await controlRpc("models.list", {});

    const modelsJsonPaths = await findAllModelsJsonPaths(envInfo.stateDir);
    for (const filePath of modelsJsonPaths) {
      const doc = JSON.parse(await readFile(filePath, "utf8")) as { providers?: Record<string, unknown> };
      expect(doc.providers?.anthropic, `stale anthropic block left in ${filePath}`).toBeUndefined();
    }

    expect(consoleErrors, `unexpected browser console/page errors: ${consoleErrors.join("\n")}`).toEqual([]);
  });
});
