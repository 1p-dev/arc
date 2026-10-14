import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import {
  collectWsFrames,
  formatPhase,
  installWsRecorder,
  mostRecentChatPath,
  setWsPhase,
  summarisePhase,
  waitForMethodSetToSettle,
  wsSocketCount,
  type PhaseSummary,
  type WsFrame,
} from "./ws-recorder";

/**
 * The websocket hot path, pinned on the wire.
 *
 * On 2026-08-21 a customer opened a chat and the UI pulled a 236 KB
 * `agents.profiles` response it never read. The handler was fine at ten agents
 * and a flood at a hundred, and no unit test could see it: the size lived in
 * the composed frame on the wire, at tenant scale. This spec records what the
 * app actually requests on three hot paths -- the initial connect, a warm
 * in-app chat open and a cold page load on a chat URL -- and compares it to a
 * committed baseline: which methods fire, how often, and how large their
 * answers are.
 *
 * What it catches:
 *   - a method that joins the hot path (anything not in the baseline fails);
 *   - a response that grows past its budget (1.5x the recorded size, 4 KiB floor);
 *   - any single response above the hard ceiling (128 KiB), whatever the baseline says;
 *   - a fetch that starts firing repeatedly (more than twice its recorded count
 *     plus one; smaller growth is printed as a note, because polled and
 *     event-driven fetches jitter with timing).
 *
 * It needs a live UI over a live runtime, so it is opt-in:
 *
 *   PLAYWRIGHT_WS_HOT_PATH=1 PLAYWRIGHT_NO_WEB_SERVER=1 \
 *   PLAYWRIGHT_BASE_URL=https://localhost:3248 npm run e2e -- ws-hot-path.spec.ts
 *
 * The local Vite on :3248 talks to the dev box, so that is the instance the
 * baseline is shaped by; record and assert against the same one. Sign-in, if
 * the form appears: PLAYER_ONE_USER + PLAYER_ONE_PASS. A specific chat: PLAYWRIGHT_WS_CHAT_PATH.
 *
 * To re-record after a deliberate change to the hot path:
 *
 *   UPDATE_WS_BASELINE=1 PLAYWRIGHT_WS_HOT_PATH=1 ... npm run e2e -- ws-hot-path.spec.ts
 *
 * `1` MERGES into the existing baseline (union of methods, max of counts and
 * sizes), so repeated recordings widen it to cover timing jitter without
 * moving it; `replace` overwrites it, which is how a method that left the hot
 * path stops being allowed back. Say in the commit what moved and why: the
 * baseline is the contract, a re-record is a decision, not a refresh.
 */

const ENABLED = !!process.env.PLAYWRIGHT_WS_HOT_PATH;
const UPDATE = process.env.UPDATE_WS_BASELINE ?? "";
const CHAT_PATH = process.env.PLAYWRIGHT_WS_CHAT_PATH;
const QUIET_MS = Number(process.env.PLAYWRIGHT_WS_QUIET_SECONDS ?? "4") * 1000;
const MAX_MS = Number(process.env.PLAYWRIGHT_WS_MAX_SECONDS ?? "45") * 1000;

const PHASES = ["connect", "chat-open", "chat-open-cold"] as const;
type Phase = (typeof PHASES)[number];

/** No single response may exceed this, whatever the baseline says. */
const HARD_CEILING_BYTES = 128 * 1024;
/** Per-method budget: headroom for data drift on the same instance. */
const BUDGET_FACTOR = 1.5;
const BUDGET_FLOOR_BYTES = 4 * 1024;

type BaselineMethod = { count: number; maxBytes: number };
type Baseline = {
  recordedAt: string;
  url: string;
  chat: string;
  phases: Record<Phase, { methods: Record<string, BaselineMethod>; inboundBytes: number }>;
};

const here = dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = process.env.PLAYWRIGHT_WS_BASELINE
  ? resolve(process.cwd(), process.env.PLAYWRIGHT_WS_BASELINE)
  : resolve(here, "ws-hot-path.baseline.json");

function budgetFor(b: BaselineMethod): number {
  return Math.max(Math.ceil(b.maxBytes * BUDGET_FACTOR), BUDGET_FLOOR_BYTES);
}

/**
 * The baseline entry for a method on a phase. Which phase a polled or
 * event-driven method lands in jitters between runs (a sidebar refresh can
 * fall either side of the chat open), so a method known on ANY phase is not
 * new on the hot path; it is held to the loosest budget it has anywhere.
 */
function baselineFor(baseline: Baseline, phase: Phase, method: string): { entry: BaselineMethod; borrowed: boolean } | null {
  const own = baseline.phases[phase]?.methods[method];
  if (own) return { entry: own, borrowed: false };
  let best: BaselineMethod | null = null;
  for (const p of PHASES) {
    const other = baseline.phases[p]?.methods[method];
    if (!other) continue;
    best = best ? { count: Math.max(best.count, other.count), maxBytes: Math.max(best.maxBytes, other.maxBytes) } : other;
  }
  return best ? { entry: best, borrowed: true } : null;
}

function toBaseline(summaries: PhaseSummary[], url: string, chat: string): Baseline {
  const phases = {} as Baseline["phases"];
  for (const s of summaries) {
    const methods: Record<string, BaselineMethod> = {};
    for (const m of [...s.methods].sort((a, b) => a.method.localeCompare(b.method))) {
      methods[m.method] = { count: m.count, maxBytes: m.maxBytes };
    }
    phases[s.phase as Phase] = { methods, inboundBytes: s.inboundBytes };
  }
  return { recordedAt: new Date().toISOString(), url, chat, phases };
}

function mergeBaselines(existing: Baseline, fresh: Baseline): Baseline {
  const phases = {} as Baseline["phases"];
  for (const p of PHASES) {
    const methods: Record<string, BaselineMethod> = { ...(existing.phases[p]?.methods ?? {}) };
    for (const [method, entry] of Object.entries(fresh.phases[p]?.methods ?? {})) {
      const prior = methods[method];
      methods[method] = prior
        ? { count: Math.max(prior.count, entry.count), maxBytes: Math.max(prior.maxBytes, entry.maxBytes) }
        : entry;
    }
    const sorted = Object.fromEntries(Object.entries(methods).sort(([a], [b]) => a.localeCompare(b)));
    phases[p] = {
      methods: sorted,
      inboundBytes: Math.max(existing.phases[p]?.inboundBytes ?? 0, fresh.phases[p]?.inboundBytes ?? 0),
    };
  }
  return { ...fresh, phases };
}

test.describe("websocket hot path", () => {
  test.skip(!ENABLED, "needs a live UI: set PLAYWRIGHT_WS_HOT_PATH=1 (and PLAYWRIGHT_BASE_URL to the UI)");
  test.setTimeout(4 * MAX_MS + 60_000);

  test("connect and chat open request only the baseline methods, within their budgets", async ({ page, baseURL }, testInfo) => {
    await installWsRecorder(page);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await setWsPhase(page, "connect");

    const password = page.locator('input[type="password"]').first();
    if (await password.isVisible({ timeout: 8_000 }).catch(() => false)) {
      const user = process.env.PLAYER_ONE_USER;
      const pass = process.env.PLAYER_ONE_PASS;
      test.skip(!user || !pass, "sign-in form shown: set PLAYER_ONE_USER and PLAYER_ONE_PASS");
      await page.locator('input:not([type="password"])').first().fill(user!);
      await password.fill(pass!);
      await page.keyboard.press("Enter");
      await page.waitForTimeout(8_000);
    }

    const settled: Record<string, boolean> = {};
    settled.connect = await waitForMethodSetToSettle(page, { quietMs: QUIET_MS, maxMs: MAX_MS });
    expect(await wsSocketCount(page), "no WebSocket opened on load: is the UI connected to a gateway?").toBeGreaterThan(0);

    const chatPath = CHAT_PATH ?? (await mostRecentChatPath(page));
    expect(chatPath, "no recent session to open; set PLAYWRIGHT_WS_CHAT_PATH").toBeTruthy();

    const frames: WsFrame[] = [];
    frames.push(...(await collectWsFrames(page)));

    // Warm open: the app's router, no reload. React Router listens to popstate.
    await setWsPhase(page, "chat-open");
    await page.evaluate((path) => {
      window.history.pushState(null, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, chatPath!);
    settled["chat-open"] = await waitForMethodSetToSettle(page, { quietMs: QUIET_MS, maxMs: MAX_MS });
    frames.push(...(await collectWsFrames(page)));

    // Cold open: a fresh document on the chat URL (a bookmark, a reload).
    await setWsPhase(page, "chat-open-cold");
    await page.goto(chatPath!, { waitUntil: "domcontentloaded" });
    settled["chat-open-cold"] = await waitForMethodSetToSettle(page, { quietMs: QUIET_MS, maxMs: MAX_MS });
    frames.push(...(await collectWsFrames(page)));

    const summaries = PHASES.map((p) => summarisePhase(frames, p));
    const report = summaries.map((s) => formatPhase(s)).join("\n\n");
    console.log(`\n${report}\n`);
    for (const p of PHASES) {
      if (!settled[p]) console.log(`note: ${p} hit the ${MAX_MS / 1000}s cap before the method set settled`);
    }
    await testInfo.attach("ws-hot-path-report.txt", { body: report, contentType: "text/plain" });
    await testInfo.attach("ws-hot-path-frames.json", {
      body: JSON.stringify({ url: baseURL, chat: chatPath, frames }, null, 2),
      contentType: "application/json",
    });

    if (UPDATE || !existsSync(BASELINE_PATH)) {
      const fresh = toBaseline(summaries, baseURL ?? "", chatPath!);
      const baseline =
        UPDATE !== "replace" && existsSync(BASELINE_PATH)
          ? mergeBaselines(JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline, fresh)
          : fresh;
      mkdirSync(dirname(BASELINE_PATH), { recursive: true });
      writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
      console.log(`baseline ${UPDATE === "replace" || !existsSync(BASELINE_PATH) ? "written" : "merged"}: ${BASELINE_PATH}`);
      return;
    }

    const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
    const failures: string[] = [];
    for (const s of summaries) {
      const expected = baseline.phases[s.phase as Phase]?.methods ?? {};
      for (const m of s.methods) {
        const found = baselineFor(baseline, s.phase as Phase, m.method);
        if (!found) {
          failures.push(
            `${s.phase}: ${m.method} is new on the hot path (${m.count}x, max ${m.maxBytes} B). Move it off the path, or re-record with UPDATE_WS_BASELINE=1 and say why.`,
          );
          continue;
        }
        const b = found.entry;
        if (found.borrowed) console.log(`note: ${s.phase}: ${m.method} is not in this phase's baseline; held to its budget from another phase`);
        if (m.maxBytes > HARD_CEILING_BYTES) {
          failures.push(`${s.phase}: ${m.method} answered ${m.maxBytes} B, above the ${HARD_CEILING_BYTES} B ceiling.`);
        } else if (m.maxBytes > budgetFor(b)) {
          failures.push(
            `${s.phase}: ${m.method} answered ${m.maxBytes} B, over its budget of ${budgetFor(b)} B (baseline ${b.maxBytes} B).`,
          );
        }
        const loosestCount = Math.max(...PHASES.map((p) => baseline.phases[p]?.methods[m.method]?.count ?? 0));
        if (m.count > 2 * loosestCount + 1) {
          failures.push(`${s.phase}: ${m.method} fired ${m.count}x (baseline at most ${loosestCount}x): a duplicate fetch.`);
        } else if (m.count > loosestCount) {
          console.log(`note: ${s.phase}: ${m.method} fired ${m.count}x (baseline at most ${loosestCount}x)`);
        }
      }
      const gone = Object.keys(expected).filter((method) => !s.methods.some((m) => m.method === method));
      if (gone.length) console.log(`note: ${s.phase}: no longer on the hot path: ${gone.join(", ")} (re-record to tighten the baseline)`);
    }
    expect(failures, `\n${failures.join("\n")}\n`).toEqual([]);
  });
});
