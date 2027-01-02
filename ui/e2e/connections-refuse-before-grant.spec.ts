import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright proof for PR #1224 (T-1210: refuse before writing owner Vault grant).
 *
 * Boots a real full-boot runtime with `player-one-test-service` enabled via
 * `PLAYER_ONE_TEST_CONNECTION_RECEIVER_URL` against the repo's loopback
 * `oauth-connection-receiver` fixture and a loopback scripted model
 * (`player-one-test-harness`), connects read-only (`scheduler.read`) through
 * the real start -> fake authorise -> real callback path, strips all
 * non-integration grants, and then drives the real UI + `connections` tool:
 *
 * 0. Before Step A: assert the connected item has ONLY the runtime's
 *    `integration:player-one-test-service` (`use`) grant and zero `main-agent`
 *    / `agent` / `project` rows.
 * A. The owner agent session in the project calls `connections use` asking for
 *    `readwrite` on the read-only connection. It is refused with
 *    "Test scheduler read/write access was not granted to this connection",
 *    and the item still has NO `main-agent` access row (checked via Vault
 *    service and the item's Current access UI). Red at `f29286f545` (before
 *    #1224), where a `main-agent` (`discover, use`) row is written before the
 *    refusal.
 * B. The same session then calls `connections use` asking for `readonly`. It
 *    succeeds with a `vaultBinding`, and the item has exactly one new access
 *    row for `main-agent` (`discover, use`).
 *
 * Opt-in, because it boots a full runtime (~80 s and ~800 MB) and a browser:
 *
 *   PLAYWRIGHT_CONNECTIONS_REFUSE_BEFORE_GRANT=1 npm run e2e -- --project=chromium connections-refuse-before-grant.spec.ts
 *
 * Screenshots land in `CONNECTIONS_REFUSE_BEFORE_GRANT_SHOT_DIR`
 * (default `ui/test-results/connections-refuse-before-grant/`).
 */

const ENABLED = process.env.PLAYWRIGHT_CONNECTIONS_REFUSE_BEFORE_GRANT === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "a2a", "connections-refuse-before-grant-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR =
  process.env.CONNECTIONS_REFUSE_BEFORE_GRANT_SHOT_DIR ??
  path.join(here, "..", "test-results", "connections-refuse-before-grant");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;
const EXPECTED_REFUSAL_TEXT = "Test scheduler read/write access was not granted to this connection";

type VaultGrantRecord = {
  id: string;
  itemId: string;
  principalType: string;
  principalId?: string;
  projectId?: string;
  effect: "allow" | "deny";
  actions: string[];
};

type HarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  receiverOrigin: string;
  projectId: string;
  sessionKey: string;
  itemId: string;
  connectionRef: {
    source: "connection";
    provider: "player-one";
    adapter: string;
    id: string;
  };
  logPath: string;
};

type HarnessCapture = {
  id: string;
  protocol: string;
  body?: {
    input?: Array<{ type?: string; output?: string; role?: string; content?: unknown }>;
  };
};

let harness: ChildProcessWithoutNullStreams | undefined;
let descriptor: HarnessDescriptor;

async function capture(page: Page, fileName: string): Promise<void> {
  await page.screenshot({
    path: path.join(SHOT_DIR, fileName),
    fullPage: true,
  });
}

function chatPathFor(sessionKey: string): string {
  return `/chat/${sessionKey.split(":").map(encodeURIComponent).join("/")}`;
}

function formatGrantRow(grant: VaultGrantRecord): { principal: string; actions: string[] } {
  const principal = grant.principalId ? `${grant.principalType}:${grant.principalId}` : grant.principalType;
  return { principal, actions: [...grant.actions].toSorted() };
}

async function listItemGrants(info: HarnessDescriptor): Promise<VaultGrantRecord[]> {
  const response = await fetch(`${info.httpUrl}/__jobs__/vault/admin`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${info.gatewayToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action: "grants",
      ref: { source: "vault", provider: "player-one", id: info.itemId },
    }),
  });
  const payload = (await response.json().catch(() => null)) as { ok?: boolean; grants?: VaultGrantRecord[] } | null;
  expect(response.ok, `vault admin grants failed (${response.status}): ${JSON.stringify(payload)}`).toBe(true);
  expect(Array.isArray(payload?.grants)).toBe(true);
  return payload?.grants ?? [];
}

async function startHarness(): Promise<HarnessDescriptor> {
  const existing = process.env.CONNECTIONS_REFUSE_BEFORE_GRANT_DESCRIPTOR_JSON;
  if (existing) {
    return JSON.parse(await readFile(existing, "utf8")) as HarnessDescriptor;
  }

  const dir = path.join(tmpdir(), `connections-refuse-before-grant-ui-${Date.now()}`);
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
        reject(
          new Error(
            `connections-refuse-before-grant harness did not come up in ${BOOT_TIMEOUT_MS}ms:\n${out.slice(-4000)}`,
          ),
        ),
      BOOT_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("connections-refuse-before-grant-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`connections-refuse-before-grant harness exited with ${code}:\n${out.slice(-4000)}`));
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

async function openAuthenticatedChat(context: BrowserContext, info: HarnessDescriptor): Promise<Page> {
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

  const page = await context.newPage();
  await page.goto(chatPathFor(info.sessionKey), { waitUntil: "domcontentloaded" });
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

async function openCurrentAccess(page: Page, itemId: string, expectedGrantIds: readonly string[]) {
  await page.goto(`/manage/vault/${encodeURIComponent(itemId)}`, { waitUntil: "domcontentloaded" });
  const header = page.getByTestId("vault-item-access-header");
  await expect(header, "Current access header never became visible on Vault item page").toBeVisible({
    timeout: 45_000,
  });
  for (const grantId of expectedGrantIds) {
    await expect(page.locator(`#vault-grant-${grantId}`), `expected grant row #vault-grant-${grantId}`).toBeVisible({
      timeout: 30_000,
    });
  }
  const accessSection = page.locator('section[aria-labelledby="vault-item-access-heading"]');
  await accessSection.evaluate((element) => element.scrollIntoView({ block: "start" }));
  return accessSection;
}

test.describe("connections refuse before writing owner Vault grant (#1224, T-1210)", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_CONNECTIONS_REFUSE_BEFORE_GRANT=1; this boots a full runtime");
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    test.setTimeout(BOOT_TIMEOUT_MS + 60_000);
    await rm(SHOT_DIR, { recursive: true, force: true });
    await mkdir(SHOT_DIR, { recursive: true });
    descriptor = await startHarness();
  });

  test.afterAll(async () => {
    test.setTimeout(180_000);
    if (descriptor?.receiverOrigin) {
      await fetch(`${descriptor.receiverOrigin}/control/state`, { method: "DELETE" }).catch(() => undefined);
    }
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

  test("refused readwrite use writes no grant; subsequent readonly use writes exactly one main-agent grant", async ({
    browser,
  }) => {
    test.setTimeout(10 * 60 * 1000);

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await openAuthenticatedChat(context, descriptor);

    let baselineGrants: VaultGrantRecord[] = [];

    await test.step("0. before Step A: item has only the runtime integration grant and no main-agent grant", async () => {
      baselineGrants = await listItemGrants(descriptor);
      console.log("[T-1210] before A grants:", JSON.stringify(baselineGrants.map(formatGrantRow)));

      expect(
        baselineGrants.filter((grant) => grant.principalType === "main-agent"),
        `expected zero main-agent grants before Step A, found: ${JSON.stringify(baselineGrants.map(formatGrantRow))}`,
      ).toHaveLength(0);
      expect(
        baselineGrants.filter((grant) => grant.principalType !== "integration"),
        `expected zero non-integration grants before Step A, found: ${JSON.stringify(baselineGrants.map(formatGrantRow))}`,
      ).toHaveLength(0);
      expect(baselineGrants.map(formatGrantRow)).toEqual([
        { principal: "integration:player-one-test-service", actions: ["use"] },
      ]);
    });

    await test.step("A. refused readwrite use on read-only connection writes no access row for the session", async () => {
      const stepAReply = "Step A complete: readwrite connection use refused.";
      await putScenario(descriptor.harnessOrigin, descriptor.sessionKey, [
        { type: "tool_call", name: "tools_load", arguments: { tools: ["connections"] } },
        {
          type: "tool_call",
          name: "connections",
          arguments: {
            action: "use",
            connectionRef: descriptor.connectionRef,
            capability: "scheduler",
            access: "readwrite",
          },
        },
        { type: "text", text: stepAReply },
      ]);

      await sendChatMessage(page, "Please open readwrite access to the test scheduler connection.");
      await expect(page.locator("[data-message-id]").getByText(stepAReply), "Step A agent turn did not finish").toBeVisible({ timeout: 60_000 });

      const captures = await readCaptures(descriptor.harnessOrigin, descriptor.sessionKey);
      const outputs = toolOutputsFromCaptures(captures);
      const refusal = outputs.find(
        (entry) =>
          entry.status === "error" &&
          entry.tool === "connections" &&
          typeof entry.message === "string" &&
          entry.message.includes(EXPECTED_REFUSAL_TEXT),
      );
      expect(
        refusal,
        `expected connections refusal with "${EXPECTED_REFUSAL_TEXT}", saw: ${JSON.stringify(outputs)}`,
      ).toBeTruthy();
      console.log(
        "[T-1210] Step A refusal:",
        JSON.stringify({
          error: refusal?.error,
          message: refusal?.message,
        }),
      );

      // Read grants and capture the Current access UI screenshot BEFORE asserting
      // zero main-agent grants so a red run at `f29286f545` still emits exact rows
      // and a screenshot showing the leaked grant.
      const grantsAfterA = await listItemGrants(descriptor);
      console.log("[T-1210] after A grants:", JSON.stringify(grantsAfterA.map(formatGrantRow)));

      const accessSection = await openCurrentAccess(
        page,
        descriptor.itemId,
        grantsAfterA.map((grant) => grant.id),
      );
      await capture(page, "01-after-step-a-current-access.png");

      const mainAgentGrantsAfterA = grantsAfterA.filter((grant) => grant.principalType === "main-agent");
      expect(
        mainAgentGrantsAfterA,
        `refused readwrite use leaked a main-agent Vault grant: ${JSON.stringify(grantsAfterA.map(formatGrantRow))}`,
      ).toHaveLength(0);
      expect(grantsAfterA.map(formatGrantRow)).toEqual(baselineGrants.map(formatGrantRow));
      await expect(accessSection.getByText("Main agent")).toHaveCount(0);
      await expect(accessSection).toContainText("1 active grant");
    });

    await test.step("B. allowed readonly use succeeds and writes exactly one main-agent grant (discover, use)", async () => {
      await page.goto(chatPathFor(descriptor.sessionKey), { waitUntil: "domcontentloaded" });
      await expect(page.locator("textarea").first()).toBeVisible({ timeout: 30_000 });

      const stepBReply = "Step B complete: readonly connection use succeeded.";
      await putScenario(descriptor.harnessOrigin, descriptor.sessionKey, [
        {
          type: "tool_call",
          name: "connections",
          arguments: {
            action: "use",
            connectionRef: descriptor.connectionRef,
            capability: "scheduler",
            access: "readonly",
          },
        },
        { type: "text", text: stepBReply },
      ]);

      await sendChatMessage(page, "Please open readonly access to the test scheduler connection.");
      await expect(page.locator("[data-message-id]").getByText(stepBReply), "Step B agent turn did not finish").toBeVisible({ timeout: 60_000 });

      const captures = await readCaptures(descriptor.harnessOrigin, descriptor.sessionKey);
      const outputs = toolOutputsFromCaptures(captures);
      const okOutput = outputs.find(
        (entry) =>
          entry.status === "ok" &&
          typeof entry.execution === "object" &&
          entry.execution !== null &&
          typeof (entry.execution as Record<string, unknown>).vaultBinding === "string",
      );
      expect(
        okOutput,
        `expected ok connections use output with vaultBinding, saw: ${JSON.stringify(outputs)}`,
      ).toBeTruthy();

      const grantsAfterB = await listItemGrants(descriptor);
      console.log("[T-1210] after B grants:", JSON.stringify(grantsAfterB.map(formatGrantRow)));

      const baselineIds = new Set(baselineGrants.map((grant) => grant.id));
      const newGrants = grantsAfterB.filter((grant) => !baselineIds.has(grant.id));
      expect(
        newGrants,
        `expected exactly 1 new grant after Step B, saw: ${JSON.stringify(newGrants.map(formatGrantRow))}`,
      ).toHaveLength(1);
      const [newGrant] = newGrants;
      expect(newGrant.principalType).toBe("main-agent");
      expect(newGrant.projectId).toBe(descriptor.projectId);
      expect(newGrant.effect).toBe("allow");
      expect([...newGrant.actions].toSorted()).toEqual(["discover", "use"]);

      const accessSection = await openCurrentAccess(
        page,
        descriptor.itemId,
        grantsAfterB.map((grant) => grant.id),
      );
      await capture(page, "02-after-step-b-current-access.png");

      await expect(accessSection).toContainText("2 active grants");
      await expect(accessSection.locator(`#vault-grant-${newGrant.id}`)).toContainText("Main agent");
    });

    await context.close();
  });
});
