import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end check of "Service for voice notes and dictation" on Admin > Voice > Services, under What turns speech into
 * text.
 *
 * One real full-boot Player One runtime and the real UI, driven only by the operator's clicks: add an ElevenLabs
 * account and an OpenAI account with API keys on the Accounts page (the keys are fake and no provider is dialled to
 * connect them), then pick the service on the Services tab and read both lists back from the page. Nothing is
 * faked in the runtime; the harness is the account-pools one.
 * Opt-in, because it boots a runtime and a browser:
 *
 *   PLAYWRIGHT_VOICE_SERVICE=1 VOICE_SERVICE_SHOT_DIR=/tmp/voice-service-shots npm run e2e -- voice-service-picker.spec.ts
 *
 * Hold the shared `test-runner` lock while running.
 */

const ENABLED = process.env.PLAYWRIGHT_VOICE_SERVICE === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "account-pools", "account-pools-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR = process.env.VOICE_SERVICE_SHOT_DIR ?? path.join(here, "..", "test-results", "voice-service");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type HarnessDescriptor = { httpUrl: string; wsUrl: string; gatewayToken: string };

let harness: ChildProcessWithoutNullStreams | undefined;
let envInfo: HarnessDescriptor;
let shot = 0;

async function capture(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(700);
  shot += 1;
  await page.screenshot({ path: path.join(SHOT_DIR, `${String(shot).padStart(2, "0")}-${name}.png`), fullPage: true });
}

async function startHarness(): Promise<HarnessDescriptor> {
  const dir = path.join(tmpdir(), `voice-service-ui-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const descriptorPath = path.join(dir, "harness.json");
  const child = spawn(process.execPath, [TSX_CLI, HARNESS, descriptorPath], {
    cwd: path.join(REPO_ROOT, "runtime"),
    env: { ...process.env },
    detached: true,
  });
  harness = child;
  await new Promise<void>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`harness did not come up:\n${out.slice(-4000)}`)), BOOT_TIMEOUT_MS);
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
  return JSON.parse(await readFile(descriptorPath, "utf8")) as HarnessDescriptor;
}

async function openAccounts(context: BrowserContext): Promise<Page> {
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
  await expect(page.locator("[data-pool-add-account]")).toBeVisible({ timeout: 90_000 });
  return page;
}

/** The operator's clicks: Add account, Connect a new account, the provider's card, the key, then confirm what it is used for. */
async function addKeyAccount(page: Page, providerCard: string, fakeKey: string): Promise<void> {
  // With several pools the open pool's Add account lists the connected accounts first; a new one is under them.
  await page.locator("[data-pool-add-account]").click();
  await page.locator("[data-pool-connect-new-account]").click();
  const dialog = page.locator("[data-add-account-dialog]");
  await expect(dialog).toBeVisible({ timeout: 15_000 });
  await expect(dialog.locator("[data-provider-card]").first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(5_000); // the catalogue fills in after the first cards
  console.log(
    `CARDS ${await dialog.locator("[data-provider-card]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-provider-card")).join(","))}`,
  );
  const card = dialog.locator(`[data-provider-card="${providerCard}"]`);
  if (!(await card.isVisible({ timeout: 3_000 }).catch(() => false))) {
    console.log(
      `NO-CARD ${providerCard}; matching text: ${await dialog
        .locator("[data-provider-card]")
        .evaluateAll((nodes, wanted) => nodes.filter((n) => new RegExp(wanted, "i").test(n.textContent ?? "")).map((n) => `${n.getAttribute("data-provider-card")}=${n.textContent?.replace(/\s+/g, " ").slice(0, 60)}`).join(" ; "), providerCard)}; inputs: ${await dialog.locator("input").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("placeholder") ?? n.getAttribute("aria-label")).join(","))}`,
    );
  }
  await card.click();
  const key = dialog.locator('input[aria-label="API key"]');
  await expect(key).toBeVisible({ timeout: 30_000 });
  await key.fill(fakeKey);
  // A provider that sends data out asks for an "I understand" tick before it can be saved.
  for (const box of await dialog.getByRole("checkbox").all()) {
    if (await box.isVisible()) await box.check();
  }
  console.log(`DIALOG-BEFORE-CONNECT ${providerCard}: ${(await dialog.innerText()).replace(/\s+/g, " ").slice(0, 1500)}`);
  console.log(
    `BUTTONS ${await dialog.getByRole("button").evaluateAll((nodes) =>
      nodes.map((n) => `${n.textContent?.trim()}${(n as HTMLButtonElement).disabled ? "(disabled)" : ""}`).join(" | "),
    )}`,
  );
  await dialog.getByRole("button", { name: /^(connect|save|add|continue|complete setup)/i }).first().click();
  const lastStep = dialog.locator("[data-last-step]");
  await expect(lastStep).toBeVisible({ timeout: 60_000 });
  const useAuto = lastStep.getByRole("button", { name: "Use automatically" });
  if ((await useAuto.isVisible()) && (await useAuto.isEnabled())) {
    await useAuto.click();
    const confirm = page.getByRole("alertdialog").getByRole("button", { name: /^(allow|yes|confirm|use)/i });
    if (await confirm.first().isVisible({ timeout: 2_000 }).catch(() => false)) await confirm.first().click();
  } else {
    await dialog.locator("[data-add-account-close]").click();
  }
  await expect(dialog).toBeHidden({ timeout: 30_000 });
}

/** The row keys used automatically in one of the two lists, first first. */
async function keys(page: Page, kind: "transcription" | "call-listening"): Promise<string[]> {
  const list = page.locator(`[data-kind-lists="${kind}"]`).getByRole("list", { name: "Order" });
  return list.locator("[data-routing-row]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-routing-row") ?? ""));
}

test.describe("Service for voice notes and dictation", () => {
  test.skip(!ENABLED, "Set PLAYWRIGHT_VOICE_SERVICE=1 to boot a full runtime and a browser.");
  test.beforeAll(async () => {
    test.setTimeout(BOOT_TIMEOUT_MS + 60_000);
    await rm(SHOT_DIR, { recursive: true, force: true });
    await mkdir(SHOT_DIR, { recursive: true });
    envInfo = await startHarness();
  });

  test.afterAll(async () => {
    if (harness?.pid) {
      try {
        process.kill(-harness.pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  });

  test("one click puts one service first on voice notes and on dictation", async ({ context }) => {
    test.setTimeout(5 * 60 * 1000);
    const page = await openAccounts(context);
    await addKeyAccount(page, "elevenlabs", "xi-fake-key-for-the-picker-check");
    await addKeyAccount(page, "openai-api", "sk-fake-key-for-the-picker-check"); // secret-scan-ok: a made-up key, no provider is dialled

    // The lists' old address, which opens the part of Services that holds them now.
    await page.goto("/admin/voice/transcription", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/admin\/voice\/services\?open=text$/, { timeout: 60_000 });
    const picker = page.locator("[data-voice-service]");
    await expect(picker).toBeVisible({ timeout: 60_000 });
    console.log(`PICKER ${(await picker.innerText()).replace(/\s+/g, " ")}`);
    console.log(`KEYS transcription ${(await keys(page, "transcription")).join(",")}`);
    console.log(`KEYS call-listening ${(await keys(page, "call-listening")).join(",")}`);
    await capture(page, "picker-before");

    const radios = picker.getByRole("radio");
    await expect(radios.first()).toBeVisible();
    const names = await radios.evaluateAll((nodes) => nodes.map((n) => n.closest("label")?.textContent?.trim() ?? ""));
    expect(names).toEqual(expect.arrayContaining(["ElevenLabs", "OpenAI"]));

    // Pick each service in turn: both lists must lead with it afterwards, read back from the page.
    for (const name of ["OpenAI", "ElevenLabs"]) {
      const provider = name.toLowerCase();
      await picker.getByRole("radio", { name }).click();
      await expect(picker.getByRole("radio", { name })).toHaveAttribute("aria-checked", "true", { timeout: 30_000 });
      await expect(picker.locator("[data-voice-service-now]")).toHaveAttribute("data-voice-service-now", "same");
      expect((await keys(page, "transcription"))[0]).toMatch(new RegExp(`^${provider}/`));
      expect((await keys(page, "call-listening"))[0]).toMatch(new RegExp(`^${provider}/`));
      await capture(page, `picked-${provider}`);
    }

    // The picker and both lists it sets, light then dark, as the operator sees them.
    for (const scheme of ["light", "dark"] as const) {
      // The theme is next-themes' own browser setting (`aa-theme`), which the Theme choice in Settings writes.
      await page.evaluate((theme) => window.localStorage.setItem("aa-theme", theme), scheme);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator("[data-voice-service]")).toBeVisible({ timeout: 60_000 });
      await expect(page.locator("html")).toHaveClass(scheme === "dark" ? /\bdark\b/ : /^((?!\bdark\b).)*$/);
      await page.waitForTimeout(700);
      for (const [name, locator] of [
        ["picker", page.locator("[data-voice-service]")],
        ["voice-notes-list", page.locator('[data-kind-lists="transcription"]')],
        ["dictation-list", page.locator('[data-kind-lists="call-listening"]')],
      ] as const) {
        await locator.scrollIntoViewIfNeeded();
        shot += 1;
        await locator.screenshot({ path: path.join(SHOT_DIR, `${String(shot).padStart(2, "0")}-${name}-${scheme}.png`) });
      }
    }

    // The choice survives a reload: it is the lists' own order, kept by the runtime.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator("[data-voice-service]").getByRole("radio", { name: "ElevenLabs" })).toHaveAttribute(
      "aria-checked",
      "true",
      { timeout: 60_000 },
    );
    await capture(page, "after-reload");

    // A service the operator turned off for voice notes is not offered, and the page says why. The picker never turns
    // a row back on: turning one on can add spend, so that stays the operator's click on the list.
    const openaiRow = page.locator('[data-kind-lists="transcription"] [data-routing-row="openai/gpt-transcribe"]');
    await openaiRow.getByRole("button", { name: /^Options:/ }).click();
    await page.getByRole("group", { name: /^Options:/ }).getByRole("button", { name: /^Turn off for/ }).click();
    const picker2 = page.locator("[data-voice-service]");
    await expect(picker2.getByRole("radio", { name: "OpenAI" })).toHaveCount(0, { timeout: 30_000 });
    const notOffered = picker2.getByRole("list", { name: "Services not offered" });
    await expect(notOffered).toContainText("OpenAI is not offered. It is turned off for voice notes.");
    await expect(picker2.getByRole("radio", { name: "ElevenLabs" })).toHaveAttribute("aria-checked", "true");
    expect(await keys(page, "transcription")).toEqual(["elevenlabs/scribe_v2"]);
    await capture(page, "openai-turned-off");
  });
});
