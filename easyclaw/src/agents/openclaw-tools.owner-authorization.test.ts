import { describe, expect, it } from "vitest";
import "./test-helpers/fast-core-tools.js";
import { createOpenClawTools } from "./openclaw-tools.js";

function readToolByName() {
  return new Map(createOpenClawTools().map((tool) => [tool.name, tool]));
}

describe("createOpenClawTools owner authorization", () => {
  it("marks owner-only core tools in raw registration", () => {
    const tools = readToolByName();
    expect(tools.get("oc_cron")?.ownerOnly).toBe(true);
    expect(tools.get("gateway")?.ownerOnly).toBe(true);
    expect(tools.get("oc_nodes")?.ownerOnly).toBe(true);
    expect(tools.get("connections")?.ownerOnly).toBe(true);
    expect(tools.get("channel_pairing")?.ownerOnly).toBe(true);
    expect(tools.get("webhook")?.ownerOnly).toBe(true);
    expect(tools.has("oc_connections")).toBe(false);
  });

  it("registers channel pairing only for the default agent", () => {
    const mainTools = new Map(
      createOpenClawTools({
        agentSessionKey: "agent:main:main",
        config: { agents: { list: [{ id: "main", default: true }] } },
      }).map((tool) => [tool.name, tool]),
    );
    const workerTools = new Map(
      createOpenClawTools({
        agentSessionKey: "agent:worker:main",
        config: {
          agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
        },
      }).map((tool) => [tool.name, tool]),
    );

    expect(mainTools.has("channel_pairing")).toBe(true);
    expect(workerTools.has("channel_pairing")).toBe(false);
  });

  it("honours the trusted requester agent override when gating channel pairing", () => {
    const tools = new Map(
      createOpenClawTools({
        agentSessionKey: "agent:main:main",
        requesterAgentIdOverride: "worker",
        config: {
          agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
        },
      }).map((tool) => [tool.name, tool]),
    );

    expect(tools.has("channel_pairing")).toBe(false);
  });

  it("does not register the removed canvas tool", () => {
    const tools = readToolByName();
    expect(tools.has("canvas")).toBe(false);
    expect(tools.has("oc_canvas")).toBe(false);
  });
});
