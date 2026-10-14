/**
 * The peer's stream frames read into Player One's inbound events.
 *
 * THE CASE THAT BITES is `a payload case this build does not know is a
 * refusal`: put a `default:` in that switch that falls through to the message
 * arm and a peer chooses what reaches the session-input queue. The regression
 * pins around it are the shapes the defect arrives in -- an empty payload, a
 * case name nobody has implemented -- and the ones that must keep working: a
 * terminal status that carries a final message, and an artifact whose bytes
 * must NOT cross.
 *
 * Every frame here is built with the SDK's own `fromJSON`, so what is under
 * test is the reading and not a fixture's idea of the wire.
 */

import type { StreamResponse } from "@a2a-js/sdk";
import { describe, expect, it } from "vitest";
import { a2aInboundFromStreamFrame } from "./client.js";
import { loadA2aSdk } from "./sdk-load.js";

const CONTEXT = "ctx-1";

describe("reading one stream frame", () => {
  it("refuses a payload case this build cannot classify", async () => {
    const sdk = await loadA2aSdk();
    const invented = {
      payload: { $case: "somethingNew", value: { text: "reach the queue" } },
    } as unknown as StreamResponse;
    expect(a2aInboundFromStreamFrame(sdk, invented, CONTEXT)).toBeNull();
    expect(a2aInboundFromStreamFrame(sdk, { payload: undefined }, CONTEXT)).toBeNull();
  });

  it("reads a status update, and delivers a carried final message beside it", async () => {
    const sdk = await loadA2aSdk();
    const frame = sdk.StreamResponse.fromJSON({
      statusUpdate: {
        taskId: "task-1",
        contextId: CONTEXT,
        status: {
          state: "TASK_STATE_COMPLETED",
          message: {
            messageId: "m-9",
            taskId: "task-1",
            contextId: CONTEXT,
            role: "ROLE_AGENT",
            parts: [{ text: "done" }],
          },
        },
      },
    });
    const events = a2aInboundFromStreamFrame(sdk, frame, CONTEXT);
    expect(events).toHaveLength(2);
    expect(events?.[0]).toMatchObject({ kind: "task_status", state: "completed", peerTaskId: "task-1" });
    expect(events?.[1]).toMatchObject({ kind: "message", text: "done", peerMessageId: "m-9" });
  });

  it("records an unclassifiable state as unknown rather than coercing it", async () => {
    const sdk = await loadA2aSdk();
    const frame = sdk.StreamResponse.fromJSON({
      statusUpdate: { taskId: "task-2", contextId: CONTEXT, status: { state: "TASK_STATE_UNSPECIFIED" } },
    });
    expect(a2aInboundFromStreamFrame(sdk, frame, CONTEXT)?.[0]).toMatchObject({ state: "unknown" });
  });

  it("reports an artifact's shape and never its bytes", async () => {
    const sdk = await loadA2aSdk();
    const frame = sdk.StreamResponse.fromJSON({
      artifactUpdate: {
        taskId: "task-3",
        contextId: CONTEXT,
        lastChunk: true,
        artifact: {
          artifactId: "art-1",
          name: "Returned file",
          parts: [
            { raw: Buffer.from("secret bytes").toString("base64"), filename: "notes.txt", mediaType: "text/plain" },
          ],
        },
      },
    });
    const events = a2aInboundFromStreamFrame(sdk, frame, CONTEXT);
    expect(events?.[0]).toMatchObject({
      kind: "task_artifact",
      artifactId: "art-1",
      name: "Returned file",
      mediaType: "text/plain",
    });
    // Section 03 resolves the transfer; the transport never downloads, so the
    // bytes must not be anywhere in the event it emits.
    expect(JSON.stringify(events)).not.toContain("secret bytes");
  });

  it("falls back to the context this instance chose when the peer echoes none", async () => {
    const sdk = await loadA2aSdk();
    const frame = sdk.StreamResponse.fromJSON({
      task: { id: "task-4", status: { state: "TASK_STATE_WORKING" } },
    });
    expect(a2aInboundFromStreamFrame(sdk, frame, CONTEXT)?.[0]).toMatchObject({ peerContextId: CONTEXT });
  });
});
