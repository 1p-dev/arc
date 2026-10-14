/**
 * Compaction against the test harness provider -- runtime-side smoke.
 *
 * Deterministic and LLM-free: the harness answers every provider request,
 * including the compaction the overflow triggers. What this proves that a unit
 * test cannot is that the WHOLE path holds together -- the trigger fires, the
 * compactor's request reaches the provider in its isolated carrier, the
 * checkpoint comes back and decodes, the thread ends up below the trigger, and
 * the durable record says so.
 *
 * The invariants here are the ones production broke, each with its incident:
 *   - a checkpoint cut by the output cap is not silently accepted (#579)
 *   - the compactor's request carries no base prompt and no tools
 *   - compaction reduces the thread below its own trigger
 *   - the durable status entry records the operation
 *
 * Scenarios are posted to the harness control plane, which is loopback-only on
 * the runtime host, so every control call goes over `ctx.ssh`. The compactor
 * carries the session's correlation headers, so a scenario posted for a session
 * scripts the compaction that session triggers.
 *
 * Requires `.env.test`, a live runtime with PLAYER_ONE_TEST_HARNESS_PROVIDER=1, SSH,
 * and PLAYER_ONE_TEST_PROJECT_ID for the dedicated live-test project.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
} from "player-one-test";
import { permanentlyDeleteTestChats } from "../helpers/chat-trash.js";

const HARNESS_PROVIDER = "player-one-test-harness";
/**
 * Small enough that a couple of dozen turns overflow it, large enough that the
 * base prompt still fits with room to grow into.
 *
 * The window has to clear the base prompt by a wide margin, not merely exceed
 * it. Measured live on mai 2026-08-23: the first turn of this test already
 * estimates ~35,000 tokens, which is the instructions and tool schemas, not the
 * filler. On `chat-32k` that means turn one is refused outright with
 * `context_window_exceeded`, every later turn likewise, and compaction never
 * runs at all -- the thread is in the `base_prompt_exceeds_model_window` state,
 * which is a different bug's fixture. `chat-64k` leaves ~29,000 tokens of
 * headroom, which this test's filler crosses in about eighteen turns.
 */
const HARNESS_MODEL = "chat-64k";
const CONTROL_PORT = 19_791;
const RUN_TIMEOUT_MS = 120_000;

let ctx: TestContext;
let projectId = "";
const createdSessionKeys: string[] = [];

type HarnessCapture = {
  body: Record<string, unknown>;
  outputCap?: number;
  outputTruncated?: boolean;
  compactionRequest?: boolean;
};

beforeAll(async () => {
  ctx = await createTestContext();
  projectId = process.env.PLAYER_ONE_TEST_PROJECT_ID?.trim() ?? "";
  expect(projectId, "PLAYER_ONE_TEST_PROJECT_ID names the dedicated live-test project").toBeTruthy();
  const control = JSON.parse(await harnessControl("GET", "/control")) as { provider?: string };
  expect(control.provider, "the harness control plane must be reachable on the gateway").toBe(
    HARNESS_PROVIDER,
  );
}, 60_000);

afterAll(async () => {
  if (!ctx) return;
  try {
    for (const key of createdSessionKeys) {
      for (const id of [key, `${key}#compaction`]) {
        await harnessControl("DELETE", `/control/state/${encodeURIComponent(id)}`).catch(() => "");
      }
    }
    await permanentlyDeleteTestChats(ctx.client, createdSessionKeys);
  } finally {
    await teardownTestContext(ctx);
  }
});

/** Reach the loopback-only control plane through the runtime host. */
async function harnessControl(
  method: "GET" | "PUT" | "DELETE",
  path: string,
  body?: unknown,
): Promise<string> {
  const url = `http://127.0.0.1:${CONTROL_PORT}${path}`;
  const parts = ["curl", "--fail-with-body", "--silent", "--show-error", "--max-time", "25"];
  if (body !== undefined) {
    parts.push("--header", "'content-type: application/json'");
    // Single-quoted heredoc-free payload: the JSON never contains a quote of
    // its own because it is machine-built here.
    parts.push("--data", `'${JSON.stringify(body).replaceAll("'", "'\\''")}'`);
  }
  parts.push("--request", method, `'${url}'`);
  return await ctx.ssh.exec(parts.join(" "), 30_000);
}

async function postScenario(sessionKey: string, steps: unknown[]): Promise<void> {
  const raw = await harnessControl("PUT", `/control/scenarios/${encodeURIComponent(sessionKey)}`, {
    steps,
  });
  expect(JSON.parse(raw)).toMatchObject({ id: sessionKey });
}

async function readCaptures(sessionKey: string): Promise<HarnessCapture[]> {
  const raw = await harnessControl("GET", `/control/requests/${encodeURIComponent(sessionKey)}`);
  const parsed = JSON.parse(raw) as { requests?: HarnessCapture[] };
  return parsed.requests ?? [];
}

/** A fresh session in the dedicated project, routed to the harness model. */
async function routedSession(label: string): Promise<string> {
  const sessionKey = `e2e:compaction-${label}:${Date.now()}`;
  createdSessionKeys.push(`agent:main:${sessionKey}`);
  const stamped = await ctx.client.request<{ ok?: boolean }>("session_index.assignInitial", {
    sessionKey: `agent:main:${sessionKey}`,
    projectId,
  });
  expect(stamped.ok, "the session must be stamped into the dedicated test project").toBe(true);
  const patched = await ctx.client.request<{ ok?: boolean; modelRefused?: unknown }>(
    "sessions.patch",
    { key: `agent:main:${sessionKey}`, model: `${HARNESS_PROVIDER}/${HARNESS_MODEL}` },
  );
  expect(patched.ok).toBe(true);
  expect(patched.modelRefused).toBeUndefined();
  await harnessControl("DELETE", `/control/state/${encodeURIComponent(`agent:main:${sessionKey}`)}`);
  return sessionKey;
}

async function sendAndWait(sessionKey: string, message: string): Promise<void> {
  const { runId } = await ctx.client.sendMessage(sessionKey, message);
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const result = await ctx.client.request<{ waitExpired?: boolean }>("agent.wait", {
      runId,
      timeoutMs: Math.min(25_000, Math.max(1, deadline - Date.now())),
    });
    if (result.waitExpired !== true) return;
  }
  throw new Error(`run stayed active beyond ${RUN_TIMEOUT_MS}ms: ${sessionKey}`);
}

async function contextUsage(sessionKey: string) {
  return await ctx.client.request<{
    effective: number;
    compactionTriggerTokens: number;
  }>("session_index.context_usage", { sessionKey: `agent:main:${sessionKey}` });
}

async function reports(sessionKey: string) {
  const response = await ctx.client.request<{ reports?: unknown[] }>("chat.reports.list", {
    sessionKey: `agent:main:${sessionKey}`,
  });
  return response.reports ?? [];
}

/**
 * The newest durable compaction status state, or "none".
 *
 * The status entry is the RECORD of what happened; `chat.reports.list` carries
 * only successes, so a failure is legible here and nowhere else.
 */
async function latestCompactionState(sessionKey: string): Promise<string> {
  const key = `agent:main:${sessionKey}`;
  const probe = await ctx.client.request<{ totalMessages?: number }>("debug.session.read", {
    sessionKey: key,
    offset: 0,
    limit: 1,
    messagesOnly: false,
    fullSystemPrompt: false,
    tokenAnalysis: false,
  });
  const total = probe.totalMessages ?? 0;
  const tail = 24;
  const page = await ctx.client.request<{ messages?: unknown[] }>("debug.session.read", {
    sessionKey: key,
    offset: Math.max(0, total - tail),
    limit: tail,
    messagesOnly: false,
    fullSystemPrompt: false,
    tokenAnalysis: false,
  });
  const states = (page.messages ?? [])
    .map((value) => {
      // `debug.session.read` wraps each entry as `{ raw: { message } }`. Reading
      // `value.message` finds nothing and every status silently reads as "none",
      // which is not distinguishable from a compaction that never ran -- the
      // exact confusion this helper exists to prevent.
      const entry = value as { raw?: { message?: { playerOneSystem?: unknown } } };
      const meta = entry?.raw?.message?.playerOneSystem as
        | { type?: string; data?: Record<string, unknown> }
        | undefined;
      if (meta?.type !== "compaction") return undefined;
      const payload = meta.data;
      return payload?.source === "compaction" && payload?.event === "status"
        ? String(payload.state ?? "")
        : undefined;
    })
    .filter((state): state is string => Boolean(state));
  return states.at(-1) ?? "none";
}

const TERMINAL_COMPACTION_STATES = ["completed", "failed", "cancelled", "skipped"];

/**
 * Wait for the report the completed status promises.
 *
 * The durable status and the report index are written by different steps, so a
 * status of `completed` can be visible a beat before `chat.reports.list` shows
 * the report. Asserting the count the instant the status lands reads that gap
 * as "compaction produced nothing".
 */
async function waitForReports(sessionKey: string, want: number): Promise<unknown[]> {
  const deadline = Date.now() + 30_000;
  let latest = await reports(sessionKey);
  while (latest.length < want && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    latest = await reports(sessionKey);
  }
  return latest;
}

/**
 * Grow the thread until a compaction reaches a terminal state.
 *
 * Stops on failure as well as success: the truncated-checkpoint case never
 * produces a report, and waiting for one there would burn every turn.
 * Returns the turn it settled on, or 0 if it never did.
 */
async function growUntilCompacted(sessionKey: string, maxTurns: number): Promise<number> {
  for (let turn = 1; turn <= maxTurns; turn += 1) {
    await sendAndWait(sessionKey, `filler turn ${turn}: ${"padding ".repeat(400)}`);
    if ((await reports(sessionKey)).length > 0) return turn;
    if (TERMINAL_COMPACTION_STATES.includes(await latestCompactionState(sessionKey))) return turn;
  }
  return 0;
}

describe("compaction against the test harness", () => {
  it(
    "compacts an overflowing thread, in an isolated carrier, below its own trigger",
    async () => {
      const sessionKey = await routedSession("reduces");
      const turns = await growUntilCompacted(sessionKey, 24);
      expect(turns, "the thread should have overflowed and compacted").toBeGreaterThan(0);

      // It reduced, and it reduced BELOW the trigger -- a compaction that
      // leaves the thread above its own trigger compacts again on the next
      // turn, which is the loop this assertion exists to catch. The trigger is
      // optional on the usage shape, and `n < undefined` is false, so assert
      // its presence first or an absent trigger reads as "stayed too big".
      expect(await waitForReports(sessionKey, 1)).toHaveLength(1);
      const usage = await contextUsage(sessionKey);
      expect(typeof usage.compactionTriggerTokens).toBe("number");
      expect(usage.effective).toBeLessThan(usage.compactionTriggerTokens);

      // The compactor's request carried no base prompt and no tools: two
      // messages, a system instruction and the envelope, nothing else. This is
      // the transport guarantee the whole design rests on.
      const captures = await readCaptures(`agent:main:${sessionKey}`);
      const compaction = captures.filter((capture) => capture.compactionRequest === true);
      // One request when the whole source fits, more when it does not: the
      // compactor tries the whole thing and divides only on refusal, then
      // concatenates the pieces into the single checkpoint asserted above.
      // Observed live on mai 2026-08-23: this thread divides into two. The
      // count is not the invariant -- the carrier is.
      expect(compaction.length).toBeGreaterThan(0);
      for (const capture of compaction) {
        const body = capture.body as { messages?: { role?: string }[]; tools?: unknown };
        expect(body.tools).toBeUndefined();
        expect(body.messages?.map((message) => message.role)).toEqual(["system", "user"]);
        expect(capture.outputTruncated).toBe(false);
      }

      // A continuation does not trigger a second compaction.
      await sendAndWait(sessionKey, "continue");
      expect(await reports(sessionKey)).toHaveLength(1);
    },
    600_000,
  );

  it(
    "does not accept a checkpoint the provider cut at the output cap",
    async () => {
      const sessionKey = await routedSession("truncated");
      // Scripted against the compaction-only key, so it applies to whichever
      // turn triggers compaction and never to an ordinary turn. The checkpoint
      // is far larger than any cap the compactor sends, so the harness cuts it
      // and the closing tag never arrives. That is #579, reproduced.
      await postScenario(`agent:main:${sessionKey}#compaction`, [
        { type: "checkpoint", padTokens: 200_000 },
      ]);
      await growUntilCompacted(sessionKey, 24);

      const captures = await readCaptures(`agent:main:${sessionKey}`);
      const truncated = captures.filter((capture) => capture.outputTruncated === true);
      expect(truncated.length, "the harness should have cut the checkpoint").toBeGreaterThan(0);
      expect(truncated[0].compactionRequest).toBe(true);

      // A cut checkpoint must never become the thread's history. `reports.list`
      // returns successful compactions only, so it staying empty IS the
      // assertion: the decoder refused the artefact rather than storing a
      // summary that stops mid-sentence.
      expect(await reports(sessionKey)).toHaveLength(0);

      // And the refusal is recorded rather than silent -- a compaction that
      // fails invisibly is how a thread sits at its ceiling with nothing in
      // the transcript explaining why.
      //
      // Pinned as "terminal but not completed" rather than one word: a rejected
      // checkpoint records `cancelled` here (observed live on mai 2026-08-23),
      // not `failed`. Whether that is the right word is a separate question --
      // "cancelled" reads as though someone stopped it, when validation
      // refused it -- but the invariant this test owns is that the thread did
      // not silently absorb a truncated summary, and that holds either way.
      const state = await latestCompactionState(sessionKey);
      expect(TERMINAL_COMPACTION_STATES).toContain(state);
      expect(state).not.toBe("completed");
      expect(state).not.toBe("none");
    },
    600_000,
  );
});
