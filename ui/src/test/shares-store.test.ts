import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadChatShares,
  readChatShares,
  resetSharesStoreForTest,
  SHARES_READ_WINDOW_MS,
  subscribeChatShares,
  watchShares,
} from "@/components/sharing/shares-store";
import { SHARES_CHANGED_EVENT, SHARES_RPC_METHODS } from "@/lib/sharing-vocabulary";
import { fakeGateway, SESSION, shareRow } from "./helpers/sharing-fixtures";

const OTHER = "agent:mai:main:dash-2";

function listGateway(rev = () => 3) {
  return fakeGateway((method, params) =>
    method === SHARES_RPC_METHODS.list ? { ok: true, shares: [shareRow({ sessionKey: params.sessionKey, rev: rev() })] } : { ok: true },
  );
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe("the shares store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetSharesStoreForTest();
  });
  afterEach(() => {
    resetSharesStoreForTest();
    vi.useRealTimers();
  });

  async function drawn(gateway: ReturnType<typeof listGateway>, sessionKey: string) {
    subscribeChatShares(sessionKey, () => undefined);
    watchShares(gateway);
    await loadChatShares(gateway, sessionKey);
    vi.advanceTimersByTime(SHARES_READ_WINDOW_MS);
  }

  it("one shares.changed for a drawn chat reads that chat once", async () => {
    const gateway = listGateway();
    await drawn(gateway, SESSION);
    gateway.request.mockClear();
    gateway.emit(SHARES_CHANGED_EVENT, { sessionKey: SESSION, rev: 4 });
    await settle();
    expect(gateway.calls(SHARES_RPC_METHODS.list)).toEqual([{ sessionKey: SESSION }]);
  });

  it("a burst of fifty events reads at most once per window and once more after it", async () => {
    const gateway = listGateway();
    await drawn(gateway, SESSION);
    gateway.request.mockClear();
    for (let i = 0; i < 50; i += 1) gateway.emit(SHARES_CHANGED_EVENT, { sessionKey: SESSION, rev: 4 + i });
    await settle();
    expect(gateway.calls(SHARES_RPC_METHODS.list)).toHaveLength(1);
    vi.advanceTimersByTime(SHARES_READ_WINDOW_MS);
    await settle();
    expect(gateway.calls(SHARES_RPC_METHODS.list)).toHaveLength(2);
  });

  it("an event for a chat nobody drew reads nothing", async () => {
    const gateway = listGateway();
    await drawn(gateway, SESSION);
    gateway.request.mockClear();
    gateway.emit(SHARES_CHANGED_EVENT, { sessionKey: OTHER, rev: 1 });
    await settle();
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("an event without a session key re-reads every drawn chat", async () => {
    const gateway = listGateway();
    await drawn(gateway, SESSION);
    await drawn(gateway, OTHER);
    gateway.request.mockClear();
    gateway.emit(SHARES_CHANGED_EVENT, { shareId: "x", rev: 9 });
    await settle();
    expect(gateway.calls(SHARES_RPC_METHODS.list).map((p) => p.sessionKey).sort()).toEqual([SESSION, OTHER].sort());
  });

  it("an event with a non-string session key is ignored", async () => {
    const gateway = listGateway();
    await drawn(gateway, SESSION);
    gateway.request.mockClear();
    gateway.emit(SHARES_CHANGED_EVENT, { sessionKey: { evil: true }, rev: { x: 1 } });
    gateway.emit(SHARES_CHANGED_EVENT, { sessionKey: 42 });
    await settle();
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("a reconnect re-reads everything drawn", async () => {
    const gateway = listGateway();
    await drawn(gateway, SESSION);
    gateway.request.mockClear();
    gateway.setStatus("reconnecting");
    gateway.setStatus("connected");
    await settle();
    expect(gateway.calls(SHARES_RPC_METHODS.list)).toEqual([{ sessionKey: SESSION }]);
  });

  it("an answer older than the held rev on every share it names is dropped", async () => {
    let rev = 5;
    const gateway = listGateway(() => rev);
    await drawn(gateway, SESSION);
    expect(readChatShares(SESSION).shares[0].rev).toBe(5);
    rev = 4;
    await loadChatShares(gateway, SESSION);
    expect(readChatShares(SESSION).shares[0].rev).toBe(5);
    rev = 6;
    await loadChatShares(gateway, SESSION);
    expect(readChatShares(SESSION).shares[0].rev).toBe(6);
  });

  it("nothing is read while the gateway is not connected", async () => {
    const gateway = listGateway();
    gateway.status = "reconnecting";
    subscribeChatShares(SESSION, () => undefined);
    await loadChatShares(gateway, SESSION);
    expect(gateway.request).not.toHaveBeenCalled();
  });

  it("a gateway with no on still serves the first read", async () => {
    const full = listGateway();
    const gateway = { request: full.request };
    subscribeChatShares(SESSION, () => undefined);
    watchShares(gateway);
    await loadChatShares(gateway, SESSION);
    expect(readChatShares(SESSION).loaded).toBe(true);
    expect(readChatShares(SESSION).shares).toHaveLength(1);
  });

  it("a failed read keeps the copy already held", async () => {
    const gateway = listGateway();
    await drawn(gateway, SESSION);
    gateway.request.mockRejectedValueOnce(new Error("socket gone"));
    await loadChatShares(gateway, SESSION);
    expect(readChatShares(SESSION).shares).toHaveLength(1);
  });
});
