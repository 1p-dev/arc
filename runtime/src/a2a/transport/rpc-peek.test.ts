/**
 * The route's reader of a raw JSON-RPC body, against a body the SDK really
 * built.
 *
 * THE CASE THAT BITES is `finds the envelope in a request the SDK's own client
 * produced`: this reader and the SDK both have to agree about where a message's
 * metadata lives, and a hand-written fixture would agree with whichever one
 * wrote it. The request below is serialised through `SendMessageRequest.toJSON`,
 * which is exactly what the client puts on the wire.
 */

import { describe, expect, it } from "vitest";
import {
  A2A_PLAYER_ONE_METADATA_KEY,
  readPlayerOneWireEnvelope,
  writePlayerOneWireEnvelope,
} from "../wire/envelope.js";
import { peekA2aRpcRequest } from "./rpc-peek.js";
import { loadA2aSdk } from "./sdk-load.js";

describe("peeking at a JSON-RPC body", () => {
  it("finds the envelope, the ids and the text size in a body the SDK serialised", async () => {
    const sdk = await loadA2aSdk();
    const message = sdk.Message.fromJSON({
      messageId: "m-1",
      contextId: "ctx-1",
      taskId: "task-1",
      role: "ROLE_USER",
      parts: [{ text: "hello there" }],
      metadata: writePlayerOneWireEnvelope({ author: { kind: "human", displayName: "Ada" } }),
    });
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "SendMessage",
      params: sdk.SendMessageRequest.toJSON(sdk.SendMessageRequest.fromJSON({ message: sdk.Message.toJSON(message) })),
    });
    const peek = peekA2aRpcRequest(body);
    if (!peek.ok) {
      throw new Error("the SDK's own body was unreadable");
    }
    expect(peek.carriesMessage).toBe(true);
    expect(peek.contextId).toBe("ctx-1");
    expect(peek.taskId).toBe("task-1");
    expect(peek.textBytes).toBe(Buffer.byteLength("hello there"));
    expect((peek.metadata as Record<string, unknown>)[A2A_PLAYER_ONE_METADATA_KEY]).toBeTruthy();
    expect(readPlayerOneWireEnvelope(peek.metadata).ok).toBe(true);
  });

  it("reports a method that carries no message as carrying none", () => {
    const peek = peekA2aRpcRequest(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "GetTask", params: { id: "t" } }));
    expect(peek.ok && peek.carriesMessage).toBe(false);
  });

  it("treats a method it has never heard of as carrying no message, so the SDK refuses it", () => {
    const peek = peekA2aRpcRequest(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessageQuietly", params: { message: {} } }),
    );
    expect(peek.ok && peek.carriesMessage).toBe(false);
  });

  it("refuses anything that is not a JSON-RPC object", () => {
    expect(peekA2aRpcRequest("{not json").ok).toBe(false);
    expect(peekA2aRpcRequest("[]").ok).toBe(false);
    expect(peekA2aRpcRequest(JSON.stringify({ jsonrpc: "2.0", id: 1 })).ok).toBe(false);
  });

  it("counts the text of both part spellings, so neither under-counts", () => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "SendMessage",
      params: { message: { parts: [{ text: "ab" }, { content: { $case: "text", value: "cde" } }] } },
    });
    const peek = peekA2aRpcRequest(body);
    expect(peek.ok && peek.textBytes).toBe(5);
  });
});
