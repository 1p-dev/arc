import { describe, expect, it, vi } from "vitest";
import { connectApp, judgeReady } from "./app-bridge-handshake";
import { APP_CONNECTED, APP_READY } from "./app-frame-protocol";

const FRAME = { name: "the app's window" };
const ID = "a".repeat(32);
const ready = (over: Record<string, unknown> = {}) => ({ type: APP_READY, instanceId: ID, ...over });
const judge = (over: { source?: unknown; origin?: string; data?: unknown; accepted?: boolean; frame?: unknown } = {}) =>
  judgeReady({
    event: {
      source: "source" in over ? over.source : FRAME,
      origin: over.origin ?? "null",
      data: "data" in over ? over.data : ready(),
    },
    frameWindow: "frame" in over ? over.frame : FRAME,
    instanceId: ID,
    accepted: over.accepted ?? false,
  });

describe("the handshake that hands an app's frame its port", () => {
  it("accepts the frame's own first ready from an opaque origin, naming its instance (control)", () => {
    expect(judge()).toEqual({ kind: "accept" });
  });

  it("ignores a ready from any other window, or when the frame has no window", () => {
    expect(judge({ source: { name: "another frame" } })).toEqual({ kind: "ignore" });
    expect(judge({ source: null })).toEqual({ kind: "ignore" });
    expect(judge({ frame: null })).toEqual({ kind: "ignore" });
  });

  it("refuses a frame that is not opaque: it lost its sandbox, so it is closed and never answered", () => {
    for (const origin of ["https://arc.example.com", "https://content.example.com", "", "http://localhost:5173"]) {
      expect(judge({ origin }), origin).toEqual({ kind: "refuse", reason: "lost-sandbox" });
    }
  });

  it("ignores a ready for another instance, or naming none", () => {
    expect(judge({ data: ready({ instanceId: "b".repeat(32) }) })).toEqual({ kind: "ignore" });
    expect(judge({ data: ready({ instanceId: undefined }) })).toEqual({ kind: "ignore" });
    expect(judge({ data: ready({ instanceId: ID.toUpperCase() }) })).toEqual({ kind: "ignore" });
  });

  it("an instance id the page has not got yet matches nothing, an empty ready included", () => {
    const verdict = judgeReady({ event: { source: FRAME, origin: "null", data: ready({ instanceId: "" }) }, frameWindow: FRAME, instanceId: "", accepted: false });
    expect(verdict).toEqual({ kind: "ignore" });
  });

  it("ignores every shape that is not a ready, whatever the origin", () => {
    for (const data of [null, undefined, "ready", 4, [], {}, { type: APP_CONNECTED, instanceId: ID }, { type: "player-one:hosted-page-location" }]) {
      expect(judge({ data, origin: "https://arc.example.com" }), JSON.stringify(data)).toEqual({ kind: "ignore" });
    }
  });

  it("refuses a second ready for the same load: the frame already holds its port", () => {
    expect(judge({ accepted: true })).toEqual({ kind: "refuse", reason: "second-ready" });
  });

  it("answers with connected, its instance id and one transferred port, to any origin an opaque frame can have", () => {
    const postMessage = vi.fn();
    const port = connectApp({ postMessage } as unknown as Window, ID);
    expect(postMessage).toHaveBeenCalledTimes(1);
    const [message, targetOrigin, transfer] = postMessage.mock.calls[0];
    expect(message).toEqual({ type: APP_CONNECTED, instanceId: ID });
    expect(targetOrigin).toBe("*");
    expect(transfer).toHaveLength(1);
    expect(transfer[0]).not.toBe(port);
    port.close();
    (transfer[0] as MessagePort).close();
  });
});
