// `agents.delete` refuses the system agents, in the code every delete path uses.
//
// The passthrough agent, the coordinator, the Flowdown compiler and Engram are
// built in and the platform relies on them (operator, 2026-11-12). The refusal
// comes before the config is read, so nothing here needs a gateway: a handler
// that reached the config would answer "not found" or delete, and fail these.
// The control, an ordinary agent that is deleted, is
// `agents.delete-workspace-row.test.ts`, which runs the same handler on a
// booted gateway.
import { describe, expect, it, vi } from "vitest";
import { REQUIRED_SYSTEM_AGENT_IDS } from "../../agents/policy/system-agents.js";
import { ErrorCodes } from "../protocol/schema/error-codes.js";
import { agentsHandlers } from "./agents.js";

async function deleteAgent(agentId: string) {
  const respond = vi.fn();
  const handler = agentsHandlers["agents.delete"];
  if (!handler) {
    throw new Error("agents.delete handler is unavailable");
  }
  await handler({
    req: { type: "req", id: crypto.randomUUID(), method: "agents.delete" },
    params: { agentId },
    client: null,
    isWebchatConnect: () => false,
    respond,
    context: {} as never,
  });
  return respond;
}

describe("agents.delete and the system agents", () => {
  it.each([...REQUIRED_SYSTEM_AGENT_IDS])("refuses %s with protected_system_agent", async (agentId) => {
    const respond = await deleteAgent(agentId);

    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: ErrorCodes.INVALID_REQUEST,
        message: expect.stringContaining(`'${agentId}' is a system agent`),
        details: { code: "protected_system_agent" },
      }),
    );
  });

  it("reads the id the way the handler does, so a differently cased name is refused too", async () => {
    const respond = await deleteAgent("  Coordinator ");

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ details: { code: "protected_system_agent" } }),
    );
  });

  it("still refuses main on its own, older rule", async () => {
    const respond = await deleteAgent("main");

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: '"main" cannot be deleted' }),
    );
  });
});
