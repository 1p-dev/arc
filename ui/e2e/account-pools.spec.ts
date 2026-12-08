import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Done Gate for account pool membership and Claude OAuth sign-in
 * (T-1208 / D-1207).
 *
 * Boots one real full-boot Player One runtime plus the real Accounts UI and
 * fakes ONLY Anthropic's OAuth HTTP surface via a test-only preload seam
 * (`runtime/test/account-pools/fake-anthropic-oauth.preload.mjs`, loaded only
 * by `runtime/test/account-pools/account-pools-ui.harness.ts` through
 * `NODE_OPTIONS="--import=..."`).
 *
 * Opt-in, because it boots one full runtime and a browser:
 *
 *   PLAYWRIGHT_ACCOUNT_POOLS=1 \
 *   ACCOUNT_POOLS_SHOT_DIR=/tmp/account-pools-shots \
 *   npm run e2e -- account-pools.spec.ts
 *
 * Hold the shared `test-runner` lock while running.
 */

const ENABLED = process.env.PLAYWRIGHT_ACCOUNT_POOLS === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "account-pools", "account-pools-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR = process.env.ACCOUNT_POOLS_SHOT_DIR ?? path.join(here, "..", "test-results", "account-pools");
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
};

type PoolRow = {
  id: string;
  name: string;
  isDefault: boolean;
  accountOrder: string[];
  accountCount: number;
};

type PoolsListPayload = {
  pools: PoolRow[];
  defaultPoolId: string;
};

type OnboardStatusPayload = {
  hasCredentials?: boolean;
  providers?: Array<{ id?: string; profileId?: string; provider?: string }>;
};

let harness: ChildProcessWithoutNullStreams | undefined;
let envInfo: HarnessDescriptor;
let shot = 0;

async function capture(page: Page, name: string): Promise<void> {
  // Wait for any visible dialog / alertdialog open animation (fade + zoom) to
  // settle so shots never capture a mid-transition translucent panel.
  const openDialogs = page.locator('[role="alertdialog"], [role="dialog"]');
  const count = await openDialogs.count();
  for (let i = 0; i < count; i += 1) {
    const dlg = openDialogs.nth(i);
    if (await dlg.isVisible()) {
      await expect(dlg).toHaveCSS("opacity", "1", { timeout: 5_000 });
    }
  }
  await page
    .waitForFunction(
      () =>
        document.getAnimations().every((anim) => {
          if (anim.playState !== "running") return true;
          const timing = anim.effect?.getTiming();
          return timing?.iterations === Infinity;
        }),
      undefined,
      { timeout: 5_000 },
    )
    .catch(() => {});
  shot += 1;
  await page.screenshot({
    path: path.join(SHOT_DIR, `${String(shot).padStart(2, "0")}-${name}.png`),
    fullPage: true,
  });
}

async function mkdtempDir(): Promise<string> {
  const dir = path.join(tmpdir(), `account-pools-ui-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function startHarness(): Promise<HarnessDescriptor> {
  const existing = process.env.ACCOUNT_POOLS_HARNESS_JSON;
  if (existing) {
    return JSON.parse(await readFile(existing, "utf8")) as HarnessDescriptor;
  }

  const descriptorPath = path.join(await mkdtempDir(), "harness.json");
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
      reject(new Error(`account-pools harness exited with ${code}:\n${out.slice(-4000)}`));
    });
  });

  await ready;
  return JSON.parse(await readFile(descriptorPath, "utf8")) as HarnessDescriptor;
}

async function readPools(): Promise<PoolsListPayload> {
  const res = await fetch(`${envInfo.controlUrl}/pools`);
  expect(res.ok, `GET /pools failed (${res.status})`).toBe(true);
  return (await res.json()) as PoolsListPayload;
}

async function readOnboardStatus(): Promise<OnboardStatusPayload> {
  const res = await fetch(`${envInfo.controlUrl}/onboard-status`);
  expect(res.ok, `GET /onboard-status failed (${res.status})`).toBe(true);
  return (await res.json()) as OnboardStatusPayload;
}

function connectedProfileIds(status: OnboardStatusPayload): string[] {
  return (status.providers ?? [])
    .map((row) => row.id ?? row.profileId ?? "")
    .filter((id) => id.length > 0);
}

async function readFakeExchanges(): Promise<{ count: number; exchanges: Array<{ codeTag: string; email: string }> }> {
  const res = await fetch(`${envInfo.fakeOAuthUrl}/control/exchanges`);
  expect(res.ok, `GET /control/exchanges failed (${res.status})`).toBe(true);
  return (await res.json()) as { count: number; exchanges: Array<{ codeTag: string; email: string }> };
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
  await expect(
    page.locator("[data-pool-header-strip]"),
    "Accounts page never showed the pool header strip",
  ).toBeVisible({ timeout: 90_000 });
  await expect(page.locator(`[data-pool-tab="${envInfo.g1PoolId}"]`)).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-pool-tab="default"]')).toBeVisible({ timeout: 30_000 });
  return page;
}

async function selectPoolTab(page: Page, poolId: string): Promise<void> {
  const tab = page.locator(`[data-pool-tab="${poolId}"]`);
  await tab.click();
  await expect(tab).toHaveAttribute("aria-selected", "true");
}

async function signInFakeClaude(
  page: Page,
  codeTag: string,
  shotPrefix: string,
): Promise<{ profileId: string; email: string }> {
  const expectedEmail = `${codeTag}@fake-anthropic.test`;

  await page.getByRole("button", { name: "Add an account" }).click();
  const dialog = page.locator("[data-add-account-dialog]");
  await expect(dialog).toBeVisible({ timeout: 15_000 });

  const claudeCard = dialog.locator('[data-provider-card="claude-code"]');
  await expect(claudeCard).toBeVisible({ timeout: 15_000 });
  await claudeCard.click();

  // Real `onboard.oauth.start` must succeed and open the code-copy flow.
  const codeInput = dialog.getByLabel("Your Authorization Code");
  await expect(codeInput).toBeVisible({ timeout: 30_000 });

  const termsBox = dialog.locator('[data-provider-data-terms] input[type="checkbox"]');
  if (await termsBox.isVisible() && !(await termsBox.isChecked())) {
    await termsBox.check();
  }

  await capture(page, `${shotPrefix}-oauth-form`);

  await codeInput.fill(codeTag);
  const completeBtn = dialog.getByRole("button", { name: "Complete setup" });
  await expect(completeBtn).toBeEnabled();
  await completeBtn.click();

  // Wait for the real `onboard.oauth.callback` to store the profile and reach the Used-for step.
  const lastStep = dialog.locator("[data-last-step]");
  await expect(lastStep).toBeVisible({ timeout: 30_000 });
  const profileId = (await lastStep.getAttribute("data-last-step")) ?? "";
  expect(profileId, "expected stored profile to be under anthropic:").toMatch(/^anthropic:/);

  await capture(page, `${shotPrefix}-connected-last-step`);

  const useAutoBtn = lastStep.getByRole("button", { name: "Use automatically" });
  if (await useAutoBtn.isVisible() && (await useAutoBtn.isEnabled())) {
    await useAutoBtn.click();
  } else {
    await dialog.locator("[data-add-account-close]").click();
  }
  await expect(dialog).toBeHidden({ timeout: 30_000 });

  const exchanges = await readFakeExchanges();
  expect(
    exchanges.exchanges.some((ex) => ex.codeTag === codeTag && ex.email === expectedEmail),
    `fake Anthropic token server did not receive token exchange for ${codeTag}`,
  ).toBe(true);

  return { profileId, email: expectedEmail };
}

async function addAccountToPoolInSettings(
  page: Page,
  poolId: string,
  accountEmail: string,
  shotName: string,
): Promise<void> {
  await selectPoolTab(page, poolId);
  await page.locator("[data-pool-settings-trigger]").click();
  const modal = page.locator("[data-pool-settings-modal]");
  await expect(modal).toBeVisible({ timeout: 15_000 });

  const checklist = modal.locator("[data-pool-accounts-checklist]");
  await expect(checklist).toBeVisible({ timeout: 15_000 });
  const checkbox = checklist.getByRole("checkbox", { name: new RegExp(`^Include .*${accountEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) });
  await expect(checkbox).toBeVisible({ timeout: 15_000 });
  if ((await checkbox.getAttribute("data-state")) !== "checked") {
    await checkbox.click();
  }
  await expect(checkbox).toHaveAttribute("data-state", "checked");
  await capture(page, shotName);

  await modal.locator("[data-pool-save-button]").click();
  await expect(modal).toBeHidden({ timeout: 30_000 });
}

/**
 * Open the account's details window from the currently selected pool and press
 * its Remove action.
 *
 * - On the fix head: presses `[data-account-remove-from-pool]` (`Remove from <pool>`),
 *   which opens `PoolMembershipDialog`, then confirms with `[data-pool-membership-confirm]`.
 * - On unfixed main (`15a1b62b40`): falls back to the red `Remove` -> `Confirm remove`
 *   pill inside `[data-provider-detail-actions]`, reproducing Frank's exact clicks so
 *   the post-condition assertions fail red at main.
 */
async function removeFromOpenPoolInDetailsWindow(
  page: Page,
  profileId: string,
  shotPrefix: string,
): Promise<void> {
  const row = page.locator(`[data-routing-row="${profileId}"]`);
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.getByRole("button", { name: /: details$/ }).click();

  const actions = page.locator(`[data-provider-detail-actions="${profileId}"]`);
  await expect(actions).toBeVisible({ timeout: 30_000 });
  await capture(page, `${shotPrefix}-details-open`);

  const poolRemoveBtn = actions.locator(`[data-account-remove-from-pool="${profileId}"]`);
  if (await poolRemoveBtn.isVisible()) {
    await poolRemoveBtn.click();
    const removeDialog = page.locator('[data-pool-membership-dialog="remove"]');
    await expect(removeDialog).toBeVisible({ timeout: 15_000 });
    await capture(page, `${shotPrefix}-remove-dialog`);
    await removeDialog.locator("[data-pool-membership-confirm]").click();
    await expect(removeDialog).toBeHidden({ timeout: 30_000 });
  } else {
    // Unfixed main: two-click red Remove -> Confirm remove pill (full disconnect).
    await actions.getByRole("button", { name: /^Remove$/ }).click();
    const confirmBtn = actions.getByRole("button", { name: /^Confirm remove$/ });
    await expect(confirmBtn).toBeVisible({ timeout: 5_000 });
    await capture(page, `${shotPrefix}-main-confirm-remove`);
    await confirmBtn.click();
  }
}

test.describe("account pools membership and Claude OAuth sign-in (T-1208)", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_ACCOUNT_POOLS=1; this boots a full runtime");

  test.beforeAll(async () => {
    test.setTimeout(BOOT_TIMEOUT_MS + 60_000);
    await mkdir(SHOT_DIR, { recursive: true });
    await rm(SHOT_DIR, { recursive: true, force: true });
    await mkdir(SHOT_DIR, { recursive: true });
    envInfo = await startHarness();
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

  test("case 1: signing in via Claude card with G1 open lands in G1 only, not Default", async ({ browser }) => {
    test.setTimeout(3 * 60 * 1000);
    const context = await browser.newContext();
    try {
      const page = await openAccountsPage(context);
      await selectPoolTab(page, envInfo.g1PoolId);
      await capture(page, "case1-g1-open-before-add");

      const { profileId } = await signInFakeClaude(page, "g1-only", "case1");

      // Wait briefly for the page and runtime pool membership to settle.
      await expect
        .poll(async () => {
          const { pools } = await readPools();
          return pools.some((p) => p.accountOrder.includes(profileId));
        }, { timeout: 15_000 })
        .toBe(true);

      const { pools } = await readPools();
      const g1 = pools.find((p) => p.id === envInfo.g1PoolId);
      const defaultPool = pools.find((p) => p.id === "default");

      expect(g1?.accountOrder ?? [], `expected ${profileId} in G1`).toContain(profileId);
      expect(defaultPool?.accountOrder ?? [], `expected ${profileId} NOT in Default`).not.toContain(profileId);

      // Verify on screen: visible in G1, absent in Default.
      await selectPoolTab(page, envInfo.g1PoolId);
      await expect(page.locator(`[data-routing-row="${profileId}"]`)).toBeVisible({ timeout: 15_000 });
      await capture(page, "case1-g1-contains-account");

      await selectPoolTab(page, "default");
      await expect(page.locator(`[data-routing-row="${profileId}"]`)).toHaveCount(0);
      await capture(page, "case1-default-excludes-account");
    } finally {
      await context.close();
    }
  });

  test("case 2: Frank's sequence — sign in on Default, add to G1 in Pool settings, Remove from details window keeps it in G1", async ({ browser }) => {
    test.setTimeout(3 * 60 * 1000);
    const context = await browser.newContext();
    try {
      const page = await openAccountsPage(context);
      await selectPoolTab(page, "default");

      const { profileId, email } = await signInFakeClaude(page, "franks-seq", "case2");

      await expect
        .poll(async () => (await readPools()).pools.find((p) => p.id === "default")?.accountOrder ?? [], { timeout: 15_000 })
        .toContain(profileId);

      await addAccountToPoolInSettings(page, envInfo.g1PoolId, email, "case2-g1-settings-checked");

      const beforeRemove = await readPools();
      expect(beforeRemove.pools.find((p) => p.id === "default")?.accountOrder ?? []).toContain(profileId);
      expect(beforeRemove.pools.find((p) => p.id === envInfo.g1PoolId)?.accountOrder ?? []).toContain(profileId);

      await selectPoolTab(page, "default");
      await removeFromOpenPoolInDetailsWindow(page, profileId, "case2");

      await expect
        .poll(async () => (await readPools()).pools.find((p) => p.id === "default")?.accountOrder ?? [], { timeout: 20_000 })
        .not.toContain(profileId);

      const afterPools = await readPools();
      const afterStatus = await readOnboardStatus();

      expect(
        afterPools.pools.find((p) => p.id === envInfo.g1PoolId)?.accountOrder ?? [],
        `expected ${profileId} to stay in G1 after removing from Default`,
      ).toContain(profileId);
      expect(
        connectedProfileIds(afterStatus),
        `expected ${profileId} to remain connected after removing from Default`,
      ).toContain(profileId);

      await selectPoolTab(page, envInfo.g1PoolId);
      await expect(page.locator(`[data-routing-row="${profileId}"]`)).toBeVisible({ timeout: 15_000 });
      await capture(page, "case2-still-in-g1");
    } finally {
      await context.close();
    }
  });

  test("case 3: stale tab — Remove pressed in a second page loaded before the G1 update still keeps it in G1", async ({ browser }) => {
    test.setTimeout(3 * 60 * 1000);
    const mainContext = await browser.newContext();
    const staleContext = await browser.newContext();
    try {
      const page1 = await openAccountsPage(mainContext);
      await selectPoolTab(page1, "default");

      const { profileId, email } = await signInFakeClaude(page1, "stale-tab", "case3");

      await expect
        .poll(async () => (await readPools()).pools.find((p) => p.id === "default")?.accountOrder ?? [], { timeout: 15_000 })
        .toContain(profileId);

      // Load second tab on Default BEFORE the account is added to G1.
      const stalePage = await openAccountsPage(staleContext);
      await selectPoolTab(stalePage, "default");
      await expect(stalePage.locator(`[data-routing-row="${profileId}"]`)).toBeVisible({ timeout: 15_000 });
      await capture(stalePage, "case3-stale-tab-before-g1");

      // Page 1 adds the account to G1 via Pool settings; stalePage is never reloaded.
      await addAccountToPoolInSettings(page1, envInfo.g1PoolId, email, "case3-page1-added-to-g1");
      await expect
        .poll(async () => (await readPools()).pools.find((p) => p.id === envInfo.g1PoolId)?.accountOrder ?? [], { timeout: 15_000 })
        .toContain(profileId);

      // Press Remove from the details window in the stale tab.
      await removeFromOpenPoolInDetailsWindow(stalePage, profileId, "case3-stale");

      await expect
        .poll(async () => (await readPools()).pools.find((p) => p.id === "default")?.accountOrder ?? [], { timeout: 20_000 })
        .not.toContain(profileId);

      const afterPools = await readPools();
      const afterStatus = await readOnboardStatus();

      expect(
        afterPools.pools.find((p) => p.id === envInfo.g1PoolId)?.accountOrder ?? [],
        `expected ${profileId} to stay in G1 after stale-tab Remove from Default`,
      ).toContain(profileId);
      expect(
        connectedProfileIds(afterStatus),
        `expected ${profileId} to remain connected after stale-tab Remove from Default`,
      ).toContain(profileId);

      await selectPoolTab(page1, envInfo.g1PoolId);
      await expect(page1.locator(`[data-routing-row="${profileId}"]`)).toBeVisible({ timeout: 15_000 });
      await capture(page1, "case3-still-in-g1");
    } finally {
      await staleContext.close();
      await mainContext.close();
    }
  });

  test("case 4: last pool from row menu — one dialog names the pool and says it disconnects, then disconnected", async ({ browser }) => {
    test.setTimeout(3 * 60 * 1000);
    const context = await browser.newContext();
    try {
      const page = await openAccountsPage(context);
      await selectPoolTab(page, "default");

      const { profileId } = await signInFakeClaude(page, "last-pool", "case4");

      await expect
        .poll(async () => {
          const { pools } = await readPools();
          return pools.filter((p) => p.accountOrder.includes(profileId)).map((p) => p.id);
        }, { timeout: 15_000 })
        .toEqual(["default"]);

      await selectPoolTab(page, "default");
      const row = page.locator(`[data-routing-row="${profileId}"]`);
      await expect(row).toBeVisible({ timeout: 15_000 });

      // Open the row options menu (grip menu when multiple rows exist, else bare options button).
      const grip = row.locator(`[data-routing-grip="${profileId}"]`);
      if (await grip.isVisible()) {
        await grip.focus();
        await grip.press("Enter");
      } else {
        await row.getByRole("button", { name: /^Options for / }).click();
      }

      const removeItem = page.getByRole("menuitem", { name: "Remove from Default Pool" });
      await expect(removeItem).toBeVisible({ timeout: 10_000 });
      await removeItem.click();

      // Expect ONE dialog naming Default Pool and warning that it disconnects the account.
      const dialogs = page.getByRole("alertdialog");
      await expect(dialogs).toHaveCount(1);
      const dialog = page.locator('[data-pool-membership-dialog="remove"]');
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      await expect(dialog).toContainText("Default Pool is the only pool it's in.");
      await expect(dialog.locator("[data-last-pool-warning]")).toContainText(
        "This is its last pool, so this disconnects the account.",
      );
      const confirmBtn = dialog.locator("[data-pool-membership-confirm]");
      await expect(confirmBtn).toHaveText("Disconnect");
      await capture(page, "case4-last-pool-dialog");

      await confirmBtn.click();
      await expect(dialog).toBeHidden({ timeout: 30_000 });

      // Disconnected from onboard.status, every pool, and the screen.
      await expect
        .poll(async () => connectedProfileIds(await readOnboardStatus()), { timeout: 20_000 })
        .not.toContain(profileId);

      const afterPools = await readPools();
      for (const pool of afterPools.pools) {
        expect(pool.accountOrder, `expected ${profileId} gone from ${pool.id}`).not.toContain(profileId);
      }

      await expect(page.locator(`[data-routing-row="${profileId}"]`)).toHaveCount(0);
      await capture(page, "case4-disconnected");
    } finally {
      await context.close();
    }
  });
});
