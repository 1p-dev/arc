import { describe, expect, it } from "vitest";
import { agentRequestJoinsRunningTurn } from "./agent-joins-running-turn.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

/**
 * Protocol test 4 (mai, 2026-11-16): the operator spoke in a running worker's
 * chat over `agent` and the message waited 86 s for the run to end, while a
 * teammate's message to a running session is steered into its current turn.
 * Only the operator's own words join the running turn; every caller with a
 * dispatch of its own keeps it.
 */
describe("an agent request that joins the session's running turn", () => {
  const sessionKey = "agent:general:subagent:a2a-writer";
  const operator = { connect: { scopes: ["operator.write"] } } as GatewayRequestHandlerOptions["client"];
  const words = { message: "Make Part 2 a numbered list.", agentId: "general", sessionKey, idempotencyKey: "m1" };

  const joins = (
    request: Record<string, unknown>,
    overrides: {
      client?: GatewayRequestHandlerOptions["client"];
      runActive?: boolean;
      agentIsPassthrough?: boolean;
      sessionKey?: string;
      sessionEntry?: { acp?: unknown } | null;
      senderIsOwner?: boolean;
    } = {},
  ) =>
    agentRequestJoinsRunningTurn({
      request,
      client: overrides.client ?? operator,
      sessionKey: overrides.sessionKey ?? sessionKey,
      sessionEntry: overrides.sessionEntry,
      runActive: overrides.runActive ?? true,
      agentIsPassthrough: overrides.agentIsPassthrough ?? false,
      senderIsOwner: overrides.senderIsOwner ?? true,
    });

  it("takes the operator's words to a running session", () => {
    expect(joins(words)).toBe(true);
    expect(joins({ ...words, deliver: false, label: undefined })).toBe(true);
  });

  it("takes the jobs page's prompt to a running coordinator, as the job's own task events reach it", () => {
    const coordinator = "agent:coordinator:subagent:job-j1-r1";
    expect(joins({ ...words, agentId: "coordinator", sessionKey: coordinator }, { sessionKey: coordinator })).toBe(
      true,
    );
  });

  // T-9d2b4e6a1f37: every send from the chat page carries the page's context, so without this no message typed there
  // joined a turn the page had not started (a scheduled task's run on mai, 26 Nov 2026 23:32:41).
  it("takes the operator's words with the page's own context for them", () => {
    expect(joins({ ...words, extraSystemPrompt: "Panels note." })).toBe(true);
  });

  it("keeps the dispatch of a sender who is not the owner when it carries that context", () => {
    expect(joins({ ...words, extraSystemPrompt: "Panels note." }, { senderIsOwner: false })).toBe(false);
    // Its plain words still join, as before.
    expect(joins(words, { senderIsOwner: false })).toBe(true);
  });

  it("leaves a session with no run going to start its own turn", () => {
    expect(joins(words, { runActive: false })).toBe(false);
  });

  it.each([
    ["a lane", { lane: "subagent" }],
    ["a provenance", { inputProvenance: { kind: "inter_session", sourceTool: "teammate" } }],
    ["a system entry", { inputSystemEntry: { type: "timer", text: "wake" } }],
    ["attachments", { attachments: [{ mimeType: "image/png", content: "abcd" }] }],
    ["a model override", { model: "claude-sonnet-5-5" }],
    ["session overrides", { sessionOverrides: { thinkingLevel: "high" } }],
    ["a card press", { uiResponse: { uiId: "u1", values: {} } }],
    ["a delivery", { deliver: true, channel: "telegram", to: "123" }],
    ["a team-chat record", { teamChat: { record: {} } }],
  ])("keeps the caller's own dispatch for a request with %s", (_what, extra) => {
    expect(joins({ ...words, ...extra })).toBe(false);
  });

  it("keeps the runtime's own connections, a coding harness's chat, the passthrough agent and an empty message on their paths", () => {
    expect(joins(words, { client: { ...operator, internal: { allowMessageOrigin: true } } as never })).toBe(false);
    expect(joins({ ...words, sessionKey: "agent:codex:acp:1" }, { sessionKey: "agent:codex:acp:1" })).toBe(false);
    expect(joins(words, { sessionEntry: { acp: { agent: "claude" } } })).toBe(false);
    expect(joins({ ...words, message: "  " })).toBe(false);
    expect(joins(words, { agentIsPassthrough: true })).toBe(false);
  });
});
