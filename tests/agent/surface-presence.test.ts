/**
 * Surface presence -- agent-level test.
 *
 * Verifies the agent actually changes its formatting when a surface
 * transition lands in its session (planning/surface-presence.md):
 *
 *   1. voice.session.start on a text session writes the "Voice call started"
 *      system entry, and the next reply follows the channel-voice speech
 *      rules (no markdown -- it is read aloud).
 *   2. voice.session.end writes the "Voice call ended" entry, and the agent
 *      returns to normal webchat markdown when asked for it.
 *
 * Requires real LLM calls. Each turn takes up to a few minutes.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  createTestContext,
  teardownTestContext,
  type TestContext,
  TraceCollector,
} from "openclaw-test";

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  if (ctx) await teardownTestContext(ctx);
});

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);
  if (!ctx.client.isConnected) {
    await ctx.client.connect();
  }
});

const sessionKey = `agent:main:aa:${crypto.randomUUID()}`;
const callId = crypto.randomUUID();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Final assistant text of the trace. Stream frames carry either cumulative
 *  `text` or just `delta`, and the last frame is not guaranteed to be
 *  cumulative -- take the longest cumulative snapshot, falling back to
 *  concatenated deltas. */
function finalText(trace: { events: Array<{ type: string; raw?: any }> }): string {
  let longest = "";
  let joined = "";
  for (const e of trace.events) {
    if (e.type !== "text") continue;
    const text = e.raw?.data?.text;
    if (typeof text === "string" && text.length > longest.length) longest = text;
    const delta = e.raw?.data?.delta;
    if (typeof delta === "string") joined += delta;
  }
  return longest.length >= joined.length ? longest : joined;
}

async function historyDump(): Promise<string> {
  const res = await ctx.client.request("chat.history", { sessionKey, limit: 100 });
  return JSON.stringify(res);
}

async function sendAndWait(message: string, timeoutMs: number): Promise<string> {
  ctx.collector.collect(sessionKey);
  await ctx.client.sendMessage(sessionKey, message);
  const trace = await ctx.collector.waitForCompletion(timeoutMs);
  return finalText(trace);
}

describe("surface presence drives reply formatting", () => {
  it(
    "seed turn creates the transcript",
    async () => {
      const reply = await sendAndWait(
        "Quick check before a call: reply with one short sentence, nothing else.",
        180_000,
      );
      expect(reply.length).toBeGreaterThan(0);
    },
    200_000,
  );

  it(
    "voice start lands the call-started entry and the next reply follows speech rules",
    async () => {
      await ctx.client.request("voice.session.start", {
        agentId: "main",
        sessionKey,
        callId,
        transport: "test",
      });
      // Let the warm-up run and the delayed call-started retries settle
      // (recordVoiceCallStarted re-attempts at 3s/10s for fresh transcripts).
      await sleep(15_000);

      const history = await historyDump();
      expect(history).toContain("Voice call started");

      const reply = await sendAndWait(
        "Tell me briefly what you can help me with around the house.",
        180_000,
      );
      expect(reply.length).toBeGreaterThan(0);
      // Speech rules: spoken aloud, so no markdown structure of any kind.
      expect(reply).not.toMatch(/\*\*|^#+\s/m);
      expect(reply).not.toMatch(/^\s*[-*•]\s+\S/m);
      expect(reply).not.toMatch(/\[[^\]]+\]\([^)]+\)/);
    },
    300_000,
  );

  it(
    "voice end lands the call-ended entry and markdown comes back",
    async () => {
      await ctx.client.request("voice.session.end", { sessionKey });
      await sleep(2_000);

      const history = await historyDump();
      expect(history).toContain("Voice call ended");

      const reply = await sendAndWait(
        "The call is over and I am back on my screen. Give me a markdown bullet list of exactly three planets, one per line, each starting with a dash.",
        180_000,
      );
      expect(reply).toMatch(/^\s*-\s+\S/m);
    },
    200_000,
  );
});
