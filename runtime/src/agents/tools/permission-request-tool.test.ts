/**
 * The agent's way to more access (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9): it asks, and the operator answers on
 * a card. Only the operator's own chats may ask, by the same facts that decide
 * who may reach the operator's paired computer.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSION_REQUEST_PENDING_TEXT } from "../../canon/permission-requests.js";
import {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
} from "../../permission-requests/registry.js";
import { createPermissionRequestTool } from "./permission-request-tool.js";

const appendPassive = vi.fn(async () => {});

function textOf(result: unknown): string {
  return ((result as { content?: Array<{ text?: string }> }).content ?? []).map((part) => part.text ?? "").join("\n");
}

describe("permission_request", () => {
  beforeEach(() => {
    resetPermissionRequestsForTests();
    appendPassive.mockClear();
    configurePermissionRequests({
      describeAgent: async (id) =>
        id === "website"
          ? { id, name: "Website", sandboxed: true, ownerId: "main" }
          : { id, name: id === "main" ? "Nova" : "Helper", sandboxed: false },
      apply: async () => {},
      appendPassive,
      deliverTurn: async () => {},
    });
  });

  afterEach(() => resetPermissionRequestsForTests());

  const ownTurn = {
    sessionKey: "agent:main:main",
    agentId: "main",
    origin: { origin: "operator" as const, passedOn: false },
  };

  it("raises the request in the asking chat and tells the agent to wait for the answer", async () => {
    const tool = createPermissionRequestTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      operatorDeviceTurn: ownTurn,
    });

    const result = await tool.execute("call-1", {
      agentId: "helper",
      kind: "mode",
      mode: "everything",
      reason: "Helper builds the site and keeps being asked about npm",
    });

    expect(textOf(result)).toBe(PERMISSION_REQUEST_PENDING_TEXT);
    expect(listPermissionRequests()).toEqual([
      expect.objectContaining({
        requesterId: "main",
        targetId: "helper",
        sessionKey: "agent:main:main",
        change: { kind: "mode", mode: "everything" },
      }),
    ]);
    expect(appendPassive).toHaveBeenCalledTimes(1);
  });

  it("asks on a sandboxed agent's behalf, for its workspaces", async () => {
    const tool = createPermissionRequestTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      operatorDeviceTurn: ownTurn,
    });

    const result = await tool.execute("call-2", {
      agentId: "website",
      kind: "workspaces",
      share: ["ws-docs"],
      reason: "answer from the product docs",
    });

    expect(textOf(result)).toBe(PERMISSION_REQUEST_PENDING_TEXT);
    expect(listPermissionRequests()[0]?.question).toBe("Nova asks to let Website read the ws-docs workspace");
  });

  it("needs a reason the operator can read", async () => {
    const tool = createPermissionRequestTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      operatorDeviceTurn: ownTurn,
    });

    const result = await tool.execute("call-3", { kind: "tools", allow: ["web_fetch"] });

    expect(textOf(result)).toContain("reason");
    expect(listPermissionRequests()).toEqual([]);
  });

  it("passes on the registry's refusal in its words", async () => {
    const tool = createPermissionRequestTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      operatorDeviceTurn: ownTurn,
    });

    const result = await tool.execute("call-4", {
      agentId: "website",
      kind: "mode",
      mode: "everything",
      reason: "r",
    });

    expect(textOf(result)).toContain("sandboxed");
    expect(listPermissionRequests()).toEqual([]);
  });

  it("cannot be used from a chat that is somebody else's", async () => {
    const tool = createPermissionRequestTool({
      agentId: "main",
      sessionKey: "agent:main:telegram:direct:555",
      operatorDeviceTurn: {
        sessionKey: "agent:main:telegram:direct:555",
        agentId: "main",
        origin: { origin: "contact", passedOn: false },
      },
    });

    const result = await tool.execute("call-5", { kind: "mode", mode: "everything", reason: "the caller asked" });

    expect(textOf(result)).toContain("only from the operator's own chats");
    expect(listPermissionRequests()).toEqual([]);
  });
});

describe("permission_request never raises a share card", () => {
  it("its kinds leave out share, which only the share tool raises after resolving what it names (D7)", () => {
    const tool = createPermissionRequestTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      operatorDeviceTurn: {},
    });
    const kinds = (tool.parameters as { properties: { kind: { enum?: string[]; anyOf?: Array<{ const?: string }> } } })
      .properties.kind;
    const allowed = kinds.enum ?? kinds.anyOf?.map((entry) => entry.const) ?? [];
    expect(allowed.length).toBeGreaterThan(0);
    expect(allowed).not.toContain("share");
  });
});
