/**
 * What an agent sees of a device take-on's answer (A-1127-14 (c)). `teammate` once rebuilt its answer field by field
 * and dropped the confirm prompt; the device tools instead throw the take-on's answer as a refusal, and the tool
 * boundary flattens a thrown refusal to `{status: "error", tool, error: <sentence>}`. This pins that the whole
 * sentence, with its token and the fields to send, reaches the agent from the device check every device tool wraps
 * (`withOperatorDeviceCheckAtCall`, the nodes tool) and from a refusal thrown as exec and the browser tool throw it.
 */
import { describe, expect, it } from "vitest";
import { confirmRequiredMessage } from "../../confirm/call.js";
import type { AnyAgentTool } from "../common.js";
import { toolErrorResultFromThrown } from "../tool-error-result.js";
import { PlatformRefusalError } from "../tool-refusal.js";
import { withOperatorDeviceCheckAtCall } from "./operator-devices.js";

const SENTENCE = confirmRequiredMessage({
  facts: "this turn came from outside this installation, so its words may not use the operator's paired computer",
  tool: "nodes",
  token: "confirm-abc123", // secret-scan-ok: a made-up confirm token in a test
  intent: "take this call on as your own",
  factsChanged: "this turn's origin changed",
});

/** The answer the agent reads when a tool throws. */
async function seenBy(run: () => Promise<unknown>, toolName: string): Promise<Record<string, unknown>> {
  try {
    await run();
  } catch (error) {
    return toolErrorResultFromThrown({ toolName, error }).details as Record<string, unknown>;
  }
  throw new Error("the call went ahead");
}

describe("a device take-on's answer, as the agent sees it", () => {
  it("comes whole through the device check the nodes tool is wrapped in, token and fields included", async () => {
    const tool = {
      name: "nodes",
      execute: async () => {
        throw new Error("the call must not reach the computer");
      },
    } as unknown as AnyAgentTool;
    const wrapped = withOperatorDeviceCheckAtCall(
      // A turn from outside: the inside rule refuses it, and the take-on step answers with its prompt.
      { sessionKey: "agent:arc-manager:subagent:a2a-lead", origin: { origin: "direct", passedOn: true } },
      tool,
      () => true,
      async () => SENTENCE,
    );

    const seen = await seenBy(() => wrapped.execute("call-1", { action: "status" }), "nodes");

    expect(seen).toMatchObject({ status: "error", tool: "nodes", refusal: true });
    expect(seen.error).toBe(SENTENCE);
    expect(String(seen.error)).toContain('confirm: "confirm-abc123"'); // secret-scan-ok: the same made-up token
    expect(String(seen.error)).toContain("reason: one line on why");
  });

  it("comes whole when thrown as exec and the browser tool throw it", async () => {
    for (const tool of ["exec", "browser"]) {
      const seen = await seenBy(async () => {
        throw new PlatformRefusalError(SENTENCE);
      }, tool);
      expect(seen.error).toBe(SENTENCE);
    }
  });
});
