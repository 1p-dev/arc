import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import { annotateIncomingTeamChatMessagesForModel } from "../../agents/pi-embedded-runner/team-chat-model-context.js";
import { formatMidTurnSteerText } from "../../agents/steering.js";
import { historyMessageLabel, isChatHistoryMessage } from "../../agents/tools/sessions-history-format.js";
import type { PlayerOnePluginApi } from "../../plugins/types.js";
import { normalizeInputProvenance, readFlowInputSource } from "../../sessions/input-provenance.js";
import { validateAgentParams } from "../protocol/index.js";

vi.mock("../../flowdown/store/runs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../flowdown/store/runs.js")>()),
  appendRuntimeEvent: vi.fn(),
}));

const { injectMessageIntoSession } = await import("./flowRuntimeGateway.js");

/**
 * #770: a message a flow puts into a chat is the flow's, never the operator's.
 *
 * `injectMessageIntoSession` is the one seam both flow callers use (the
 * `flow.runtime.injectIntoSession` verb and an `ask_human` step delivered into
 * a driver's session). Until this it delivered the text with no provenance,
 * and the `agent` method then classified the row as the operator typing in the
 * chat, so the model and the chat both read the flow's words as the operator's.
 */

const FLOW_PROVENANCE = {
  kind: "internal_system",
  sourceChannel: "flow",
  flow: { name: "Daily digest", runId: "run-7" },
} as const;

describe("a flow's message into a chat (#770)", () => {
  it("is delivered with the flow as its provenance", async () => {
    const deliver = vi.fn(async () => ({ deliveryId: "delivery-1", status: "queued" as const }));
    const api = { runtime: { sessionInput: { deliver } } } as unknown as PlayerOnePluginApi;

    await injectMessageIntoSession(api, {
      runId: "run-7",
      flowName: "Daily digest",
      sessionKey: "agent:main:main",
      message: "Summarise the inbox for the operator.",
      idempotencyKey: "inject_run-7_1",
    });

    expect(deliver).toHaveBeenCalledWith({
      sessionKey: "agent:main:main",
      idempotencyKey: "inject_run-7_1",
      input: { kind: "user", text: "Summarise the inbox for the operator.", inputProvenance: FLOW_PROVENANCE },
    });
  });

  it("passes the wire schema the durable queue's dispatch is validated against", () => {
    const valid = validateAgentParams({
      message: "Summarise the inbox for the operator.",
      sessionKey: "agent:main:main",
      idempotencyKey: "run-dispatch-1",
      inputProvenance: FLOW_PROVENANCE,
    });
    expect(valid, JSON.stringify(validateAgentParams.errors)).toBe(true);
    // And the block is refused anything it does not name.
    expect(
      validateAgentParams({
        message: "x",
        sessionKey: "agent:main:main",
        idempotencyKey: "run-dispatch-2",
        inputProvenance: { ...FLOW_PROVENANCE, flow: { ...FLOW_PROVENANCE.flow, owner: true } },
      }),
    ).toBe(false);
  });

  it("names the flow only on the platform's kind from the flow channel", () => {
    expect(readFlowInputSource(FLOW_PROVENANCE)).toEqual({ name: "Daily digest", runId: "run-7" });
    // The block on any other kind is dropped, as a remote author on a local kind is.
    expect(normalizeInputProvenance({ ...FLOW_PROVENANCE, kind: "external_user" })?.flow).toBeUndefined();
    expect(readFlowInputSource({ ...FLOW_PROVENANCE, sourceChannel: "webchat" })).toBeUndefined();
  });

  it("reaches the model under the flow's tag, idle and mid-turn", () => {
    const row = {
      role: "user",
      content: [{ type: "text", text: "Summarise the inbox for the operator." }],
      provenance: FLOW_PROVENANCE,
    } as unknown as AgentMessage;
    const [annotated] = annotateIncomingTeamChatMessagesForModel([row]);
    const text = (annotated as unknown as { content: Array<{ text: string }> }).content[0]?.text;
    expect(text).toBe('[flow "Daily digest", not the operator]\n\nSummarise the inbox for the operator.');
    // Never twice: the provider copy is rebuilt on every request.
    expect(annotateIncomingTeamChatMessagesForModel([annotated])[0]).toBe(annotated);

    const steered = formatMidTurnSteerText(
      "Summarise the inbox for the operator.",
      "user",
      undefined,
      undefined,
      false,
      undefined,
      readFlowInputSource(FLOW_PROVENANCE),
    );
    expect(steered).toContain('[flow "Daily digest", not the operator]');
    expect(steered).not.toContain("the user sent this");
  });

  it("reads in a chat's history as the flow's, and as conversation rather than a system row", () => {
    const row = { role: "user", content: "Summarise the inbox for the operator.", provenance: FLOW_PROVENANCE };
    expect(historyMessageLabel(row)).toBe('flow "Daily digest", not the operator');
    expect(isChatHistoryMessage(row, { includeSystem: false, includeTools: false })).toBe(true);
  });
});
