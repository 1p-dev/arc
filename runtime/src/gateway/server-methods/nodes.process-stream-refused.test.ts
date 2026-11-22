import { describe, expect, it, vi } from "vitest";
import { SIDEKICK_PROCESS_STREAM_ALL_VERBS } from "../../infra/sidekick-process-stream.js";
import { nodeHandlers } from "./nodes.js";

/**
 * A process stream carries a harness's ACP and its keys, so `node.invoke`
 * (open to every operator client and to an agent's `nodes` tool) refuses all
 * of its verbs before it reaches the node; only the gateway's harness client
 * sends them, in process.
 */
describe("node.invoke and process streams", () => {
  it("refuses every process stream verb, the relay's and any later one included, whoever asks, without reaching the node", async () => {
    // A relay write would put lines into a harness's Arc MCP bridge as if the gateway had answered them.
    const commands = [
      ...SIDEKICK_PROCESS_STREAM_ALL_VERBS,
      "process.stream.relay.write",
      "process.stream.relay.close",
      "process.stream.some-later-verb",
      "Process.Stream.Relay.Write",
    ];
    for (const command of commands) {
      const respond = vi.fn();
      const nodeRegistry = {
        get: vi.fn(() => ({ nodeId: "n1", commands: [...commands], platform: "linux" })),
        invoke: vi.fn(),
      };
      await nodeHandlers["node.invoke"]({
        params: {
          nodeId: "n1",
          command,
          params: { streamId: "a-harness-stream", conn: 1, offset: 0, data: "aW5qZWN0ZWQ=" },
          idempotencyKey: "k1",
        },
        respond: respond as never,
        context: {
          nodeRegistry,
          execApprovalManager: undefined,
          logGateway: { info: vi.fn(), warn: vi.fn() },
        } as never,
        client: null,
        req: { type: "req", id: "r1", method: "node.invoke" },
        isWebchatConnect: () => false,
      });
      const [ok, , error] = respond.mock.calls[0] as [boolean, unknown, { details?: { code?: string } }];
      expect(ok, command).toBe(false);
      expect(error.details?.code, command).toBe("PROCESS_STREAM_INTERNAL");
      expect(nodeRegistry.invoke, command).not.toHaveBeenCalled();
    }
  });
});
