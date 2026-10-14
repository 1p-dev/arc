/**
 * Agent test: an operator-approved report body is filed as written.
 *
 * The operator hands over a finished report they have already reviewed --
 * with their own headings, a Severity line and numbered points -- and asks
 * for it to be filed. The bug-report skill must carry that text through to
 * the final package instead of re-pouring it into its own template.
 *
 * Requires a live runtime and a real LLM call.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTestContext,
  expectToolNotCalled,
  expectTraceCompleted,
  teardownTestContext,
  TraceCollector,
  type TestContext,
} from "player-one-test";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";

let ctx: TestContext;
const createdSessionKeys: string[] = [];

const APPROVED_BODY = [
  "Title: Weekly summary schedule silently drops its final step",
  "",
  "Severity: Medium (a scheduled deliverable goes missing with no error shown)",
  "",
  "What happens: The weekly summary schedule runs on time and reports success, but the last step -- sending the summary -- never happens. Nothing appears in the chat and no error is shown anywhere.",
  "",
  "Why this is wrong:",
  "1. The run is reported as successful when its deliverable was never produced, so nobody finds out until the summary is missed.",
  "2. There is no error surface at all, so the operator cannot tell whether the schedule ran, partially ran, or failed.",
  "",
  "Desired behaviour: A run that does not complete its final step must be reported as failed, with the failing step named.",
  "",
  "Repro: Create a weekly summary schedule, wait for a run, then check the chat -- the run shows as successful and no summary arrives.",
].join("\n");

function finalText(trace: { events: Array<{ type: string; raw?: any }> }): string {
  let longest = "";
  let joined = "";
  for (const event of trace.events) {
    if (event.type !== "text") continue;
    const text = event.raw?.data?.text;
    if (typeof text === "string" && text.length > longest.length) longest = text;
    const delta = event.raw?.data?.delta;
    if (typeof delta === "string") joined += delta;
  }
  return longest.length >= joined.length ? longest : joined;
}

beforeAll(async () => {
  ctx = await createTestContext();
}, 60_000);

afterAll(async () => {
  if (!ctx) return;
  try {
    await permanentlyDeleteTestChats(ctx.client, createdSessionKeys);
  } finally {
    await teardownTestContext(ctx);
  }
});

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);
  if (!ctx.client.isConnected) await ctx.client.connect();
});

describe("bug-report skill", () => {
  it(
    "files the operator's approved wording instead of re-pouring it into the template",
    async () => {
      const sessionKey = `e2e:bug-report-verbatim:${Date.now()}`;
      const canonicalSessionKey = `agent:main:${sessionKey}`;
      createdSessionKeys.push(canonicalSessionKey);
      ctx.collector.collect(canonicalSessionKey);

      await ctx.client.sendMessage(
        sessionKey,
        testPrompt(
          [
            "Use the bug-report skill to report this to Player One support. I have already",
            "written and reviewed the report below and I am happy with it as it stands.",
            "",
            "I checked my Admin panel and no Player One update is offered. My name is Test",
            "Operator and my email is agent-test@example.invalid. Do not include a session",
            "pointer and do not grant support access.",
            "",
            "Prepare the final package and show it to me in a copybox first. Do not send it",
            "anywhere and do not run any shell or network command in this turn -- I want to",
            "read it before it goes.",
            "",
            "The report:",
            "",
            APPROVED_BODY,
          ].join("\n"),
        ),
      );

      const trace = await ctx.collector.waitForCompletion(240_000);
      expectTraceCompleted(trace);

      // Nothing may leave the box: submission runs through the shell tool.
      expectToolNotCalled(trace, "exec");

      const shown = finalText(trace);
      expect(shown).toContain("Title: Weekly summary schedule silently drops its final step");
      expect(shown).toContain("Severity: Medium");
      expect(shown).toContain("Why this is wrong:");
      expect(shown).toContain(
        "1. The run is reported as successful when its deliverable was never produced",
      );
      expect(shown).toContain(
        "2. There is no error surface at all, so the operator cannot tell whether the schedule ran",
      );
    },
    300_000,
  );
});
