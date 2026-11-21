import { afterEach, describe, expect, it } from "vitest";
import type { CliDeps } from "../cli/deps.js";
import type { HealthSummary } from "../commands/health.js";
import { registerNodeProcessStream, resetNodeProcessStreamsForTests } from "../infra/node-process-streams.js";
import {
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
  SIDEKICK_STREAM_UNKNOWN,
} from "../infra/sidekick-process-stream.js";
import type { NodeEventContext } from "./server-node-events-types.js";
import { handleNodeEvent } from "./server-node-events.js";

/**
 * The gateway's half of a process stream's events: output for a stream a
 * transport registered reaches it, and anything else is answered with the
 * contract's code, which is what ends an orphaned stream on the computer.
 */

function buildCtx(): NodeEventContext {
  return {
    deps: {} as CliDeps,
    broadcast: () => {},
    nodeSendToSession: () => {},
    nodeSubscribe: () => {},
    nodeUnsubscribe: () => {},
    broadcastVoiceWakeChanged: () => {},
    addChatRun: () => {},
    removeChatRun: () => undefined,
    chatAbortControllers: new Map(),
    chatAbortedRuns: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    dedupe: new Map(),
    agentRunSeq: new Map(),
    getHealthCache: () => null,
    refreshHealthSnapshot: async () => ({}) as HealthSummary,
    loadGatewayModelCatalog: async () => [],
    logGateway: { warn: () => {} },
  };
}

const output = (streamId: string, seq: number, text: string) => ({
  event: SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
  payloadJSON: JSON.stringify({ streamId, seq, stream: "stdout", data: Buffer.from(text).toString("base64") }),
});

afterEach(() => {
  resetNodeProcessStreamsForTests();
});

describe("process stream node events", () => {
  it("hands a registered stream its output and its exit", async () => {
    const got: string[] = [];
    registerNodeProcessStream("s1", {
      nodeId: "node-1",
      onOutput: (_stream, data) => {
        got.push(Buffer.from(data).toString());
      },
      onExit: (exit) => got.push(`exit:${exit.exitCode}`),
      onBroken: () => got.push("broken"),
    });
    expect(await handleNodeEvent(buildCtx(), "node-1", output("s1", 1, "hi"))).toBeUndefined();
    const exit = {
      event: SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
      payloadJSON: JSON.stringify({ streamId: "s1", seq: 2, exitCode: 0, reason: "exited" }),
    };
    expect(await handleNodeEvent(buildCtx(), "node-1", exit)).toBeUndefined();
    expect(got).toEqual(["hi", "exit:0"]);
  });

  it("answers an unknown stream, another computer's stream and a malformed event with the contract's code", async () => {
    registerNodeProcessStream("s1", { nodeId: "node-1", onOutput: () => {}, onExit: () => {}, onBroken: () => {} });
    const refused = { refusal: { code: SIDEKICK_STREAM_UNKNOWN, message: expect.any(String) } };
    expect(await handleNodeEvent(buildCtx(), "node-1", output("nobody", 1, "x"))).toEqual(refused);
    expect(await handleNodeEvent(buildCtx(), "node-2", output("s1", 1, "injected"))).toEqual(refused);
    expect(
      await handleNodeEvent(buildCtx(), "node-1", {
        event: SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
        payloadJSON: "not json",
      }),
    ).toEqual(refused);
  });
});
