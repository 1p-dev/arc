import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright spec for the unified account pool chooser (T-1208).
 *
 * Boots one real full-boot Player One runtime plus the real UI and fakes ONLY Anthropic's OAuth HTTP surface
 * (`runtime/test/account-pools/account-pools-ui.harness.ts`), then, with a fake Claude account signed in to pool G1 and
 * a project that allows only the Default Pool:
 * 1. Opens a chat in that project: the composer's pool chip is a quiet "Default".
 * 2. Opens Chat settings > Account pool (`?settings=account-pool`) and picks G1. G1 is outside the project's allowed
 *    pools, so the cross-payer question appears: Cancel changes nothing, Use G1 writes.
 * 3. Checks the chat now resolves on G1 as the chat's own pool (`routing.test` with the chat's key: `activePool`,
 *    `sessionPool`, and the session row's `poolId` and `poolAssignedBy`), that the chip reads "G1 · Chat", and that
 *    Inherit puts it back on the Default Pool.
 * 4. Sets an agent's default pool in Agent > Settings > Models, which asks first as the agent works in the Default
 *    Project (Cancel changes nothing, Use G1 writes), and checks it survives a reload.
 *
 * No model turn runs: the harness has no model to answer one, so "the chat runs on it" is what the chat's own route
 * resolves from its stored row, which is what a turn reads.
 *
 * Opt-in, because it boots one full runtime and a browser:
 *
 *   PLAYWRIGHT_ACCOUNT_POOLS=1 \
 *   ACCOUNT_POOLS_SHOT_DIR=/tmp/account-pool-chooser-shots \
 *   npm run e2e -- account-pool-chooser.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_ACCOUNT_POOLS === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "account-pools", "account-pools-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR = process.env.ACCOUNT_POOLS_SHOT_DIR ?? path.join(here, "..", "test-results", "account-pool-chooser");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;
const AGENT_ID = "general";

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

type ProjectRecord = { id: string; name: string };

let harness: ChildProcessWithoutNullStreams | undefined;
let envInfo: HarnessDescriptor;
let shot = 0;

async function capture(page: Page, name: string): Promise<void> {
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
  const dir = path.join(tmpdir(), `account-pool-chooser-ui-${Date.now()}`);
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
      reject(new Error(`account-pools harness exited with ${code}:\n${out.slice(-4000)}`));
    });
  });
  await ready;
  return JSON.parse(await readFile(descriptorPath, "utf8")) as HarnessDescriptor;
}

async function controlPost<T>(route: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${envInfo.controlUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.ok, `POST ${route} failed (${res.status}): ${text}`).toBe(true);
  return JSON.parse(text) as T;
}

async function controlGet<T>(route: string): Promise<T> {
  const res = await fetch(`${envInfo.controlUrl}${route}`);
  expect(res.ok, `GET ${route} failed (${res.status})`).toBe(true);
  return (await res.json()) as T;
}

async function createTestProject(name: string): Promise<ProjectRecord> {
  const data = await controlPost<{ project: ProjectRecord }>("/projects", { name });
  return data.project;
}

async function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
  return controlPost("/rpc", { method, params });
}

type RouteRead = {
  route?: { poolId?: string; poolName?: string };
  activePool?: { id?: string; source?: string; exists?: boolean };
  sessionPool?: { poolId?: string; assignedBy?: string } | null;
  projectPoolPolicy?: { effectiveAllowedPools?: string[] } | null;
};

async function readRoute(context: Record<string, unknown>): Promise<RouteRead> {
  return controlPost<RouteRead>("/routing-test", { context });
}

type SessionRow = { key?: string; poolId?: string; poolAssignedBy?: string; poolCoversChildren?: boolean };

/** The chat's own row as `sessions.list` projects it (a point query by key). */
async function readSessionRow(sessionKey: string): Promise<SessionRow> {
  const listed = (await rpc("sessions.list", { key: sessionKey })) as { sessions?: SessionRow[] };
  const row = (listed.sessions ?? []).find((entry) => entry.key === sessionKey || entry.key?.endsWith(sessionKey));
  expect(row, `sessions.list returned no row for ${sessionKey}`).toBeTruthy();
  return row as SessionRow;
}

async function seedBrowserSession(context: BrowserContext, selectedProjectId: string): Promise<void> {
  const minted = await fetch(`${envInfo.httpUrl}/__jobs__/device-bootstrap/issue`, {
    method: "POST",
    headers: { authorization: `Bearer ${envInfo.gatewayToken}` },
  });
  expect(minted.ok, `runtime refused to mint bootstrap token (${minted.status})`).toBe(true);
  const { token } = (await minted.json()) as { token: string };
  await context.addInitScript(
    ([wsUrl, bootstrapToken, projectId]) => {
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
      window.localStorage.setItem("aa:selectedProjectId", projectId);
      window.localStorage.setItem("aa:projectScope", projectId);
      // The home page's one-time announcement is a modal over a blank chat's composer; it is the beta's news, not
      // what these specs are about, so this browser has already dismissed it.
      window.localStorage.setItem("player-one:home-announcement:v1-beta-community:dismissed", "1");
    },
    [envInfo.wsUrl, token, selectedProjectId] as const,
  );
}

/** The fake Claude account joins pool G1 only, as D-1207 says an account added in a pool does. */
async function signInFakeClaudeInG1(page: Page, codeTag: string): Promise<void> {
  await page.goto("/admin/accounts", { waitUntil: "domcontentloaded" });
  await expect(page.locator("[data-pool-header-strip]")).toBeVisible({ timeout: 90_000 });
  const g1Tab = page.locator(`[data-pool-tab="${envInfo.g1PoolId}"]`);
  await expect(g1Tab).toBeVisible({ timeout: 30_000 });
  await g1Tab.click();
  await expect(g1Tab).toHaveAttribute("aria-selected", "true");
  await page.getByRole("button", { name: "Add an account" }).click();
  const dialog = page.locator("[data-add-account-dialog]");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await dialog.locator('[data-provider-card="claude-code"]').click();
  const codeInput = dialog.getByLabel("Your Authorization Code");
  await expect(codeInput).toBeVisible({ timeout: 30_000 });
  const termsBox = dialog.locator('[data-provider-data-terms] input[type="checkbox"]');
  if ((await termsBox.isVisible()) && !(await termsBox.isChecked())) {
    await termsBox.check();
  }
  await codeInput.fill(codeTag);
  await dialog.getByRole("button", { name: "Complete setup" }).click();
  const lastStep = dialog.locator("[data-last-step]");
  await expect(lastStep).toBeVisible({ timeout: 30_000 });
  const useAutoBtn = lastStep.getByRole("button", { name: "Use automatically" });
  if ((await useAutoBtn.isVisible()) && (await useAutoBtn.isEnabled())) {
    await useAutoBtn.click();
  } else {
    await dialog.locator("[data-add-account-close]").click();
  }
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

test.describe("unified account pool chooser (T-1208)", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_ACCOUNT_POOLS=1; this boots a full runtime");

  test.beforeAll(async () => {
    test.setTimeout(BOOT_TIMEOUT_MS + 60_000);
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

  test("picks G1 for a chat in Chat settings across the cross-payer question, and the chat resolves on it", async ({ browser }) => {
    test.setTimeout(5 * 60 * 1000);
    const project = await createTestProject("Pool Chooser");
    const context = await browser.newContext();
    try {
      await seedBrowserSession(context, project.id);
      const page = await context.newPage();
      await signInFakeClaudeInG1(page, "pool-chooser-g1");

      // The project lets agents use the Default Pool without asking, and nothing else.
      await rpc("pools.assignProject", { projectId: project.id, allowedPools: ["default"] });
      const sessionKey = `agent:${AGENT_ID}:aa:chooser-${Date.now()}`;
      await rpc("sessions.create", { key: sessionKey, agentId: AGENT_ID, projectId: project.id });
      const chatPath = `/chat/${sessionKey.replaceAll(":", "/")}`;

      // 1. The chip is a quiet Default while nothing sets a pool.
      await page.goto(chatPath, { waitUntil: "domcontentloaded" });
      const chip = page.locator("[data-composer-pool-trigger]");
      await expect(chip).toBeVisible({ timeout: 60_000 });
      await expect(chip.locator("[data-composer-pool-label]")).toHaveText("Default");
      await expect(chip).toHaveAttribute("data-pool-quiet", "true");
      const before = await readRoute({ chatSessionKey: sessionKey });
      expect(before.route?.poolId).toBe("default");
      expect(before.activePool).toMatchObject({ id: "default", source: "default" });
      expect(before.projectPoolPolicy?.effectiveAllowedPools).toEqual(["default"]);
      await capture(page, "chat-chip-default");

      // 2. Chat settings > Account pool: G1 is outside the project, so the pick asks first.
      await page.goto(`${chatPath}?settings=account-pool`, { waitUntil: "domcontentloaded" });
      const poolPage = page.locator("[data-this-chat-account-pool]");
      await expect(poolPage).toBeVisible({ timeout: 30_000 });
      await expect(poolPage.locator('[data-pool-chip="source"]')).toHaveText("Default");
      const g1Row = poolPage.locator(`[data-pool-option="${envInfo.g1PoolId}"]`);
      await expect(g1Row).toContainText("Outside project");
      await g1Row.click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("outside Pool Chooser's allowed pools");
      await expect(dialog.locator('[data-pool-fact="pool"]')).toHaveText("G1");
      await expect(dialog.locator('[data-pool-fact="allows"]')).toHaveText("Default Pool");
      await capture(page, "cross-payer-dialog");

      // Cancel changes nothing.
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
      expect((await readRoute({ chatSessionKey: sessionKey })).route?.poolId).toBe("default");

      // Use G1 writes it.
      await g1Row.click();
      await dialog.getByRole("button", { name: /^Use G1$/ }).click();
      await expect(dialog).toBeHidden({ timeout: 15_000 });
      await expect(poolPage.locator("[data-pool-summary-name]")).toHaveText("G1", { timeout: 15_000 });
      await expect(poolPage.locator('[data-pool-chip="source"]')).toHaveText("This chat");
      await expect(g1Row).toContainText("In force");
      await capture(page, "chat-settings-g1");

      // 3. The chat resolves on G1 as its own pool.
      const after = await readRoute({ chatSessionKey: sessionKey });
      expect(after.route?.poolId).toBe(envInfo.g1PoolId);
      expect(after.activePool).toMatchObject({ id: envInfo.g1PoolId, source: "session_explicit", exists: true });
      expect(after.sessionPool).toMatchObject({ poolId: envInfo.g1PoolId, assignedBy: "operator" });
      // The session row itself carries the pick, stored as the operator's own choice.
      expect(await readSessionRow(sessionKey)).toMatchObject({ poolId: envInfo.g1PoolId, poolAssignedBy: "operator" });

      // The composer chip follows, with where the pool came from.
      await page.goto(chatPath, { waitUntil: "domcontentloaded" });
      await expect(chip.locator("[data-composer-pool-label]")).toHaveText("G1", { timeout: 30_000 });
      await expect(chip.locator("[data-composer-pool-tag]")).toHaveText("Chat");
      await expect(chip).not.toHaveAttribute("data-pool-quiet", "true");
      await capture(page, "chat-chip-g1");

      // 4. Inherit puts the chat back on the Default Pool; Default is inside the project, so it asks nothing.
      await chip.click();
      const list = page.getByRole("listbox", { name: "Account pool for this chat" });
      await expect(list.locator(`[data-pool-option="${envInfo.g1PoolId}"]`)).toContainText("In force");
      await list.locator('[data-pool-option="inherit"]').click();
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
      await expect(chip.locator("[data-composer-pool-label]")).toHaveText("Default", { timeout: 15_000 });
      const cleared = await readRoute({ chatSessionKey: sessionKey });
      expect(cleared.route?.poolId).toBe("default");
      expect(cleared.sessionPool).toBeNull();
      expect((await readSessionRow(sessionKey)).poolId).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  test("sets an agent's default pool in Agent > Settings > Models, and it survives a reload", async ({ browser }) => {
    test.setTimeout(3 * 60 * 1000);
    const project = await createTestProject("Pool Chooser Agent");
    const context = await browser.newContext();
    try {
      await seedBrowserSession(context, project.id);
      const page = await context.newPage();

      await page.goto(`/agents/${AGENT_ID}/settings/models`, { waitUntil: "domcontentloaded" });
      const row = page.locator("[data-agent-account-pool]");
      await expect(row).toBeVisible({ timeout: 60_000 });
      const select = row.locator("[data-agent-pool-select]");
      await expect(select).toContainText("Inherit");
      await select.click();
      await page.getByRole("option", { name: /^G1/ }).click();
      // The agent works in no project of its own, so in the Default Project, which allows only the Default Pool: an
      // agent's pool outranks the project's, so the pick asks first, as a chat's pick does. Cancel changes nothing.
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("Use G1 outside");
      await expect(dialog.locator('[data-pool-fact="applies-to"]')).toContainText("Every chat of this agent");
      await capture(page, "agent-models-cross-payer");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();
      expect((await controlGet<{ agentPools?: Record<string, string> }>("/pools")).agentPools?.[AGENT_ID]).toBeUndefined();
      await expect(select).toContainText("Inherit");

      await select.click();
      await page.getByRole("option", { name: /^G1/ }).click();
      await dialog.getByRole("button", { name: /^Use G1$/ }).click();
      await expect(select).toContainText("G1", { timeout: 15_000 });
      await capture(page, "agent-models-g1");

      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-agent-pool-select]")).toContainText("G1", { timeout: 30_000 });
      const listed = await controlGet<{ agentPools?: Record<string, string> }>("/pools");
      expect(listed.agentPools?.[AGENT_ID]).toBe(envInfo.g1PoolId);

      // A chat of that agent with no pool of its own now runs on it, as the agent's.
      const sessionKey = `agent:${AGENT_ID}:aa:agent-pool-${Date.now()}`;
      await rpc("sessions.create", { key: sessionKey, agentId: AGENT_ID });
      const route = await readRoute({ chatSessionKey: sessionKey });
      expect(route.activePool).toMatchObject({ id: envInfo.g1PoolId, source: "agent" });

      // Inherit clears it.
      await page.locator("[data-agent-pool-select]").click();
      await page.locator('[data-pool-option="inherit"]').click();
      await expect(page.locator("[data-agent-pool-select]")).toContainText("Inherit", { timeout: 15_000 });
      const cleared = await controlGet<{ agentPools?: Record<string, string> }>("/pools");
      expect(cleared.agentPools?.[AGENT_ID]).toBeUndefined();
    } finally {
      await context.close();
    }
  });

  test("a pool picked on a blank chat stays on the chip, rides the first message and is stored for the chat", async ({ browser }) => {
    test.setTimeout(4 * 60 * 1000);
    const project = await createTestProject("Pool Chooser Blank");
    // The project lets agents use the Default Pool without asking, so G1 asks first, on a chat that does not exist yet.
    await rpc("pools.assignProject", { projectId: project.id, allowedPools: ["default"] });
    const context = await browser.newContext();
    try {
      await seedBrowserSession(context, project.id);
      const page = await context.newPage();
      await page.goto(`/chat/${AGENT_ID}`, { waitUntil: "domcontentloaded" });
      const chip = page.locator("[data-composer-pool-trigger]");
      await expect(chip).toBeVisible({ timeout: 60_000 });
      await expect(chip.locator("[data-composer-pool-label]")).toHaveText("Default");

      // The home page can open its one-time news over a blank chat's composer (the beta announcement, the model
      // catalogue's news). Each is read once per operator, and is not what this spec is about: press Got it.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const gotIt = page.getByRole("dialog").getByRole("button", { name: "Got it" });
        if (!(await gotIt.first().isVisible().catch(() => false))) break;
        await gotIt.first().click();
        await page.waitForTimeout(500);
      }
      // If anything else is in the way, say what, so the run says why.
      const blocker = page.getByRole("dialog").first();
      if (await blocker.isVisible().catch(() => false)) {
        console.log("BLOCKING-DIALOG", (await blocker.innerText()).slice(0, 600).replace(/\s+/g, " "));
        await capture(page, "blank-chat-blocking-dialog");
      }
      await chip.click();
      const list = page.getByRole("listbox", { name: "Account pool for this chat" });
      await list.locator(`[data-pool-option="${envInfo.g1PoolId}"]`).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("Use G1 outside");
      await dialog.getByRole("button", { name: /^Use G1$/ }).click();
      // Nothing is written yet, and the chat already has its key, with its route answered: the pick stays on the chip.
      await expect(chip.locator("[data-composer-pool-label]")).toHaveText("G1", { timeout: 15_000 });
      await expect(chip.locator("[data-composer-pool-tag]")).toHaveText("Chat");
      await page.waitForTimeout(1500);
      await expect(chip.locator("[data-composer-pool-label]")).toHaveText("G1");
      await capture(page, "blank-chat-g1-before-send");

      // The first message carries it. No model answers in this harness, but the chat's row is stored before the turn.
      const box = page.getByPlaceholder(/^Write to /);
      await box.fill("Which pool is this chat on?");
      await box.press("Enter");
      await expect(page).toHaveURL(/\/chat\/agent\/general\//, { timeout: 60_000 });
      const sessionKey = new URL(page.url()).pathname.replace(/^\/chat\//, "").split("/").join(":");
      await expect
        .poll(async () => (await readSessionRow(sessionKey).catch(() => ({}) as SessionRow)).poolId, { timeout: 60_000 })
        .toBe(envInfo.g1PoolId);
      expect(await readSessionRow(sessionKey)).toMatchObject({ poolAssignedBy: "operator" });
      const route = await readRoute({ chatSessionKey: sessionKey });
      expect(route.activePool).toMatchObject({ id: envInfo.g1PoolId, source: "session_explicit" });
      // The chat's own route now says so, and the chip still reads G1.
      await expect(chip.locator("[data-composer-pool-label]")).toHaveText("G1", { timeout: 30_000 });
      await capture(page, "blank-chat-g1-after-send");
    } finally {
      await context.close();
    }
  });

  // Pictures for the look check against the approved mock shots, light and dark on a desktop and dark on a phone. It
  // asserts only that each surface is there; the first test has put the fake account in G1 by now.
  for (const look of [
    { name: "light-desktop", scheme: "light", viewport: { width: 1440, height: 900 } },
    { name: "dark-desktop", scheme: "dark", viewport: { width: 1440, height: 900 } },
    { name: "dark-phone", scheme: "dark", viewport: { width: 430, height: 932 } },
  ] as const) {
    test(`the chooser reads well: ${look.name}`, async ({ browser }) => {
      test.setTimeout(3 * 60 * 1000);
      const project = await createTestProject(`Pool Looks ${look.name}`);
      await rpc("pools.assignProject", { projectId: project.id, allowedPools: ["default"] });
      const sessionKey = `agent:${AGENT_ID}:aa:looks-${look.name}-${Date.now()}`;
      await rpc("sessions.create", { key: sessionKey, agentId: AGENT_ID, projectId: project.id });
      const chatPath = `/chat/${sessionKey.replaceAll(":", "/")}`;
      const context = await browser.newContext({ colorScheme: look.scheme, viewport: look.viewport });
      try {
        await seedBrowserSession(context, project.id);
        await context.addInitScript((scheme) => window.localStorage.setItem("aa-theme", scheme), look.scheme);
        const page = await context.newPage();
        // A popover, a sheet and a dialog fade or slide in: a picture is taken once they have settled.
        const settled = async (name: string) => {
          await page.waitForTimeout(700);
          await capture(page, `${look.name}-${name}`);
        };
        const list = page.getByRole("listbox", { name: "Account pool for this chat" });

        // The chip's popover over the composer, with the pool in force marked.
        await page.goto(chatPath, { waitUntil: "domcontentloaded" });
        const chip = page.locator("[data-composer-pool-trigger]");
        await expect(chip).toBeVisible({ timeout: 60_000 });
        await chip.click();
        await expect(list).toBeVisible();
        await settled("popover-default");
        await page.keyboard.press("Escape");
        // On a phone the sheet closes through the history: wait for it, or the next navigation cuts it short.
        await expect(list).toBeHidden();
        await page.waitForTimeout(500);

        // Chat settings > Account pool, then the cross-payer question for G1.
        await page.goto(`${chatPath}?settings=account-pool`, { waitUntil: "domcontentloaded" });
        const poolPage = page.locator("[data-this-chat-account-pool]");
        await expect(poolPage).toBeVisible({ timeout: 30_000 });
        await settled("settings-default");
        await poolPage.locator(`[data-pool-option="${envInfo.g1PoolId}"]`).click();
        await expect(page.getByRole("alertdialog")).toBeVisible();
        await settled("cross-payer");
        await page.getByRole("button", { name: /^Use G1$/ }).click();
        await expect(poolPage.locator("[data-pool-summary-name]")).toHaveText("G1", { timeout: 15_000 });
        await settled("settings-g1");

        // The chip with G1 in force, and its popover.
        await page.goto(chatPath, { waitUntil: "domcontentloaded" });
        await expect(chip.locator("[data-composer-pool-label]")).toHaveText("G1", { timeout: 30_000 });
        await chip.click();
        await expect(list).toBeVisible();
        await settled("popover-g1");
      } finally {
        await context.close();
      }
    });
  }
});
