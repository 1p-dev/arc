import { describe, expect, it } from "vitest";
import { flowWebhookPrincipalId, parseFlowWebhookPrincipalId } from "./flow-webhook-principal.js";

/**
 * One webhook, one spelling. A flow name is free text and a trigger name is
 * whatever its declaration says, so either can hold a colon; the principal must
 * still name exactly one webhook, or a grant to one is a grant to another.
 */

const ws = "8f0c2d4e-1111-4a2b-9c3d-000000000001";

describe("flow webhook principal", () => {
  it("keeps the spelling of a name with no colon or percent, so a grant made for it still matches", () => {
    expect(flowWebhookPrincipalId({ workspaceId: ws, flowName: "gh pr events", trigger: "github-pr" })).toBe(
      `flow-webhook:${ws}:gh pr events:github-pr`,
    );
  });

  it("does not let flow a with trigger b:c and flow a:b with trigger c share a principal", () => {
    const first = flowWebhookPrincipalId({ workspaceId: ws, flowName: "a", trigger: "b:c" });
    const second = flowWebhookPrincipalId({ workspaceId: ws, flowName: "a:b", trigger: "c" });
    expect(first).not.toBe(second);
    expect(parseFlowWebhookPrincipalId(first ?? undefined)).toEqual({ workspaceId: ws, flowName: "a", trigger: "b:c" });
    expect(parseFlowWebhookPrincipalId(second ?? undefined)).toEqual({
      workspaceId: ws,
      flowName: "a:b",
      trigger: "c",
    });
    // The old unescaped spelling of both is no longer a principal at all.
    expect(parseFlowWebhookPrincipalId(`flow-webhook:${ws}:a:b:c`)).toBeNull();
  });

  it("round-trips a colon and a percent sign, including one that looks like an escape", () => {
    for (const trigger of [":", "b:c", "50%off", "%3A", "%25", "a%3Ab"]) {
      const id = flowWebhookPrincipalId({ workspaceId: ws, flowName: "f", trigger });
      expect(parseFlowWebhookPrincipalId(id ?? undefined)).toEqual({ workspaceId: ws, flowName: "f", trigger });
    }
    expect(flowWebhookPrincipalId({ workspaceId: ws, flowName: "f", trigger: "%3A" })).not.toBe(
      flowWebhookPrincipalId({ workspaceId: ws, flowName: "f", trigger: ":" }),
    );
  });

  it("accepts only the exact spelling it writes", () => {
    for (const value of [
      `flow-webhook:${ws}:a%3ab:c`, // lower-case escape
      `flow-webhook:${ws}:50%off:c`, // a bare percent
      `flow-webhook:${ws}:a%2Fb:c`, // an escape it never writes
      `flow-webhook:${ws}:a::c`,
      `flow-webhook:${ws}: a:c`,
      `flow-webhook:${ws}:a`,
      `flow-webhook::a:c`,
      `channel:slack`,
      undefined,
    ]) {
      expect(parseFlowWebhookPrincipalId(value)).toBeNull();
    }
  });

  it("gives a trigger with no usable name no principal", () => {
    for (const trigger of [null, undefined, "", " padded "]) {
      expect(flowWebhookPrincipalId({ workspaceId: ws, flowName: "f", trigger })).toBeNull();
    }
  });
});
