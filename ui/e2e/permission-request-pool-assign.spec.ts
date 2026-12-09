import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright spec for `pool-assign` permission request cards across
 * a real gateway restart (T-1209).
 *
 * Boots one real full-boot Player One runtime + UI with a fake Anthropic OAuth
 * server (`runtime/test/account-pools/account-pools-ui.harness.ts`), then:
 * 1. Creates project "Example Org" and a chat inside that project.
 * 2. Invokes `routing(action="assign_pool", scope="project", projectId="Example Org",
 *    poolId=g1, allowedPools=[g1])` from that chat inside Example Org.
 * 3. Opens that chat in Chromium and verifies the live `pool-assign` approval
 *    card renders with G1, Project Example Org, and Approve.
 * 4. Restarts the real gateway mid-request against the same state directory.
 * 5. Reloads the chat in Chromium, verifies the card is still live, clicks
 *    Approve through the real button, and verifies the project pools are saved
 *    once and cannot be re-applied.
 *
 * Opt-in, because it boots one full runtime + restart and a browser:
 *
 *   PLAYWRIGHT_ACCOUNT_POOLS=1 \
 *   ACCOUNT_POOLS_SHOT_DIR=/tmp/permission-request-pool-assign-shots \
 *   npm run e2e -- permission-request-pool-assign.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_ACCOUNT_POOLS === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "account-pools", "account-pools-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR =
  process.env.ACCOUNT_POOLS_SHOT_DIR ?? path.join(here, "..", "test-results", "permission-request-pool-assign");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;
const AGENT_ID = "main";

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
  const dir = path.join(tmpdir(), `perm-req-pool-assign-${Date.now()}`);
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

async function rpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
  const res = await fetch(`${envInfo.controlUrl}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const text = await res.text();
  expect(res.ok, `POST /rpc (${method}) failed (${res.status}): ${text}`).toBe(true);
  return JSON.parse(text) as T;
}

async function rpcExpectFailure(method: string, params: Record<string, unknown>): Promise<string> {
  const res = await fetch(`${envInfo.controlUrl}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ method, params }),
  });
  const text = await res.text();
  expect(res.ok, `expected POST /rpc (${method}) to fail, got ${res.status}: ${text}`).toBe(false);
  return text;
}

async function restartGateway(): Promise<void> {
  const res = await fetch(`${envInfo.controlUrl}/restart`, { method: "POST" });
  const text = await res.text();
  expect(res.ok, `POST /restart failed (${res.status}): ${text}`).toBe(true);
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

test.describe("pool-assign permission card across gateway restart (T-1209)", () => {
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

  test("same-project assign_pool card survives a gateway restart and approves once on click", async ({ browser }) => {
    test.setTimeout(6 * 60 * 1000);
    const project = await createTestProject("Example Org");
    const sessionKey = `agent:${AGENT_ID}:aa:local-one-card-${Date.now()}`;
    await rpc("sessions.create", { key: sessionKey, agentId: AGENT_ID, projectId: project.id });

    const context = await browser.newContext();
    try {
      await seedBrowserSession(context, project.id);
      const page = await context.newPage();

      // 1. Raise assign_pool scope=project from a chat inside Example Org (the target project itself).
      const raised = await invokeTool({
        tool: "routing",
        args: {
          action: "assign_pool",
          scope: "project",
          projectId: project.name,
          poolId: envInfo.g1PoolId,
          allowedPools: [envInfo.g1PoolId],
          reason: "Move Example Org to G1",
        },
        sessionKey,
      });
      expect(raised.status).toBe("pending");
      expect(raised.requiresConfirmation).toBe(true);
      const requestId = String(raised.requestId ?? "");
      expect(requestId.length).toBeGreaterThan(0);

      // 2. Open that chat in Chromium and confirm the live pool-assign card renders before restart.
      const chatPath = `/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
      await page.goto(chatPath, { waitUntil: "domcontentloaded" });
      const card = page.locator('[data-permission-request-state="requested"]');
      await expect(card, "pool-assign card must render in the raising chat").toBeVisible({ timeout: 60_000 });
      await expect(card.locator("[data-pool-assign-terms]")).toContainText("G1");
      await expect(card.locator("[data-pool-assign-terms]")).toContainText("Project Example Org");
      await capture(page, "pool-assign-card-before-restart");

      // 3. Restart the real gateway mid-request against the same state directory.
      await restartGateway();

      // 4. Reload the chat and verify the card is still live and answerable after the restart.
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(card, "pool-assign card must stay live after gateway restart").toBeVisible({ timeout: 60_000 });
      await capture(page, "pool-assign-card-after-restart");

      // 5. Click Approve through the real UI button.
      await card.getByRole("button", { name: "Approve" }).click();
      await expect(page.locator('[data-permission-request-state="approved"]')).toBeVisible({ timeout: 30_000 });
      await capture(page, "pool-assign-card-approved");

      // 6. Verify project pools were persisted once and cannot be re-applied.
      const savedProject = await readTestProject(project.id);
      expect(savedProject.defaultPoolId).toBe(envInfo.g1PoolId);
      expect(savedProject.allowedPools).toEqual([envInfo.g1PoolId]);

      const pendingAfter = await rpc<{ requests?: Array<{ id: string }> }>("permission.request.list", {
        status: "pending",
      });
      expect((pendingAfter.requests ?? []).some((r) => r.id === requestId)).toBe(false);

      // Attempting to resolve the same request again is refused (writes once, never twice).
      await rpcExpectFailure("permission.request.resolve", { id: requestId, decision: "approve" });
    } finally {
      await context.close();
    }
  });
});
