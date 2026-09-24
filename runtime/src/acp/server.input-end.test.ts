/**
 * The ACP bridge exits when its client goes away because the SDK's connection
 * resolves `closed` once the input stream ends (`server.ts`, #785). This pins
 * that library behaviour with the real SDK over a real ndjson stream, so a
 * version that stops resolving it fails here rather than leaving bridges
 * running after their clients died.
 */
import { AgentSideConnection, ndJsonStream, type Agent } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";

describe("the ACP SDK connection", () => {
  it("resolves closed when its input stream ends", async () => {
    const written: Uint8Array[] = [];
    const output = new WritableStream<Uint8Array>({
      write(chunk) {
        written.push(chunk);
      },
    });
    let endInput!: () => void;
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        endInput = () => controller.close();
      },
    });
    const connection = new AgentSideConnection(() => ({}) as unknown as Agent, ndJsonStream(output, input));

    expect(connection.signal.aborted).toBe(false);
    endInput();
    const outcome = await Promise.race([
      connection.closed.then(() => "closed"),
      new Promise((resolve) => setTimeout(() => resolve("still open"), 1000)),
    ]);

    expect(outcome).toBe("closed");
    expect(connection.signal.aborted).toBe(true);
  });
});
