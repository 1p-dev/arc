import * as nodeFs from "node:fs";
import * as nodeOs from "node:os";
import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { createRun, listEvents } from "../../runtime/src/flowdown/store/runs.js";
import { createAsk, getAskByCorrelationId } from "../../runtime/src/flowdown/runtime/pending-asks.js";
import {
  clearFlowRuntimeAskReplyHostForTests,
  registerFlowRuntimeAskReplyHost,
} from "../../runtime/src/flowdown/runtime/ask-reply-host.js";
import { completeAskWithReply } from "../../runtime/src/flowdown/runtime/ask-reply.js";

/**
 * Completing a human ask needs one plugin capability -- turning a prose reply
 * into the ask's schema, which is an LLM hop. It used to arrive as an `api`
 * argument, which is why `completeAskWithReply` took one, why the acceptance
 * smoke path kept a module-level `_gatewayApi` to pass on, and why 3,000 lines
 * of build code could not leave the plugin. It is a registered capability now.
 */

let tmpDir: string;

/** A schema the parser is meant to engage: an enum-constrained field. */
const DECISION_SCHEMA = {
  type: "object",
  properties: { outcome: { enum: ["approved", "rejected"] } },
};

beforeEach(() => {
  tmpDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "ask-reply-host-"));
  setDbPathForTests(nodePath.join(tmpDir, "test.db"));
  clearFlowRuntimeAskReplyHostForTests();
});

afterEach(() => {
  clearFlowRuntimeAskReplyHostForTests();
  closeDb();
  setDbPathForTests(null);
  nodeFs.rmSync(tmpDir, { recursive: true, force: true });
});

function askOnARun(schema: unknown) {
  const run = createRun({
    flowName: "ask-host-test",
    flowPath: "/tmp/ask-host-test/FLOW.md",
    inputs: {},
    triggeredBy: { kind: "manual", ref: "test" },
    agentId: "main",
    sessionId: "sess_ask",
    workspaceId: "ws_ask",
    projectId: "project_ask",
  });
  const ask = createAsk({
    ownerRunId: run.id,
    kind: "human",
    target: { kind: "operator" },
    schema: schema as Record<string, unknown>,
    idleTimeoutMs: 60_000,
    hardTimeoutMs: 600_000,
  });
  return { run, ask };
}

describe("completing an ask with a registered host", () => {
  it("merges the parsed fields into the reply and keeps the raw text", async () => {
    const { run, ask } = askOnARun(DECISION_SCHEMA);
    const seen: Array<Record<string, unknown>> = [];
    registerFlowRuntimeAskReplyHost({
      parseReplyAgainstSchema: async (params) => {
        seen.push(params as never);
        return { outcome: "approved" };
      },
      info: () => {},
      warn: () => {},
    });

    await completeAskWithReply(ask as never, "yes, go ahead");

    expect(seen).toHaveLength(1);
    expect(seen[0]!.ownerRunId).toBe(run.id);
    const completed = getAskByCorrelationId(ask.correlationId);
    expect(completed?.resultPayload).toMatchObject({
      text: "yes, go ahead",
      outcome: "approved",
      parsed: { outcome: "approved" },
    });
  });

  /** A parse that throws falls back to raw text, as it always has. */
  it("keeps the raw text when the parse throws", async () => {
    const { ask } = askOnARun(DECISION_SCHEMA);
    const warnings: string[] = [];
    registerFlowRuntimeAskReplyHost({
      parseReplyAgainstSchema: async () => {
        throw new Error("model unavailable");
      },
      info: () => {},
      warn: (m) => warnings.push(m),
    });

    await completeAskWithReply(ask as never, "yes");

    expect(getAskByCorrelationId(ask.correlationId)?.resultPayload).toMatchObject({ text: "yes" });
    expect(warnings.join(" ")).toMatch(/schema-parse failed/u);
  });

  /** A free-text ask wants no parse, so the host is never asked. */
  it("does not call the host for a schema that wants no structured parse", async () => {
    const { ask } = askOnARun({ type: "object", properties: { note: { type: "string" } } });
    let called = false;
    registerFlowRuntimeAskReplyHost({
      parseReplyAgainstSchema: async () => {
        called = true;
        return null;
      },
      info: () => {},
      warn: () => {},
    });

    await completeAskWithReply(ask as never, "some prose");

    expect(called).toBe(false);
  });
});

describe("completing an ask with no host registered", () => {
  /**
   * The refusal must not look like a no-op. Keeping the raw text is the right
   * fallback, but a reply landing as raw text reads exactly like a schema that
   * never wanted parsing -- so the run's trail says which happened. The
   * `healing_unavailable` precedent.
   */
  it("records ask_reply_parse_unavailable and keeps the raw text", async () => {
    const { run, ask } = askOnARun(DECISION_SCHEMA);

    await completeAskWithReply(ask as never, "yes, go ahead");

    const kinds = listEvents({ runId: run.id }).map((e) => e.kind);
    expect(kinds).toContain("ask_reply_parse_unavailable");
    const event = listEvents({ runId: run.id }).find(
      (e) => e.kind === "ask_reply_parse_unavailable",
    );
    expect(String((event?.payload as Record<string, unknown>).message)).toMatch(
      /no flow runtime ask-reply host is registered/u,
    );
    expect(getAskByCorrelationId(ask.correlationId)?.resultPayload).toMatchObject({ text: "yes, go ahead" });
  });

  /** The control: a free-text ask records nothing, because nothing was missed. */
  it("records nothing when the schema wanted no parse anyway", async () => {
    const { run, ask } = askOnARun({ type: "object", properties: { note: { type: "string" } } });

    await completeAskWithReply(ask as never, "some prose");

    expect(listEvents({ runId: run.id }).map((e) => e.kind)).not.toContain(
      "ask_reply_parse_unavailable",
    );
  });
});
