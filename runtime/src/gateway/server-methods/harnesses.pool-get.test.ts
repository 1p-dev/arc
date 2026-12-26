/**
 * harnesses.pool.get's paging of older sessions: the page's three params reach the view as given, a call with none
 * asks for no page, a malformed param is refused before anything is read, and a cursor the view did not issue is the
 * caller's mistake, not the gateway's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InvalidCursorError } from "../../backup/paging.js";
import { ErrorCodes } from "../protocol/index.js";
import type { GatewayClient } from "./types.js";

const view = vi.hoisted(() => ({
  read: vi.fn(
    async (_harness: string, _deps: unknown, _request?: unknown): Promise<unknown> => ({ harness: "claude" }),
  ),
}));

vi.mock("../harness-pool/view.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harness-pool/view.js")>()),
  readHarnessPoolView: view.read,
}));
vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));

const { harnessesHandlers } = await import("./harnesses.js");

const OPERATOR_CLIENT = {
  connect: { client: { id: "player-one-control-ui", version: "1", platform: "web", mode: "ui" } },
} as unknown as GatewayClient;

async function call(params: Record<string, unknown>, client: GatewayClient | null = OPERATOR_CLIENT) {
  const respond = vi.fn();
  await harnessesHandlers["harnesses.pool.get"]({
    params,
    respond,
    client,
    context: undefined,
  } as unknown as Parameters<(typeof harnessesHandlers)["harnesses.pool.get"]>[0]);
  return respond.mock.calls[0] as [boolean, unknown, { code?: string; message?: string } | undefined];
}

beforeEach(() => {
  view.read.mockClear();
});

describe("harnesses.pool.get pages older sessions", () => {
  it("asks for no page when the call names none", async () => {
    const [ok] = await call({ harness: "claude" });
    expect(ok).toBe(true);
    expect(view.read).toHaveBeenCalledWith("claude", expect.anything(), {});
  });

  it("passes older, cursor and limit to the view as given", async () => {
    await call({ harness: "claude", older: true, limit: 20 });
    expect(view.read).toHaveBeenLastCalledWith("claude", expect.anything(), { older: true, limit: 20 });
    await call({ harness: "claude", cursor: "abc" });
    expect(view.read).toHaveBeenLastCalledWith("claude", expect.anything(), { cursor: "abc" });
  });

  it.each([{ older: "yes" }, { cursor: "" }, { cursor: 7 }, { limit: 0 }, { limit: 2.5 }, { limit: "10" }])(
    "refuses %j before reading anything",
    async (bad) => {
      const [ok, , error] = await call({ harness: "claude", ...bad });
      expect(ok).toBe(false);
      expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(view.read).not.toHaveBeenCalled();
    },
  );

  it("answers a cursor the view did not issue as the caller's mistake", async () => {
    view.read.mockRejectedValueOnce(new InvalidCursorError());
    const [ok, , error] = await call({ harness: "claude", cursor: "forged" });
    expect(ok).toBe(false);
    expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
    expect(error?.message).toContain("nextCursor");
  });

  it("refuses non-operator app and software callers", async () => {
    const nonOwnerApp = {
      connect: { client: { id: "player-one-control-ui" } },
      internal: { app: { source: "workspace", name: "other-app", mintedByOwner: false } },
    } as unknown as GatewayClient;
    const softwareClient = {
      connect: { client: { id: "player-one-control-ui" } },
      internal: { platformCaller: { actor: "svc" } },
    } as unknown as GatewayClient;
    for (const caller of [null, nonOwnerApp, softwareClient]) {
      const [ok] = await call({ harness: "claude" }, caller);
      expect(ok).toBe(false);
    }
    expect(view.read).not.toHaveBeenCalled();
  });
});
