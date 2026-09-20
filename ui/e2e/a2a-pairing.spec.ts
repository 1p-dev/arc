import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path, { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/**
 * The whole pairing journey, through the page, between two real instances.
 *
 * Author: lane `{01u}`. `runtime/test/a2a/pairing-journey.e2e.test.ts` walks
 * the same journey through the RPCs; this walks it through the UI, which is the
 * only thing that proves the page and not just the contract it was built from.
 * A person does the three halves no machine may: reads a code out of one
 * browser, types it into the other, and -- since the key-binding review -- says
 * back in the first one that the other person accepted it. That third act is
 * what makes the code mean anything on the asking side; without it the page
 * imported by itself on an unsigned "approved" and anybody who owned the link
 * could answer it.
 *
 * Opt-in, because it costs two full-boot runtimes (about 80 seconds and 800 MB
 * each) and a browser:
 *
 *   PLAYWRIGHT_A2A=1 PLAYWRIGHT_NO_WEB_SERVER=1 \
 *   PLAYWRIGHT_BASE_URL=http://localhost:3251 \
 *   npm run e2e -- a2a-pairing.spec.ts
 *
 * Hold the shared `test-runner` lock around it.
 *
 * HOW THE BROWSER IS AUTHENTICATED, because it is not obvious and the obvious
 * thing does not work. The UI never sends the shared gateway token on the
 * socket: it presents a stored per-device token, or a bootstrap token, and
 * nothing else (`ui/src/gateway/client.ts`, and the failed probe in
 * `planning/testing/browser-route-for-ui-verification.md`). So each context
 * mints ONE bootstrap token from its instance's shared-token-only route and
 * seeds it into `oc:gateway`. Pairing with a bootstrap token is auto-approved,
 * and the browser holds a per-device token from then on.
 */

const ENABLED = process.env.PLAYWRIGHT_A2A === "1";
// ESM: the package is `"type": "module"`, so there is no `__dirname` here.
const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, "..", "..");
const HARNESS = path.join(REPO_ROOT, "runtime", "test", "a2a", "pairing-ui-journey.harness.ts");
// The CLI entry rather than `node_modules/.bin/tsx`: that shim's shebang
// resolves `node` through a PATH a test worker has rewritten, and a system node
// too old to boot the runtime is what it finds ({07} lost a run to it).
const TSX_CLI = path.join(REPO_ROOT, "runtime", "node_modules", "tsx", "dist", "cli.mjs");
const SHOT_DIR = process.env.A2A_SHOT_DIR ?? path.join(here, "..", "test-results", "a2a");
const BOOT_TIMEOUT_MS = 10 * 60 * 1000;

type InstanceDescriptor = {
  name: string;
  httpUrl: string;
  wsUrl: string;
  gatewayToken: string;
  agentId: string;
  logPath: string;
};

let harness: ChildProcessWithoutNullStreams | undefined;
let instances: { alpha: InstanceDescriptor; beta: InstanceDescriptor };
let shot = 0;

/** Every screenshot numbered in journey order, so the folder reads as the story. */
async function capture(page: Page, name: string): Promise<void> {
  shot += 1;
  await page.screenshot({
    path: path.join(SHOT_DIR, `${String(shot).padStart(2, "0")}-${name}.png`),
    fullPage: true,
  });
}

/**
 * Boot the pair, in a child of our own.
 *
 * Playwright owns the browser and vitest owns the instance fixture, and neither
 * runner hosts the other, so the fixture runs as a process and says one line on
 * stdout when it is up.
 */
async function startInstances(): Promise<{ alpha: InstanceDescriptor; beta: InstanceDescriptor }> {
  // Attach to a pair somebody has already booted. Two full boots cost minutes,
  // and iterating on the browser half against a standing pair is the
  // difference between a ten-second loop and a four-minute one.
  const existing = process.env.A2A_INSTANCES_JSON;
  if (existing) {
    return JSON.parse(await readFile(existing, "utf8")) as {
      alpha: InstanceDescriptor;
      beta: InstanceDescriptor;
    };
  }

  const descriptorPath = path.join(await mkdtempDir(), "instances.json");
  // `process.execPath` and not a bare "node": inside a test worker the PATH is
  // rewritten and a bare name can resolve to a system node too old to boot the
  // runtime ({07} lost a run to exactly this).
  const child = spawn(process.execPath, [TSX_CLI, HARNESS, descriptorPath], {
    cwd: path.join(REPO_ROOT, "runtime"),
    env: { ...process.env },
    // Its own process group, so teardown can reach the gateways it spawned and
    // not just the script that spawned them. Two full-boot gateways left
    // holding their ports is the failure this is here to prevent.
    detached: true,
  });
  harness = child;

  const ready = new Promise<void>((resolve, reject) => {
    let out = "";
    const timer = setTimeout(
      () => reject(new Error(`instances did not come up in ${BOOT_TIMEOUT_MS}ms:\n${out.slice(-4000)}`)),
      BOOT_TIMEOUT_MS,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("a2a-ui-harness ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the instance harness exited with ${code}:\n${out.slice(-4000)}`));
    });
  });

  await ready;
  return JSON.parse(await readFile(descriptorPath, "utf8")) as {
    alpha: InstanceDescriptor;
    beta: InstanceDescriptor;
  };
}

async function mkdtempDir(): Promise<string> {
  const dir = path.join(tmpdir(), `a2a-ui-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * A browser pointed at one instance.
 *
 * The bootstrap token is minted per context and is single-use, so a context is
 * not reusable across runs and is not meant to be.
 */
async function openInstance(
  context: BrowserContext,
  instance: InstanceDescriptor,
): Promise<Page> {
  const minted = await fetch(`${instance.httpUrl}/__jobs__/device-bootstrap/issue`, {
    method: "POST",
    headers: { authorization: `Bearer ${instance.gatewayToken}` },
  });
  expect(minted.ok, `${instance.name} refused to mint a bootstrap token (${minted.status})`).toBe(true);
  const { token } = (await minted.json()) as { token: string };

  await context.addInitScript(
    ([wsUrl, bootstrapToken]) => {
      // Only when absent: once the browser has paired it holds a device token,
      // and re-seeding a spent bootstrap on every navigation would be noise at
      // best and a downgrade at worst.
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
    [instance.wsUrl, token] as const,
  );

  const page = await context.newPage();
  // Every confirm on this page is a deliberate "yes, do it" -- Playwright
  // dismisses dialogs by default, which would silently skip the action.
  page.on("dialog", (dialog) => void dialog.accept());
  await page.goto("/admin/connections");
  await expect(
    page.getByRole("heading", { name: "Agents you share" }),
    `${instance.name} never reached the Connections page -- check it is not sitting on the sign-in screen`,
  ).toBeVisible({ timeout: 90_000 });
  return page;
}

test.describe("two instances pair through the Connections page", () => {
  test.skip(!ENABLED, "set PLAYWRIGHT_A2A=1; this boots two full runtimes");
  test.describe.configure({ mode: "serial" });

  test.beforeAll(async () => {
    // A hook has its OWN timeout and it is 30 seconds by default, whatever the
    // test's is: without this the boot is killed at 30s and the harness dies
    // with SIGTERM, which reads as the instances failing rather than as the
    // runner giving up on them.
    test.setTimeout(BOOT_TIMEOUT_MS + 60_000);
    await mkdir(SHOT_DIR, { recursive: true });
    await rm(SHOT_DIR, { recursive: true, force: true });
    await mkdir(SHOT_DIR, { recursive: true });
    instances = await startInstances();
  });

  test.afterAll(async () => {
    test.setTimeout(180_000);
    // Only what this process started. A pair attached to through
    // A2A_INSTANCES_JSON belongs to whoever booted it.
    //
    // The whole GROUP, so the signal reaches the gateways even if the harness
    // is wedged: it spawned them, and they are what holds the ports.
    if (harness?.pid) {
      try {
        process.kill(-harness.pid, "SIGTERM");
      } catch {
        harness.kill("SIGTERM");
      }
    }
    // The harness stops both gateways on the signal; give it that chance
    // before the runner exits, or two full-boot processes are left holding
    // their ports.
    await new Promise<void>((resolve) => {
      if (!harness || harness.exitCode !== null) return resolve();
      // Long enough for a stop that has to wait for a boot to settle first.
      const timer = setTimeout(() => resolve(), 150_000);
      harness.on("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });

  test("publish, ask, read a code out, get it wrong, get it right, confirm, and revoke", async ({ browser }) => {
    test.setTimeout(20 * 60 * 1000);

    const alphaContext = await browser.newContext();
    const betaContext = await browser.newContext();
    const alpha = await openInstance(alphaContext, instances.alpha);
    const beta = await openInstance(betaContext, instances.beta);

    let shareUrl = "";
    let code = "";

    await test.step("alpha publishes an agent and gets a link", async () => {
      await alpha.getByRole("button", { name: /Choose an agent/ }).click();
      await alpha.getByRole("button", { name: new RegExp(`^${instances.alpha.agentId}`, "i") }).click();
      await alpha.getByRole("button", { name: "Publish" }).click();
      await expect(alpha.getByText("Send this link to the other person")).toBeVisible({ timeout: 30_000 });
      shareUrl = (await alpha.locator("code").first().innerText()).trim();
      expect(shareUrl).toContain("/__a2a__/agent/");
      await capture(alpha, "alpha-published");
    });

    await test.step("beta pastes the link and is given a code to read out", async () => {
      await beta.getByLabel("Link they sent you").fill(shareUrl);
      await beta.getByRole("button", { name: "Ask for access" }).click();
      const codeBlock = beta.getByText("Read this out to them");
      await expect(codeBlock).toBeVisible({ timeout: 60_000 });
      code = (await beta.locator("p.font-mono").first().innerText()).trim();
      expect(code.length).toBeGreaterThan(4);
      await capture(beta, "beta-code");
    });

    await test.step("alpha sees the request with the facts it needs", async () => {
      await alpha.getByRole("button", { name: "Refresh" }).click();
      await expect(alpha.getByText(/wants/).first()).toBeVisible({ timeout: 30_000 });
      await expect(alpha.getByText(/tries left|last try/).first()).toBeVisible();
      await capture(alpha, "alpha-request-waiting");
    });

    await test.step("a wrong code is refused in words, and costs a try", async () => {
      await alpha.getByLabel("Code they read out").fill("ZZZZZ-ZZZZZ");
      await alpha.getByRole("button", { name: "Approve" }).click();
      const refusal = alpha.getByRole("alert").first();
      await expect(refusal).toBeVisible({ timeout: 30_000 });
      // The wording moved with the derivation and this was the third place
      // still pinning the old sentence. A mismatch was a typo; the code is
      // derived from the exchange now, so it is a typo OR somebody in the
      // middle, and the page says both in that order.
      await expect(refusal).toContainText(/does not match/i);
      await expect(refusal).toContainText(/somebody may be in the middle/i);
      await capture(alpha, "alpha-wrong-code");
    });

    await test.step("the right code approves it", async () => {
      await alpha.getByLabel("Code they read out").fill(code);
      await alpha.getByRole("button", { name: "Approve" }).click();
      await expect(alpha.getByText("Nothing is waiting for you")).toBeVisible({ timeout: 60_000 });
      await expect(alpha.getByRole("button", { name: "End access" })).toBeVisible();
      await capture(alpha, "alpha-approved");
    });

    await test.step("beta is told they approved, and nothing is imported until a person says so", async () => {
      // THE SECOND HUMAN ACT, and the step this spec exists to prove. The page
      // polls `a2a.pair.poll` every five seconds while a code is on screen, and
      // that call reports and imports nothing: before the key-binding review it
      // was the claim, and the agent landed here by itself on the other side's
      // unsigned word. What the person sees is that they have approved and a
      // button that says what pressing it means.
      const approvedNotice = beta.getByText("They have approved on their side.");
      await expect(approvedNotice).toBeVisible({ timeout: 60_000 });
      // And the sentence that makes the code worth reading out: what to ask,
      // and that "no request here" means stop.
      await expect(beta.getByText(/did a request from you arrive/)).toBeVisible();
      await expect(beta.getByText(/stop here and do not finish it/)).toBeVisible();
      // Nothing has arrived yet, which is the whole point of the split. Asked
      // of the roster row itself: this used to read `getByText(/cannot be
      // messaged from this installation yet/)` and count zero, which the flip
      // to available dispatch turned into an assertion that cannot fail,
      // because the sentence it counted no longer exists anywhere.
      await expect(beta.locator("[data-a2a-imported]")).toHaveCount(0);
      await capture(beta, "beta-approved-awaiting-confirmation");
    });

    let importedAgentId = "";
    let importedAgentName = "";

    await test.step("beta's person confirms the code was accepted, and the agent arrives", async () => {
      await beta.getByRole("button", { name: "They said the code was accepted" }).click();

      // What arriving MEANS, asserted on the row rather than on a sentence.
      // Until 2026-09-20 this waited for "cannot be messaged from this
      // installation yet", which was true only while remote dispatch was
      // unavailable; the flip in section 02 chunk B deleted that wording, so
      // the step waited sixty seconds for a string no build can produce.
      const importedRow = beta.locator("[data-a2a-imported]").first();
      await expect(importedRow).toBeVisible({ timeout: 60_000 });
      await expect(importedRow.locator("[data-remote-agent-badge]")).toBeVisible();
      // And it is USABLE: dispatch is available now, so the row carries no
      // unavailable sentence at all. This is the assertion the old one was
      // trying to make, in the direction the product moved.
      await expect(importedRow.locator("[data-a2a-imported-unavailable]")).toHaveCount(0);

      importedAgentId = (await importedRow.getAttribute("data-a2a-imported")) ?? "";
      expect(importedAgentId).not.toBe("");
      importedAgentName = (await importedRow.locator("p").first().innerText()).trim();
      // Both guarded, and the name is the one that matters: the next step
      // asserts the composer's notice CONTAINS this string, and `toContainText("")`
      // passes against anything at all.
      expect(importedAgentName).not.toBe("");
      await capture(beta, "beta-imported");
    });

    await test.step("its chat says the messages leave this instance", async () => {
      // A new chat pre-selected to the imported agent: `/chat/<agent-id>` is a
      // deep link to a BLANK chat (Index.tsx disambiguates the splat), so this
      // opens no session, sends nothing and needs no model -- there is none in
      // this harness. The composer's notice is the other half of the badge:
      // the same execution kind decides both, and this one is what a person
      // reads before they type.
      await beta.goto(`/chat/${encodeURIComponent(importedAgentId)}`, {
        waitUntil: "domcontentloaded",
      });
      const notice = beta.locator("[data-external-audience-notice]");
      await expect(notice).toBeVisible({ timeout: 60_000 });
      // Under the roster's own display name, read from the row rather than
      // hard-coded, so a rename on either side cannot make this pass by luck.
      await expect(notice).toContainText(importedAgentName);
      await capture(beta, "beta-composer-external-audience");
    });

    await test.step("the shared agent is in beta's roster, marked as shared", async () => {
      // A bare `goto` here resolved without the page leaving the Connections
      // route, and the badge assertion then spent its whole minute looking at
      // the wrong page and reported "element not found" -- which reads as a
      // missing badge and is a navigation that did not happen. Wait for the
      // document, then say where we are, so a failure names the real one.
      await beta.goto("/agents", { waitUntil: "domcontentloaded" });
      await expect(beta).toHaveURL(/\/agents$/, { timeout: 30_000 });
      // By the attribute the badge carries for exactly this, not by its words:
      // selecting a marker by its prose is what left step 8 waiting on a
      // deleted sentence.
      const badge = beta.locator("[data-remote-agent-badge]").first();
      await expect(badge).toBeVisible({ timeout: 60_000 });
      // The page scrolls inside its own container, so `fullPage` captures one
      // viewport and the badge can sit below it. Bring it into view, or the
      // screenshot is evidence of the wrong thing.
      await badge.scrollIntoViewIfNeeded();
      await capture(beta, "beta-roster-badge");
    });

    await test.step("alpha ends the access", async () => {
      await alpha.goto("/admin/connections");
      await alpha.getByRole("button", { name: "End access" }).click();
      await expect(alpha.getByText("Ended").first()).toBeVisible({ timeout: 60_000 });
      await capture(alpha, "alpha-revoked");
    });

    await alphaContext.close();
    await betaContext.close();
  });
});
