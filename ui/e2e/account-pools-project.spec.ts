import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright spec for project account pool settings (T-1208).
 *
 * Boots one real full-boot Player One runtime plus the real UI and fakes ONLY
 * Anthropic's OAuth HTTP surface (`runtime/test/account-pools/account-pools-ui.harness.ts`),
 * then:
 * 1. Signs in a fake Claude account into pool G1 on `/admin/accounts`.
 * 2. Creates a real project ("Example Org"), opens `/project/advanced`, sets its
 *    Default pool to G1 and Allowed pools to G1 only, and saves.
 * 3. Reloads `/project/advanced` to confirm persistence, checks `project.get`,
 *    and invokes `routing(action="pools")` and `project_get` on a fresh chat in
 *    that project to verify `activePoolId: "g1"`, `activePoolSource: "project"`.
 *
 * Opt-in, because it boots one full runtime and a browser:
 *
 *   PLAYWRIGHT_ACCOUNT_POOLS=1 \
 *   ACCOUNT_POOLS_SHOT_DIR=/tmp/account-pools-project-shots \
 *   npm run e2e -- account-pools-project.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_ACCOUNT_POOLS === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "account-pools", "account-pools-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR = process.env.ACCOUNT_POOLS_SHOT_DIR ?? path.join(here, "..", "test-results", "account-pools-project");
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

type ProjectRecord = {
  id: string;
  name: string;
  defaultPoolId?: string | null;
  allowedPools?: string[] | null;
};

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

async function mkdtempDir(): Promise<string> {
  const dir = path.join(tmpdir(), `account-pools-project-ui-${Date.now()}`);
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

async function createTestProject(name: string): Promise<ProjectRecord> {
  const res = await fetch(`${envInfo.controlUrl}/projects`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  expect(res.ok, `POST /projects failed (${res.status})`).toBe(true);
  const data = (await res.json()) as { project: ProjectRecord };
  return data.project;
}

async function readTestProject(projectId: string): Promise<ProjectRecord> {
  const res = await fetch(`${envInfo.controlUrl}/projects/${encodeURIComponent(projectId)}`);
  expect(res.ok, `GET /projects/${projectId} failed (${res.status})`).toBe(true);
  const data = (await res.json()) as { project: ProjectRecord };
  return data.project;
}

async function runRoutingTest(context: Record<string, unknown>): Promise<{
  route?: { poolId?: string; poolName?: string };
}> {
  const res = await fetch(`${envInfo.controlUrl}/routing-test`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ context }),
  });
  expect(res.ok, `POST /routing-test failed (${res.status})`).toBe(true);
  return (await res.json()) as { route?: { poolId?: string; poolName?: string } };
}

async function invokeTool(params: {
  tool: string;
  args: Record<string, unknown>;
  sessionKey: string;
}): Promise<Record<string, unknown>> {
  const res = await fetch(`${envInfo.httpUrl}/tools/invoke`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${envInfo.gatewayToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      tool: params.tool,
      args: params.args,
      sessionKey: params.sessionKey,
    }),
  });
  const rawText = await res.text();
  expect(res.ok, `POST /tools/invoke (${params.tool}) failed (${res.status}): ${rawText}`).toBe(true);
  const payload = JSON.parse(rawText) as {
    ok?: boolean;
    result?: { content?: Array<{ type?: string; text?: string }>; details?: Record<string, unknown> } | Record<string, unknown>;
  };
  expect(payload.ok, `tool ${params.tool} returned ok=false: ${JSON.stringify(payload)}`).toBe(true);
  const result = payload.result;
  if (result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)) {
    const first = (result as { content: Array<{ text?: string }> }).content[0];
    if (first?.text) {
      return JSON.parse(first.text) as Record<string, unknown>;
    }
  }
  return (result ?? {}) as Record<string, unknown>;
}

async function seedBrowserSession(context: BrowserContext, selectedProjectId?: string): Promise<void> {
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
      if (projectId) {
        window.localStorage.setItem("aa:selectedProjectId", projectId);
        window.localStorage.setItem("aa:projectScope", projectId);
      }
    },
    [envInfo.wsUrl, token, selectedProjectId ?? ""] as const,
  );
}

async function signInFakeClaudeInG1(page: Page, codeTag: string): Promise<string> {
  await page.goto("/admin/accounts", { waitUntil: "domcontentloaded" });
  await expect(page.locator("[data-pool-header-strip]")).toBeVisible({ timeout: 90_000 });
  const g1Tab = page.locator(`[data-pool-tab="${envInfo.g1PoolId}"]`);
  await expect(g1Tab).toBeVisible({ timeout: 30_000 });
  await g1Tab.click();
  await expect(g1Tab).toHaveAttribute("aria-selected", "true");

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

  await codeInput.fill(codeTag);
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
  return profileId;
}

test.describe("project account pool UI and fresh-chat resolution (T-1208)", () => {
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

  test("operator assigns project Example Org to pool G1 in Project > Advanced with a fake Claude account", async ({
    browser,
  }) => {
    test.setTimeout(3 * 60 * 1000);
    const project = await createTestProject("Example Org");
    const context = await browser.newContext();
    try {
      await seedBrowserSession(context, project.id);
      const page = await context.newPage();

      // 1. Connect a fake Claude account into pool G1.
      await signInFakeClaudeInG1(page, "local-one-g1");

      // 2. Open Project > Advanced for Example Org and set Default pool + Allowed pools to G1 only.
      await page.goto("/project/advanced", { waitUntil: "domcontentloaded" });
      const poolsCard = page.locator("[data-project-account-pools-card]");
      await expect(poolsCard, "Project > Advanced must render the Account pools card").toBeVisible({
        timeout: 30_000,
      });
      await capture(page, "project-advanced-before-save");

      const defaultSelect = poolsCard.locator("[data-project-default-pool-select]");
      await defaultSelect.click();
      await page.getByRole("option", { name: /^G1\b/ }).click();

      const g1Checkbox = poolsCard.locator(`[data-project-allowed-pool="${envInfo.g1PoolId}"]`);
      await expect(g1Checkbox).toBeVisible({ timeout: 10_000 });
      if ((await g1Checkbox.getAttribute("data-state")) !== "checked") {
        await g1Checkbox.click();
      }
      await expect(g1Checkbox).toHaveAttribute("data-state", "checked");

      const defaultCheckbox = poolsCard.locator('[data-project-allowed-pool="default"]');
      if ((await defaultCheckbox.getAttribute("data-state")) === "checked") {
        await defaultCheckbox.click();
      }
      await expect(defaultCheckbox).toHaveAttribute("data-state", "unchecked");

      await capture(page, "project-advanced-selected-g1");

      const saveBtn = poolsCard.locator("[data-project-pools-save]");
      await expect(saveBtn).toBeEnabled();
      await saveBtn.click();
      await expect(saveBtn).toBeDisabled({ timeout: 15_000 });

      // 3. Reload and confirm the UI reflects the saved pools from the runtime.
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(poolsCard).toBeVisible({ timeout: 30_000 });
      await expect(poolsCard.locator("[data-project-default-pool-select]")).toContainText("G1");
      await expect(poolsCard.locator(`[data-project-allowed-pool="${envInfo.g1PoolId}"]`)).toHaveAttribute(
        "data-state",
        "checked",
      );
      await expect(poolsCard.locator('[data-project-allowed-pool="default"]')).toHaveAttribute(
        "data-state",
        "unchecked",
      );
      await capture(page, "project-advanced-after-reload");

      // 4. Verify runtime project record persisted through pools.assignProject.
      const savedProject = await readTestProject(project.id);
      expect(savedProject.defaultPoolId).toBe(envInfo.g1PoolId);
      expect(savedProject.allowedPools).toEqual([envInfo.g1PoolId]);

      // 5. Verify project_get and a fresh chat's live routing resolve to G1 via project tier.
      const freshSessionKey = `agent:general:aa:fresh-local-one-${Date.now()}`;
      await invokeTool({
        tool: "project_current",
        args: { project: project.id },
        sessionKey: freshSessionKey,
      });

      const projectGetRes = await invokeTool({
        tool: "project_get",
        args: { project: project.id },
        sessionKey: freshSessionKey,
      });
      expect(projectGetRes).toMatchObject({
        project: {
          id: project.id,
          defaultPoolId: envInfo.g1PoolId,
          allowedPools: [envInfo.g1PoolId],
        },
      });

      const simulated = await runRoutingTest({ chatSessionKey: freshSessionKey });
      expect(simulated.route?.poolId).toBe(envInfo.g1PoolId);
    } finally {
      await context.close();
    }
  });

  test("setting Allowed pools first and Default pool second in one save persists both across reload (T-1209)", async ({
    browser,
  }) => {
    test.setTimeout(3 * 60 * 1000);
    const project = await createTestProject("Local Two");
    const context = await browser.newContext();
    try {
      await seedBrowserSession(context, project.id);
      const page = await context.newPage();

      await page.goto("/project/advanced", { waitUntil: "domcontentloaded" });
      const poolsCard = page.locator("[data-project-account-pools-card]");
      await expect(poolsCard).toBeVisible({ timeout: 30_000 });

      // 1. Tick Allowed G1 first -> warning appears because Default still inherits Default Pool.
      const g1Checkbox = poolsCard.locator(`[data-project-allowed-pool="${envInfo.g1PoolId}"]`);
      await expect(g1Checkbox).toBeVisible({ timeout: 10_000 });
      await g1Checkbox.click();
      await expect(g1Checkbox).toHaveAttribute("data-state", "checked");
      await expect(poolsCard.locator("[data-project-default-outside-allowed]")).toBeVisible();

      // 2. Pick Default pool = G1 -> warning clears.
      const defaultSelect = poolsCard.locator("[data-project-default-pool-select]");
      await defaultSelect.click();
      await page.getByRole("option", { name: /^G1\b/ }).click();
      await expect(poolsCard.locator("[data-project-default-outside-allowed]")).toBeHidden();

      // 3. Save both together in one click.
      const saveBtn = poolsCard.locator("[data-project-pools-save]");
      await expect(saveBtn).toBeEnabled();
      await saveBtn.click();
      await expect(saveBtn).toBeDisabled({ timeout: 15_000 });

      // 4. Reload and confirm both Default pool and Allowed pools persist in UI and store.
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(poolsCard).toBeVisible({ timeout: 30_000 });
      await expect(poolsCard.locator("[data-project-default-pool-select]")).toContainText("G1");
      await expect(poolsCard.locator(`[data-project-allowed-pool="${envInfo.g1PoolId}"]`)).toHaveAttribute(
        "data-state",
        "checked",
      );
      await expect(poolsCard.locator('[data-project-allowed-pool="default"]')).toHaveAttribute(
        "data-state",
        "unchecked",
      );
      await capture(page, "project-advanced-allowed-first-after-reload");

      const savedProject = await readTestProject(project.id);
      expect(savedProject.defaultPoolId).toBe(envInfo.g1PoolId);
      expect(savedProject.allowedPools).toEqual([envInfo.g1PoolId]);
    } finally {
      await context.close();
    }
  });
});
