import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A gateway refusal reaches a CLI caller through `GatewayClient`, and until
 * this was fixed only ONE of the two carriers survived the trip.
 *
 * The dispatcher's own refusals ride the frame's `error` object and came
 * through. A handler that refuses deliberately answers `respond(false, {
 * error: <code>, message: <sentence> })`, which rides the PAYLOAD -- and the
 * client read only the frame object, so `openclaw gateway call` printed
 * "unknown error" for every one of them. The sentence was on the wire and was
 * discarded on arrival.
 *
 * The refusal shapes below are taken from the real handlers rather than
 * transcribed, so this cannot pass against a shape the gateway has stopped
 * sending.
 */

const db = vi.hoisted(() => ({ row: undefined as unknown }));

vi.mock("../easy-db/orchestration-store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getOrchestrationDb: () => ({
    prepare: () => ({ get: () => db.row }),
  }),
}));

class MockWebSocket {
  static readonly OPEN = 1;
  readonly readyState = MockWebSocket.OPEN;
  readonly sent: string[] = [];
  private openHandlers: Array<() => void> = [];
  private messageHandlers: Array<(data: string) => void> = [];

  constructor(_url: string, _options?: unknown) {
    sockets.push(this);
  }

  on(event: string, handler: (...args: never[]) => void): void {
    if (event === "open") this.openHandlers.push(handler as () => void);
    if (event === "message") this.messageHandlers.push(handler as (data: string) => void);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {}
  terminate(): void {}

  emitOpen(): void {
    for (const handler of this.openHandlers) handler();
  }

  emitMessage(data: string): void {
    for (const handler of this.messageHandlers) handler(data);
  }
}

const sockets: MockWebSocket[] = [];
vi.mock("ws", () => ({ WebSocket: MockWebSocket }));

import { clearRuns, CLEAR_RUNS_UNSCOPED_MESSAGE } from "../flowdown/store/runs.js";
import { ErrorCodes, errorShape } from "./protocol/schema/error-codes.js";
import { workspaceMountActionHandlers } from "./server-methods/workspace-mount-actions.js";

// Loaded through the mocked `ws`, so the module must not be pulled in during
// the hoisted import phase -- the mock factory closes over a class this file
// has not declared yet at that point.
type GatewayClientModule = typeof import("./client.js");
let GatewayClient: GatewayClientModule["GatewayClient"];
let resolveGatewayErrorShape: GatewayClientModule["resolveGatewayErrorShape"];

/** What the real `workspace.mount.resync` passes to `respond` for a mount that is not there. */
async function resyncRefusalPayload(): Promise<unknown> {
  let captured: unknown;
  await workspaceMountActionHandlers["workspace.mount.resync"]!({
    params: { workspaceId: "ws-1", mountId: "not-a-mount" },
    respond: (ok: boolean, payload?: unknown) => {
      expect(ok).toBe(false);
      captured = payload;
    },
  } as never);
  return captured;
}

/**
 * What the flow-runtime wrapper sends for a refused `flow.runs.clear`. The
 * sentence is the live one -- `clearRuns` refuses before it opens the database,
 * so the real guard produces it here -- wrapped in the payload shape
 * `plugin/src/flowRuntimeGateway.ts` gives every flow method. A gateway module
 * may not import from the plugin, so the code string is the one transcription.
 */
function flowRunsClearRefusalPayload(): unknown {
  let message = "";
  try {
    clearRuns({});
    throw new Error("clearRuns accepted an unscoped clear");
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  expect(message).toBe(CLEAR_RUNS_UNSCOPED_MESSAGE);
  return { error: "flow_runtime_error", message };
}

beforeEach(async () => {
  db.row = undefined;
  sockets.length = 0;
  vi.resetModules();
  ({ GatewayClient, resolveGatewayErrorShape } = await import("./client.js"));
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("resolveGatewayErrorShape", () => {
  it("surfaces the sentence a deliberate refusal carries in its payload", async () => {
    const resolved = resolveGatewayErrorShape(undefined, await resyncRefusalPayload());

    expect(resolved.message).toBe("Cloud folder not found.");
    expect(resolved.code).toBe("mount_point_not_found");
  });

  it("surfaces the sentence that names what to pass, and that nothing was deleted", () => {
    const resolved = resolveGatewayErrorShape(undefined, flowRunsClearRefusalPayload());

    expect(resolved.message).toBe(CLEAR_RUNS_UNSCOPED_MESSAGE);
    expect(resolved.message).toMatch(/Nothing was deleted\./);
    expect(resolved.code).toBe("flow_runtime_error");
  });

  // The control: this shape always worked, and must keep working. If it ever
  // reads "unknown error" the fix has eaten the carrier it was built to keep.
  it("leaves the dispatcher's own refusal exactly as it was", () => {
    const resolved = resolveGatewayErrorShape(
      errorShape(ErrorCodes.INVALID_REQUEST, "unknown method: no.such.method"),
      undefined,
    );

    expect(resolved.message).toBe("unknown method: no.such.method");
    expect(resolved.code).toBe(ErrorCodes.INVALID_REQUEST);
  });

  it("reads a bare error field as the sentence, and does not invent a code from it", () => {
    // `agent-tags.set` answers `respond(false, { error: "missing agentId" })`:
    // one field, and it holds a sentence rather than a code.
    const resolved = resolveGatewayErrorShape(undefined, { error: "missing agentId" });

    expect(resolved.message).toBe("missing agentId");
    expect(resolved.code).toBeUndefined();
  });

  // Unobservable today: every errorShape site passes `undefined` as the
  // payload, so nothing in the tree sends both. Pinned so the order is a
  // decision rather than an accident, and because the UI reads the other way
  // round (Endpoints.tsx, Webhooks.tsx, Contacts.tsx) against payloads whose
  // shape each page knows.
  it("prefers the frame's object when a refusal carries both", () => {
    const resolved = resolveGatewayErrorShape(
      errorShape(ErrorCodes.UNAVAILABLE, "handler threw"),
      { error: "ask_failed", message: "the payload's account" },
    );

    expect(resolved.message).toBe("handler threw");
    expect(resolved.code).toBe(ErrorCodes.UNAVAILABLE);
  });

  it("keeps unknown error as the last resort, and never throws on an odd payload", () => {
    for (const payload of [undefined, null, "a string", [1, 2], {}, { error: "   " }]) {
      expect(resolveGatewayErrorShape(undefined, payload).message, JSON.stringify(payload)).toBe(
        "unknown error",
      );
    }
  });

  it("hands the structured refusal on as details when the payload carried it", async () => {
    const payload = await resyncRefusalPayload();

    expect(resolveGatewayErrorShape(undefined, payload).details).toBe(payload);
    // A frame that carried its own message keeps its own details, so a caller
    // reading `details` does not start seeing a payload where it saw nothing.
    expect(
      resolveGatewayErrorShape({ code: "X", message: "m", details: { a: 1 } }, payload).details,
    ).toEqual({ a: 1 });
  });
});

describe("a refused request through the client", () => {
  async function rejectionFor(frame: Record<string, unknown>): Promise<Error> {
    const client = new GatewayClient({ url: "ws://127.0.0.1:18789", token: "t" });
    client.start();
    const socket = sockets.at(-1)!;
    socket.emitOpen();

    const pending = client.request("flow.runs.clear", {});
    const sent = socket.sent.map((raw) => JSON.parse(raw) as { id?: string; method?: string });
    const id = sent.find((f) => f.method === "flow.runs.clear")?.id;
    expect(id).toBeTruthy();

    socket.emitMessage(JSON.stringify({ type: "res", id, ok: false, ...frame }));
    return await pending.then(
      () => {
        throw new Error("the request resolved, but the gateway refused it");
      },
      (error: Error) => error,
    );
  }

  // The case that read "unknown error" before the fix, end to end: the frame's
  // error object is absent and the sentence is in the payload, exactly as the
  // flow-runtime wrapper sends it.
  it("reaches the caller as the handler's sentence, not as unknown error", async () => {
    const error = await rejectionFor({ payload: flowRunsClearRefusalPayload() });

    expect(error.message).toBe(CLEAR_RUNS_UNSCOPED_MESSAGE);
    expect(error.message).not.toBe("unknown error");
    expect((error as Error & { gatewayCode?: string }).gatewayCode).toBe("flow_runtime_error");
  });

  it("still reaches the caller as the dispatcher's own message", async () => {
    const error = await rejectionFor({
      error: errorShape(ErrorCodes.INVALID_REQUEST, "unknown method: no.such.method"),
    });

    expect(error.message).toBe("unknown method: no.such.method");
    expect((error as Error & { gatewayCode?: string }).gatewayCode).toBe(
      ErrorCodes.INVALID_REQUEST,
    );
  });
});
