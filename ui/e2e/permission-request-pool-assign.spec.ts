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
 * Boots one real full-boot Player One runtime + loopback scripted harness model
 * (`runtime/test/a2a/permission-request-restart-ui.harness.ts`), then:
 * 1. Opens the chat inside project "Example Org" in Chromium and sends an operator
 *    message so a real inside turn calls `routing(action="assign_pool",
 *    scope="project", projectId="Example Org", poolId=g1, allowedPools=[g1])`.
 * 2. Verifies the live `pool-assign` approval card renders with G1, Project
 *    Example Org, and Approve.
 * 3. Restarts the real gateway mid-request against the same state directory.
 * 4. Reloads the chat in Chromium, verifies the card is still live, clicks
 *    Approve through the real UI button, and verifies the project pools are
 *    persisted once and cannot be re-applied.
 *
 * Opt-in, because it boots one full runtime + restart and a browser:
 *
 *   PLAYWRIGHT_ACCOUNT_POOLS=1 \
 *   ACCOUNT_POOLS_SHOT_DIR=/tmp/permission-request-pool-assign-shots \
 *   npm run e2e -- permission-request-pool-assign.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_ACCOUNT_POOLS === "1" || process.env.PLAYWRIGHT_PERMISSION_RESTART === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "a2a", "permission-request-restart-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR =
  process.env.ACCOUNT_POOLS_SHOT_DIR ?? path.join(here, "..", "test-results", "permission-request-pool-assign");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type HarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  controlUrl: string;
  logPath: string;
  sessionKey: string;
  projectId: string;
  projectName: string;
  g1PoolId: string;
};

type ProjectRecord = {
  id: string;
  name: string;
  defaultPoolId?: string | null;
  allowedPools?: string[] | null;
};

type HarnessCapture = {
  body?: {
    input?: Array<{ type?: string; output?: string }>;
  };
};

let harness: ChildProcessWithoutNullStreams | undefined;
let envInfo: HarnessDescriptor;
let shot = 0;

function chatPathFor(sessionKey: string): string {
  return `/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
}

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
  const existing = process.env.PERMISSION_RESTART_HARNESS_JSON;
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
      if (out.includes("permission-request-restart-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`permission-request-restart harness exited with ${code}:\n${out.slice(-4000)}`));
    });
  });

  await ready;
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

function toolOutputsFromCaptures(captures: readonly HarnessCapture[]): Array<Record<string, unknown>> {
  const outputs: Array<Record<string, unknown>> = [];
  for (const entry of captures) {
    const items = entry.body?.input;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (item?.type !== "function_call_output" || typeof item.output !== "string") continue;
      try {
        // A failed call's result reaches the model with a note in front of its JSON.
        const noteEnd = item.output.startsWith("⚠") ? item.output.indexOf("\n---") : -1;
        const parsed = JSON.parse(noteEnd < 0 ? item.output : item.output.slice(noteEnd + 4)) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          outputs.push(parsed as Record<string, unknown>);
        }
      } catch {
        // Non-JSON tool output; ignore.
      }
    }
  }
  return outputs;
}

async function readProject(): Promise<ProjectRecord> {
  const res = await fetch(`${envInfo.controlUrl}/project`);
  expect(res.ok, `GET /project failed (${res.status})`).toBe(true);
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

async function openAuthenticatedChat(context: BrowserContext): Promise<Page> {
  const minted = await fetch(`${envInfo.httpUrl}/__jobs__/device-bootstrap/issue`, {
    method: "POST",
    headers: { authorization: `Bearer ${envInfo.gatewayToken}` },
  });
  expect(minted.ok, `runtime refused to mint bootstrap token (${minted.status})`).toBe(true);
  const { token } = (await minted.json()) as { token: string };

  await context.addInitScript(
    ([wsUrl, bootstrapToken, sessionKey, projectId]) => {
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
      window.localStorage.setItem("aa:selectedProjectId", projectId);
      window.localStorage.setItem("aa:projectScope", projectId);
    },
    [envInfo.wsUrl, token, envInfo.sessionKey, envInfo.projectId] as const,
  );

  const page = await context.newPage();
  await page.goto(chatPathFor(envInfo.sessionKey), { waitUntil: "domcontentloaded" });
  const composer = page.locator("textarea").first();
  await expect(composer, "chat composer never became visible — check gateway auth").toBeVisible({ timeout: 90_000 });
  return page;
}

async function sendChatMessage(page: Page, text: string): Promise<void> {
  const composer = page.locator("textarea").first();
  await expect(composer).toBeVisible({ timeout: 30_000 });
  await composer.fill(text);
  const sendBtn = page.getByRole("button", { name: "Send" });
  await expect(sendBtn).toBeEnabled({ timeout: 15_000 });
  await sendBtn.click();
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
    test.setTimeout(8 * 60 * 1000);

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    try {
      const page = await openAuthenticatedChat(context);
      const replyText = "I raised the Example Org G1 pool approval card.";

      // 1. Script a real operator inside turn in Example Org to call routing(action="assign_pool", scope="project").
      await putScenario(envInfo.harnessOrigin, envInfo.sessionKey, [
        { type: "tool_call", name: "tools_load", arguments: { tools: ["routing"] } },
        {
          type: "tool_call",
          name: "routing",
          arguments: {
            action: "assign_pool",
            scope: "project",
            projectId: envInfo.projectName,
            poolId: envInfo.g1PoolId,
            allowedPools: [envInfo.g1PoolId],
            reason: "Move Example Org to G1",
          },
        },
        { type: "text", text: replyText },
      ]);

      await sendChatMessage(page, "Please move Example Org to account pool G1.");
      await expect(page.locator("[data-message-id]").getByText(replyText).first(), "agent turn did not finish").toBeVisible({ timeout: 60_000 });

      const captures = await readCaptures(envInfo.harnessOrigin, envInfo.sessionKey);
      const outputs = toolOutputsFromCaptures(captures);
      const pendingOutput = outputs.find(
        (entry) => entry.status === "pending" && entry.scope === "project" && typeof entry.requestId === "string",
      );
      expect(pendingOutput, `expected pending routing assign_pool output, saw: ${JSON.stringify(outputs)}`).toBeTruthy();
      const requestId = String(pendingOutput?.requestId ?? "");
      expect(requestId.length).toBeGreaterThan(0);

      // 2. Confirm the live pool-assign card renders in the raising chat before restart.
      const card = page.locator('[data-permission-request-state="requested"]');
      await expect(card, "pool-assign card must render in the raising chat").toBeVisible({ timeout: 30_000 });
      await expect(card.locator("[data-pool-assign-terms]")).toContainText("G1");
      await expect(card.locator("[data-pool-assign-terms]")).toContainText("Project Example Org");
      await capture(page, "pool-assign-card-before-restart");

      // 3. Restart the real gateway mid-request against the same state directory.
      await restartGateway();

      // Re-seed a scenario on the restarted in-process loopback harness so the woken turn after Approve completes cleanly.
      await putScenario(envInfo.harnessOrigin, envInfo.sessionKey, [{ type: "echo_new_messages" }]);

      // 4. Reload the chat and verify the card is still live and answerable after the restart.
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(card, "pool-assign card must stay live after gateway restart").toBeVisible({ timeout: 60_000 });
      await capture(page, "pool-assign-card-after-restart");

      // 5. Click Approve through the real UI button.
      await card.getByRole("button", { name: "Approve" }).click();
      await expect(page.locator('[data-permission-request-state="approved"]')).toBeVisible({ timeout: 30_000 });
      await capture(page, "pool-assign-card-approved");

      // 6. Verify project pools were persisted once and cannot be re-applied.
      const savedProject = await readProject();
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
