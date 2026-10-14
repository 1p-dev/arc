import { describe, expect, it } from "vitest";
import "./test-helpers/fast-core-tools.js";
import { createPlayerOneTools } from "./player-one-tools.js";

function readToolByName() {
  return new Map(createPlayerOneTools().map((tool) => [tool.name, tool]));
}

describe("createPlayerOneTools owner authorization", () => {
  it("marks owner-only core tools in raw registration", () => {
    const tools = readToolByName();
    expect(tools.get("oc_cron")?.ownerOnly).toBe(true);
    expect(tools.get("gateway")?.ownerOnly).toBe(true);
    expect(tools.get("oc_nodes")?.ownerOnly).toBe(true);
    expect(tools.get("connections")?.ownerOnly).toBe(true);
    expect(tools.get("channel_pairing")?.ownerOnly).toBe(true);
    expect(tools.get("channel_inbound")?.ownerOnly).toBe(true);
    expect(tools.get("webhook")?.ownerOnly).toBe(true);
    expect(tools.has("oc_connections")).toBe(false);
  });

  it("registers channel pairing only for the default agent", () => {
    const mainTools = new Map(
      createPlayerOneTools({
        agentSessionKey: "agent:main:main",
        config: { agents: { list: [{ id: "main", default: true }] } },
      }).map((tool) => [tool.name, tool]),
    );
    const workerTools = new Map(
      createPlayerOneTools({
        agentSessionKey: "agent:worker:main",
        config: {
          agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
        },
      }).map((tool) => [tool.name, tool]),
    );

    expect(mainTools.has("channel_pairing")).toBe(true);
    expect(workerTools.has("channel_pairing")).toBe(false);
  });

  /**
   * A tool is reachable only when every one of four places knows its name, and
   * a live probe on mai found this one built but absent from the catalogue, so
   * the gateway classified the allowlist entry as an unknown tool and the
   * operator surface was silently missing. Constructed-for-main is what the
   * agent actually gets; catalogued is what stops the name reading as dead.
   */
  it("builds channel_inbound for the default agent and not for a worker", () => {
    const mainTools = new Map(
      createPlayerOneTools({
        agentSessionKey: "agent:main:main",
        config: { agents: { list: [{ id: "main", default: true }] } },
      }).map((tool) => [tool.name, tool]),
    );
    const workerTools = new Map(
      createPlayerOneTools({
        agentSessionKey: "agent:worker:main",
        config: {
          agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
        },
      }).map((tool) => [tool.name, tool]),
    );

    expect(mainTools.has("channel_inbound")).toBe(true);
    expect(workerTools.has("channel_inbound")).toBe(false);
  });

  it("honours the trusted requester agent override when gating channel pairing", () => {
    const tools = new Map(
      createPlayerOneTools({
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
