/**
 * Unit tests — runtime PENDING_FLOW_ASKS prompt renderer.
 *
 * `renderPendingAsksSection(sessionKey)` is the function the
 * before_prompt_build hook (the prompt builder) calls. It queries
 * pending_asks for the session and returns the block injected at the
 * top of the system prompt. Empty string on no open asks (the common
 * case). When multiple asks are open, urgency-then-createdAt ordering
 * determines what the LLM sees first.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as nodeFs from "node:fs";
import * as nodePath from "node:path";
import * as nodeOs from "node:os";
import { setOrchestrationDbPathForTests as setDbPathForTests, closeOrchestrationDb as closeDb } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createAsk, markCompleted } from "../../runtime/src/flowdown/runtime/pending-asks.js";
import { renderPendingAsksSection } from "../../runtime/src/flowdown/runtime/pending-asks-prompt.js";

let tmpDb: string;

beforeEach(() => {
  const dir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "v4-prompt-hook-"));
  tmpDb = nodePath.join(dir, "test.db");
  setDbPathForTests(tmpDb);
});

afterEach(() => {
  closeDb();
  setDbPathForTests(null);
  try { nodeFs.rmSync(nodePath.dirname(tmpDb), { recursive: true, force: true }); } catch { /* best effort */ }
});

const SESS = "agent:main:telegram:1234";

function ask(correlationId: string, overrides: { urgency?: string; goal?: string; mediatorSessionKey?: string; sleepFirstMs?: number } = {}) {
  return createAsk({
    correlationId,
    kind: "human",
    ownerRunId: "run_test",
    ownerStep: null,
    mediatorSessionKey: overrides.mediatorSessionKey ?? SESS,
    target: { kind: "session", sessionKey: SESS },
    goal: overrides.goal ?? "Approve action",
    schema: { type: "object", properties: { outcome: { type: "string" } }, required: ["outcome"] },
    idleTimeoutMs: 5 * 60_000,
    hardTimeoutMs: 24 * 3600_000,
    metadata: overrides.urgency ? { urgency: overrides.urgency } : null,
  });
}

describe("renderPendingAsksSection", () => {
  it("returns an empty string when no asks are open for the session", () => {
    expect(renderPendingAsksSection(SESS)).toBe("");
  });

  it("returns an empty string for a falsy sessionKey", () => {
    expect(renderPendingAsksSection("")).toBe("");
    expect(renderPendingAsksSection(null)).toBe("");
    expect(renderPendingAsksSection(undefined)).toBe("");
  });

  it("renders the PENDING_FLOW_ASKS header + a single ask block when one is open", () => {
    ask("cor_one", { urgency: "normal", goal: "Approve refund £25 to Alice" });
    const section = renderPendingAsksSection(SESS);
    expect(section).toContain("# PENDING_FLOW_ASKS");
    expect(section).toContain("[cor_one] urgency=normal");
    expect(section).toContain("Goal: <flow_goal>Approve refund £25 to Alice</flow_goal>");
    expect(section).toContain('"outcome"'); // schema JSON inlined
    expect(section).toContain("complete_ask({correlationId, payload})");
    expect(section).toContain("fail_ask({correlationId, reason})");
  });

  it("includes idle + hard deadlines per ask", () => {
    ask("cor_x");
    const section = renderPendingAsksSection(SESS);
    expect(section).toMatch(/Idle deadline: \d{4}-/);
    expect(section).toMatch(/Hard deadline: \d{4}-/);
  });

  it("sorts critical asks before normal, normal before fyi", () => {
    ask("cor_a", { urgency: "normal" });
    ask("cor_b", { urgency: "critical" });
    ask("cor_c", { urgency: "fyi" });
    const section = renderPendingAsksSection(SESS);
    const idxB = section.indexOf("[cor_b]");
    const idxA = section.indexOf("[cor_a]");
    const idxC = section.indexOf("[cor_c]");
    expect(idxB).toBeGreaterThan(-1);
    expect(idxB).toBeLessThan(idxA);
    expect(idxA).toBeLessThan(idxC);
  });

  it("defaults urgency to 'normal' when metadata is null or missing the field", () => {
    ask("cor_a"); // no metadata.urgency
    const section = renderPendingAsksSection(SESS);
    expect(section).toContain("[cor_a] urgency=normal");
  });

  it("excludes asks completed (or otherwise terminal) for the same session", () => {
    const open = ask("cor_open");
    const done = ask("cor_done");
    markCompleted(done.correlationId, { outcome: "approved" });
    const section = renderPendingAsksSection(SESS);
    expect(section).toContain(open.correlationId);
    expect(section).not.toContain(done.correlationId);
  });

  it("excludes asks bound to a different mediator session", () => {
    ask("cor_mine", { mediatorSessionKey: SESS });
    ask("cor_theirs", { mediatorSessionKey: "agent:main:telegram:9999" });
    const section = renderPendingAsksSection(SESS);
    expect(section).toContain("cor_mine");
    expect(section).not.toContain("cor_theirs");
  });

  it("renders multiple asks in one block when several are open at once", () => {
    ask("cor_one", { urgency: "normal" });
    ask("cor_two", { urgency: "normal" });
    const section = renderPendingAsksSection(SESS);
    expect(section).toContain("cor_one");
    expect(section).toContain("cor_two");
    // The PENDING_FLOW_ASKS header renders once; each ask gets one
    // tool-list line. We count the per-ask tool-list line (which only
    // appears inside an ask block, not in the header's instructional
    // prose) to confirm a block was emitted per ask.
    expect(section.match(/# PENDING_FLOW_ASKS/g)).toHaveLength(1);
    expect(section.match(/Tools: complete_ask/g)).toHaveLength(2);
  });
});
