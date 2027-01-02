import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright proof for PR #1079 ("turn-on cards don't block", T-1207).
 *
 * Boots a real full-boot runtime with two fake accounts seeded off in Arc and a
 * loopback scripted model (`player-one-test-harness`), then drives the real UI:
 * 1. The agent calls the real `providers` tool (`action: "account_use"`, `allowed: true`).
 *    The tool answers at once with `pending: true` and an `approvalId`, and the agent's
 *    turn carries on and ends without waiting. (Red at the commit before #1079, where
 *    the tool blocks the turn waiting for the operator's answer.)
 * 2. The operator's card shows immediately inline in that chat and in the bell under
 *    "Work to take on".
 * 3. On the operator's Yes (`Once`) click in the UI, the switch turns on, the store
 *    records `approved by the operator on the card`, the Account Detail window shows
 *    "Use in Arc" on ("Arc may use this account."), and the chat receives the
 *    "… is turned on" note that wakes the agent.
 * 4. On a second ask, clicking `No` in the UI leaves the switch off, and the chat
 *    receives the "… stays off. Nothing was changed." note.
 *
 * Opt-in, because it boots a full runtime (~80 s and ~800 MB) and a browser:
 *
 *   PLAYWRIGHT_TURN_ON_CARD=1 npm run e2e -- --project=chromium turn-on-card-non-blocking.spec.ts
 *
 * Screenshots land in `TURN_ON_CARD_SHOT_DIR` (default `ui/test-results/turn-on-card/`).
 */

const ENABLED = process.env.PLAYWRIGHT_TURN_ON_CARD === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "a2a", "turn-on-card-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR = process.env.TURN_ON_CARD_SHOT_DIR ?? path.join(here, "..", "test-results", "turn-on-card");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type SeededAccount = {
  profileId: string;
  displayName: string;
  cardName: string;
};

type HarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  sessionKey: string;
  authProfilesPath: string;
  logPath: string;
  accounts: {
    yes: SeededAccount;
    no: SeededAccount;
  };
};

type HarnessCapture = {
  id: string;
  protocol: string;
  body?: {
    input?: Array<{ type?: string; output?: string; role?: string; content?: unknown }>;
  };
};

type AuthProfileStoreSnapshot = {
  arcUse?: Record<string, { allowed?: boolean; by?: string; at?: string }>;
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

async function startHarness(): Promise<HarnessDescriptor> {
  const existing = process.env.TURN_ON_CARD_DESCRIPTOR_JSON;
  if (existing) {
    return JSON.parse(await readFile(existing, "utf8")) as HarnessDescriptor;
  }

  const dir = path.join(tmpdir(), `turn-on-card-ui-${Date.now()}`);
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
      () => reject(new Error(`turn-on-card harness did not come up in ${BOOT_TIMEOUT_MS}ms:\n${out.slice(-4000)}`)),
      BOOT_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("turn-on-card-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`turn-on-card harness exited with ${code}:\n${out.slice(-4000)}`));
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

async function readAuthStore(authProfilesPath: string): Promise<AuthProfileStoreSnapshot> {
  return JSON.parse(await readFile(authProfilesPath, "utf8")) as AuthProfileStoreSnapshot;
}

/** Extract parsed JSON outputs of every `function_call_output` item across captures. */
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

test.describe("turn-on cards do not block the agent (#1079, T-1207)", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_TURN_ON_CARD=1; this boots a full runtime");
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

  test("answers pending at once, shows card in chat and bell, turns on on Yes and stays off on No", async ({
    browser,
  }) => {
    test.setTimeout(10 * 60 * 1000);

    const context = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const page = await openAuthenticatedChat(context, descriptor);

    const yesAccount = descriptor.accounts.yes;
    const noAccount = descriptor.accounts.no;
    const turn1CarryOnReply = "I asked on a card to turn on Fake Alpha and carried on without waiting.";
    const turn2CarryOnReply = "I asked on a card to turn on Fake Beta and carried on without waiting.";

    let firstApprovalId = "";

    await test.step("1. providers account_use answers pending at once and the turn ends without waiting", async () => {
      const beforeStore = await readAuthStore(descriptor.authProfilesPath);
      expect(beforeStore.arcUse?.[yesAccount.profileId]?.allowed).toBe(false);
      expect(beforeStore.arcUse?.[noAccount.profileId]?.allowed).toBe(false);

      await putScenario(descriptor.harnessOrigin, descriptor.sessionKey, [
        { type: "tool_call", name: "tools_load", arguments: { tools: ["providers"] } },
        {
          type: "tool_call",
          name: "providers",
          arguments: { action: "account_use", profileId: yesAccount.profileId, allowed: true },
        },
        { type: "text", text: turn1CarryOnReply },
        // Woken turn after the operator clicks Once (Yes): echoes the delivered system note into the chat.
        { type: "echo_new_messages" },
      ]);

      await sendChatMessage(page, `Please turn on Use in Arc for ${yesAccount.displayName}.`);

      // This is the non-blocking contract (#1079): the agent finishes its turn BEFORE the
      // operator answers the card. At the commit before #1079, `providers account_use`
      // blocks the turn for up to 5 minutes and this assertion fails red.
      await expect(
        page.locator("[data-message-id]").getByText(turn1CarryOnReply),
        "agent turn did not finish while the turn-on card was still waiting (blocking regression)",
      ).toBeVisible({ timeout: 30_000 });

      // Confirm from the loopback harness capture that the real `providers` tool returned
      // `{ status: "ok", pending: true, approvalId }` before the model produced its reply.
      const captures = await readCaptures(descriptor.harnessOrigin, descriptor.sessionKey);
      const outputs = toolOutputsFromCaptures(captures);
      const pendingOutput = outputs.find(
        (entry) => entry.profileId === yesAccount.profileId && entry.pending === true,
      );
      expect(pendingOutput, `expected pending providers tool output, saw: ${JSON.stringify(outputs)}`).toBeTruthy();
      expect(pendingOutput?.status).toBe("ok");
      expect(typeof pendingOutput?.approvalId).toBe("string");
      firstApprovalId = String(pendingOutput?.approvalId ?? "");
      expect(firstApprovalId.length).toBeGreaterThan(0);

      // The switch is still off until the operator answers.
      const midStore = await readAuthStore(descriptor.authProfilesPath);
      expect(midStore.arcUse?.[yesAccount.profileId]?.allowed).toBe(false);
    });

    await test.step("2. the operator's card shows immediately in the chat and in the bell", async () => {
      const expectedLine = `Turn on "Use in Arc" for ${yesAccount.cardName}?`;
      const chatCard = page.locator('[data-exec-approval-state="requested"]').first();
      await expect(chatCard).toBeVisible({ timeout: 15_000 });
      await expect(chatCard).toContainText(expectedLine);
      await expect(chatCard.getByRole("button", { name: "Once" })).toBeVisible();
      await expect(chatCard.getByRole("button", { name: "No" })).toBeVisible();

      await capture(page, "01-card-in-chat.png");

      // Open the Inbox from the ribbon immediately (skipping the 2-minute quiet window) and check the card
      // is there too. On the ribbon this opens the Inbox page, not the panel.
      const inbox = page.locator('[data-app-rail-entry="builtin:inbox"] a');
      await expect(inbox).toBeVisible({ timeout: 15_000 });
      await inbox.click();

      await expect(page.locator("[data-inbox-page]")).toBeVisible({ timeout: 15_000 });
      // The rail draws the list in the column beside the page, so look on the whole document.
      const row = page.locator(`[data-inbox-row="approval:${firstApprovalId}"]`);
      await expect(row, "card did not appear in the Inbox").toBeVisible({ timeout: 15_000 });
      await row.getByRole("button").first().click();
      const entry = page.locator(`[data-inbox-approval="${firstApprovalId}"]`);
      await expect(entry).toBeVisible({ timeout: 15_000 });
      await expect(entry).toContainText(expectedLine);

      await capture(page, "02-card-in-bell.png");

      // Back to the chat so the operator answers directly on the chat card.
      await page.goto(chatPathFor(descriptor.sessionKey), { waitUntil: "domcontentloaded" });
      await expect(page.locator("textarea").first()).toBeVisible({ timeout: 30_000 });
    });

    await test.step("3. clicking Yes flips the switch, updates the account window, and posts the turned-on note", async () => {
      const chatCard = page.locator('[data-exec-approval-state="requested"]').first();
      const onceBtn = chatCard.getByRole("button", { name: "Once" });
      // Take-on cards hold Once disabled for 1.5 s (`useCommandSeen`) until the text is seen.
      await expect(onceBtn).toBeEnabled({ timeout: 10_000 });
      await onceBtn.click();

      // The chat receives the "… is turned on" system note and wakes the agent.
      const expectedYesNote = `The operator said yes on the card, and "Use in Arc" for ${yesAccount.cardName} is turned on.`;
      await expect(
        page.locator("[data-message-id]").getByText(expectedYesNote).first(),
        "chat did not receive the woken turned-on note after operator clicked Yes",
      ).toBeVisible({ timeout: 45_000 });

      await capture(page, "03-after-yes-chat.png");

      // The store records the switch on, attributed to the operator's card approval.
      const afterYesStore = await readAuthStore(descriptor.authProfilesPath);
      expect(afterYesStore.arcUse?.[yesAccount.profileId]).toMatchObject({
        allowed: true,
        by: `${descriptor.sessionKey}: approved by the operator on the card`,
      });

      // Open the real Accounts page and click Fake Alpha's row so the Account Detail
      // window opens at the top with the "Use in Arc" section in view.
      await page.goto("/admin/accounts", { waitUntil: "domcontentloaded" });
      const alphaRow = page.locator(`[data-routing-row="${yesAccount.profileId}"]`);
      await expect(alphaRow, "Fake Alpha row did not appear on /admin/accounts").toBeVisible({ timeout: 30_000 });
      await alphaRow.getByText(yesAccount.displayName).first().click();

      const useInArcCard = page.locator(`[data-use-in-arc="${yesAccount.profileId}"]`);
      await expect(useInArcCard, "Account Detail window did not open for Fake Alpha").toBeVisible({
        timeout: 30_000,
      });
      await useInArcCard.scrollIntoViewIfNeeded();
      await expect(useInArcCard.locator("[data-use-in-arc-switch]")).toHaveAttribute("aria-checked", "true");
      await expect(useInArcCard.locator("[data-use-in-arc-status]")).toContainText("Arc may use this account.");

      await capture(page, "04-after-yes-account-window.png");
    });

    await test.step("4. on a second ask, clicking No leaves the switch off and the chat says so", async () => {
      await page.goto(chatPathFor(descriptor.sessionKey), { waitUntil: "domcontentloaded" });
      await expect(page.locator("textarea").first()).toBeVisible({ timeout: 30_000 });

      // `providers` stays loaded on this session (`SessionEntry.loadedTools`), so turn 2 calls it directly.
      await putScenario(descriptor.harnessOrigin, descriptor.sessionKey, [
        {
          type: "tool_call",
          name: "providers",
          arguments: { action: "account_use", profileId: noAccount.profileId, allowed: true },
        },
        { type: "text", text: turn2CarryOnReply },
        // Woken turn after the operator clicks No: echoes the delivered refusal note into the chat.
        { type: "echo_new_messages" },
      ]);

      await sendChatMessage(page, `Please turn on Use in Arc for ${noAccount.displayName}.`);

      await expect(page.locator("[data-message-id]").getByText(turn2CarryOnReply)).toBeVisible({ timeout: 30_000 });

      const expectedLine = `Turn on "Use in Arc" for ${noAccount.cardName}?`;
      const secondCard = page.locator('[data-exec-approval-state="requested"]').first();
      await expect(secondCard).toBeVisible({ timeout: 15_000 });
      await expect(secondCard).toContainText(expectedLine);

      // Operator says No immediately (No is never gated by `useCommandSeen`).
      await secondCard.getByRole("button", { name: "No" }).click();

      const expectedNoNote = `The operator said no on the card, so "Use in Arc" for ${noAccount.cardName} stays off. Nothing was changed.`;
      await expect(
        page.locator("[data-message-id]").getByText(expectedNoNote).first(),
        "chat did not receive the woken stays-off note after operator clicked No",
      ).toBeVisible({ timeout: 45_000 });

      await capture(page, "05-after-no-chat.png");

      // Switch remains off in the store and in the Account Detail window.
      const afterNoStore = await readAuthStore(descriptor.authProfilesPath);
      expect(afterNoStore.arcUse?.[noAccount.profileId]).toMatchObject({
        allowed: false,
        by: "operator",
      });

      await page.goto(`/admin/accounts?account=${encodeURIComponent(noAccount.profileId)}`, {
        waitUntil: "domcontentloaded",
      });
      const noUseInArcCard = page.locator(`[data-use-in-arc="${noAccount.profileId}"]`);
      await expect(noUseInArcCard).toBeVisible({ timeout: 30_000 });
      await expect(noUseInArcCard.locator("[data-use-in-arc-switch]")).toHaveAttribute("aria-checked", "false");
      await expect(noUseInArcCard.locator("[data-use-in-arc-status]")).toContainText("Arc never uses this account");
    });

    await context.close();
  });
});
