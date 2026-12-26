import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * End-to-end Playwright proof for T-1208 PR 2 (cheap first greeting, C for
 * greeting only):
 *
 * Boots a real full-boot fresh install (`onboarded: false`, untouched shipped
 * `BOOTSTRAP.md` on disk) with one inert fake `anthropic` API-key account
 * pointed at the loopback `player-one-test-harness`, then drives the real UI
 * with an Italian browser locale (`it-IT`) and `Europe/Rome` timezone:
 * 1. Opening `/` triggers exactly one kickoff turn on `anthropic/claude-haiku-5-5`
 *    at `low` effort, with 0 tools, a slim greeting prompt (no `BOOTSTRAP.md`
 *    preflight), and `languageHint=it` + `timezoneHint=Europe/Rome` passed into
 *    the kickoff message. The Italian greeting arrives cleanly.
 * 2. Real token count and USD cost are read from `sessions.usage` right after
 *    Turn 1 and logged.
 * 3. Replying with a name in the real BootstrapChat composer runs Turn 2 on the
 *    normal flagship route (the recommended Opus, at its own starting effort) with
 *    tools restored and the full `main` + `BOOTSTRAP.md` prompt, completing one
 *    setup step cleanly.
 *
 * Opt-in, because it boots a full runtime (~80 s) and Chromium:
 *
 *   PLAYWRIGHT_ONBOARDING_CHEAP_GREETING=1 npm run e2e -- --project=chromium onboarding-cheap-greeting.spec.ts
 */

const ENABLED = process.env.PLAYWRIGHT_ONBOARDING_CHEAP_GREETING === "1";
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "a2a", "onboarding-cheap-greeting-ui.harness.ts");
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR =
  process.env.ONBOARDING_CHEAP_GREETING_SHOT_DIR ?? path.join(here, "..", "test-results", "onboarding-cheap-greeting");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type HarnessDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  harnessOrigin: string;
  controlUrl: string;
  onboardingSessionKey: string;
  logPath: string;
};

type AnthropicRequestBody = {
  model?: string;
  system?: string | Array<{ type?: string; text?: string }>;
  tools?: unknown[];
  thinking?: { type?: string; budget_tokens?: number };
  output_config?: { effort?: string };
  messages?: Array<{ role?: string; content?: unknown }>;
};

type HarnessCapture = {
  id: string;
  protocol: string;
  estimatedInputTokens: number;
  responseStatus?: number;
  body: AnthropicRequestBody;
};

type SessionsUsageResponse = {
  totals?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
    totalCost?: number;
  };
  sessions?: Array<{
    key?: string;
    usage?: {
      input?: number;
      output?: number;
      cacheRead?: number;
      cacheWrite?: number;
      totalTokens?: number;
      totalCost?: number;
      modelUsage?: Array<{
        provider?: string;
        model?: string;
        count?: number;
        totals?: {
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          totalTokens?: number;
          totalCost?: number;
        };
      }>;
    };
  }>;
};

let harness: ChildProcessWithoutNullStreams | undefined;
let descriptor: HarnessDescriptor;

function flattenSystem(system: AnthropicRequestBody["system"]): string {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return "";
  return system.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n\n");
}

function flattenMessages(messages: AnthropicRequestBody["messages"]): string {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((m) => {
      if (typeof m.content === "string") return m.content;
      if (!Array.isArray(m.content)) return "";
      return m.content
        .map((part) => {
          if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") {
            return (part as { text: string }).text;
          }
          return "";
        })
        .join("\n");
    })
    .join("\n");
}

async function capture(page: Page, fileName: string): Promise<void> {
  await page.screenshot({
    path: path.join(SHOT_DIR, fileName),
    fullPage: true,
  });
}

async function startHarness(): Promise<HarnessDescriptor> {
  const existing = process.env.ONBOARDING_CHEAP_GREETING_DESCRIPTOR_JSON;
  if (existing) {
    return JSON.parse(await readFile(existing, "utf8")) as HarnessDescriptor;
  }

  const dir = path.join(tmpdir(), `onboarding-cheap-greeting-ui-${Date.now()}`);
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
          new Error(`onboarding-cheap-greeting harness did not come up in ${BOOT_TIMEOUT_MS}ms:\n${out.slice(-4000)}`),
        ),
      BOOT_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("onboarding-cheap-greeting-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`onboarding-cheap-greeting harness exited with ${code}:\n${out.slice(-4000)}`));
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

async function readProxyCaptures(controlUrl: string): Promise<HarnessCapture[]> {
  const res = await fetch(`${controlUrl}/captures`, { method: "GET" });
  expect(res.ok, `GET /captures failed (${res.status})`).toBe(true);
  const body = (await res.json()) as { requests?: HarnessCapture[] };
  return body.requests ?? [];
}

async function readUsage(controlUrl: string): Promise<SessionsUsageResponse> {
  const res = await fetch(`${controlUrl}/usage`, { method: "GET" });
  const raw = await res.text();
  expect(res.ok, `GET /usage failed (${res.status}): ${raw}`).toBe(true);
  return JSON.parse(raw) as SessionsUsageResponse;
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
            language: "Italian",
            sidecarUrl: "",
            sidecarToken: "",
          }),
        );
      }
    },
    [info.wsUrl, token, info.onboardingSessionKey] as const,
  );
}

test.describe("fresh-install cheap onboarding greeting and normal Turn 2 (T-1208 PR 2)", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_ONBOARDING_CHEAP_GREETING=1; this boots a full runtime");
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

  test("greets in Italian on cheap/low/slim/0-tools Turn 1, reports real usage cost, then runs Turn 2 setup step on normal flagship route", async ({
    browser,
  }) => {
    test.setTimeout(10 * 60 * 1000);

    const italianGreeting = "Ehi, non ho ancora un nome. Come vorresti chiamarmi?";
    const turn2Reply =
      "Nova mi piace! Dammi due minuti per la configurazione e accendo tutto. Prima di tutto, continuiamo in italiano?";

    await putScenario(descriptor.harnessOrigin, descriptor.onboardingSessionKey, [
      { type: "text", text: italianGreeting },
      { type: "text", text: turn2Reply },
    ]);
    await putScenario(descriptor.harnessOrigin, "default", [
      { type: "text", text: italianGreeting },
      { type: "text", text: turn2Reply },
    ]);

    const context = await browser.newContext({
      viewport: { width: 1280, height: 860 },
      locale: "it-IT",
      timezoneId: "Europe/Rome",
    });
    await authenticateContext(context, descriptor);
    const page = await context.newPage();

    let turn1SystemLen = 0;

    await test.step("1. Opening / fires cheap low-effort tool-free slim Italian greeting", async () => {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      try {
        await expect(page.getByText(italianGreeting)).toBeVisible({ timeout: 90_000 });
      } catch (err) {
        const bodyText = await page.locator("body").innerText().catch(() => "<unreadable>");
        const allCaps = await readProxyCaptures(descriptor.controlUrl).catch(() => []);
        const gwLog = await readFile(descriptor.logPath, "utf8").catch(() => "");
        console.error("[T-1208-DIAG] bodyText:", bodyText.slice(0, 1500));
        console.error(
          "[T-1208-DIAG] allCaptures:",
          allCaps.length,
          allCaps.map((c) => ({ protocol: c.protocol, model: c.body?.model, status: c.responseStatus })),
        );
        console.error("[T-1208-DIAG] gatewayLogTail:\n", gwLog.slice(-4000));
        throw err;
      }
      await capture(page, "01-italian-greeting.png");

      const captures = await readProxyCaptures(descriptor.controlUrl);
      expect(captures).toHaveLength(1);

      const cap1 = captures[0];
      expect(cap1.protocol).toBe("anthropic-messages");
      expect(cap1.body.model).toBe("claude-haiku-5-5");
      expect(cap1.body.output_config?.effort).toBe("low");
      expect(cap1.body.tools ?? []).toHaveLength(0);

      const systemText = flattenSystem(cap1.body.system);
      turn1SystemLen = systemText.length;
      expect(systemText).toContain("## first-run-greeting/SKILL.md");
      expect(systemText).not.toContain("## BOOTSTRAP.md");
      expect(systemText).not.toContain("first-run-setup/SKILL.md");
      expect(systemText.length).toBeLessThan(6_000);

      const userText = flattenMessages(cap1.body.messages);
      expect(userText).toContain("languageHint=it");
      expect(userText).toContain("timezoneHint=Europe/Rome");

      // Query real token count and USD cost from sessions.usage right after Turn 1.
      const usageRes = await readUsage(descriptor.controlUrl);
      const sessionUsage = usageRes.sessions?.find((s) => s.key === descriptor.onboardingSessionKey)?.usage;
      const totals = sessionUsage ?? usageRes.totals;
      expect(totals, `missing usage in ${JSON.stringify(usageRes)}`).toBeTruthy();
      expect(totals!.totalTokens ?? 0).toBeGreaterThan(0);
      expect(totals!.totalTokens ?? 0).toBeLessThan(3_000);
      expect(totals!.totalCost ?? 0).toBeGreaterThan(0);
      expect(totals!.totalCost ?? 0).toBeLessThan(0.01);

      console.log(
        `[T-1208-USAGE-TURN1] model=${cap1.body.model} effort=${cap1.body.output_config?.effort} tools=${(cap1.body.tools ?? []).length} systemChars=${systemText.length} estimatedInputTokens=${cap1.estimatedInputTokens} usage=${JSON.stringify(totals)}`,
      );
    });

    await test.step("2. Operator setup reply runs Turn 2 on normal flagship route with tools and full BOOTSTRAP.md prompt", async () => {
      const composer = page.locator("textarea").first();
      await expect(composer).toBeVisible({ timeout: 30_000 });
      await composer.fill("Chiamami Nova");
      await composer.press("Enter");

      try {
        await expect(page.getByText(turn2Reply)).toBeVisible({ timeout: 90_000 });
      } catch (err) {
        const bodyText = await page.locator("body").innerText().catch(() => "<unreadable>");
        const allCaps = await readProxyCaptures(descriptor.controlUrl).catch(() => []);
        const gwLog = await readFile(descriptor.logPath, "utf8").catch(() => "");
        console.error("[T-1208-DIAG-T2] bodyText:", bodyText.slice(0, 1500));
        console.error(
          "[T-1208-DIAG-T2] allCaptures:",
          allCaps.length,
          allCaps.map((c) => ({
            protocol: c.protocol,
            model: c.body?.model,
            tools: (c.body?.tools ?? []).length,
            status: c.responseStatus,
          })),
        );
        console.error("[T-1208-DIAG-T2] gatewayLogTail:\n", gwLog.slice(-4000));
        throw err;
      }
      await capture(page, "02-turn2-normal-route.png");

      const captures = await readProxyCaptures(descriptor.controlUrl);
      expect(captures).toHaveLength(2);

      const cap2 = captures[1];
      expect(cap2.protocol).toBe("anthropic-messages");
      expect(cap2.body.model).not.toBe("claude-haiku-5-5");
      // Whichever Opus the catalogue recommends today, at its own starting level and never at the greeting's low one.
      expect(cap2.body.model).toMatch(/^claude-opus-/);
      expect(cap2.body.output_config?.effort).toMatch(/^(medium|high|xhigh|max)$/);
      expect((cap2.body.tools ?? []).length).toBeGreaterThan(0);
      // The welcome's tools are there in full from this first ordinary turn, with nothing loaded for them.
      const inFull = (cap2.body.tools ?? [])
        .map((tool) => tool as { name?: string; defer_loading?: boolean })
        .filter((tool) => tool.defer_loading !== true)
        .map((tool) => tool.name);
      expect(inFull).toEqual(expect.arrayContaining(["site_admin", "onboarding_complete", "panel_command"]));

      const systemText2 = flattenSystem(cap2.body.system);
      expect(systemText2).not.toContain("## first-run-greeting/SKILL.md");
      expect(systemText2).toContain("## BOOTSTRAP.md");
      expect(systemText2).toContain("## first-run-setup/SKILL.md");
      expect(systemText2.length).toBeGreaterThan(turn1SystemLen * 5);

      console.log(
        `[T-1208-TURN2] model=${cap2.body.model} effort=${cap2.body.output_config?.effort} tools=${(cap2.body.tools ?? []).length} systemChars=${systemText2.length} estimatedInputTokens=${cap2.estimatedInputTokens}`,
      );
    });

    await context.close();
  });
});
