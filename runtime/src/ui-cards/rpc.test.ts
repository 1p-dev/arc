/**
 * `ui.cards.get` and `ui.cards.list` over the real store, with the rebuild
 * injected: a stale session is rebuilt before it answers, a lost row is
 * rebuilt when the caller names the session, a session whose transcript is
 * gone loses its rows, and both methods are READ scope.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { migrateEasyDb } from "../easy-db/schema.js";
import { READ_SCOPE, resolveRequiredOperatorScopeForMethod } from "../gateway/method-scopes.js";
import { migration } from "../migrations/2026-10-07-ui-instances.js";
import { PENDING_PRESS_TTL_MS } from "./accept.js";
import { createUiCardsHandlers, UI_CARDS_GET_METHOD, UI_CARDS_LIST_METHOD } from "./rpc.js";
import { createUiInstancesStore, type UiInstancesStore } from "./store.js";
import type { CardRecord } from "./types.js";

const SESSION = "agent:main:main";
const UI_ID = "ui_abcdefghijklmnopqrst";

function card(overrides: Partial<CardRecord> = {}): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "easy-chat@1",
    uiId: UI_ID,
    sessionKey: SESSION,
    projectId: null,
    title: "T",
    spec: { components: [] },
    data: {},
    finalActions: ["ok"],
    wait: true,
    round: 1,
    revision: 1,
    state: "open",
    allowedSenders: null,
    chatPending: false,
    ownerAgentId: null,
    notes: null,
    createdAt: "t0",
    updatedAt: "t0",
    answeredEntryId: null,
    ...overrides,
  };
}

let store: UiInstancesStore;
let rebuild: ReturnType<typeof vi.fn<(sessionKey: string) => CardRecord[] | null>>;
let clock: number;

beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  migrateEasyDb(db);
  migration.run({ db, log: { info() {}, warn() {} } });
  clock = 0;
  store = createUiInstancesStore({ db, now: () => clock });
  rebuild = vi.fn(() => [card({ state: "answered", answeredEntryId: "e1" })]);
});

async function call(method: string, params: Record<string, unknown>, installed = true) {
  const handlers = createUiCardsHandlers({ runtime: () => (installed ? { store, rebuild } : null), now: () => clock });
  const respond = vi.fn();
  await handlers[method]({ params, respond: respond as never, req: { type: "req", id: "1", method }, client: null, isWebchatConnect: () => false, context: {} as never });
  return respond.mock.calls[0] as [boolean, unknown, { code?: string; message?: string } | undefined];
}

describe("ui.cards.get", () => {
  it("answers the stored card without rebuilding", async () => {
    store.create(card());
    const [ok, payload] = await call(UI_CARDS_GET_METHOD, { uiId: UI_ID });
    expect(ok).toBe(true);
    expect(payload).toEqual({ card: card() });
    expect(rebuild).not.toHaveBeenCalled();
  });

  it("keeps a pending answer's lock when a stale session is rebuilt before the answer lands", async () => {
    // The press took the lock at the door; a transcript rewrite marked the
    // session stale; the rebuild reads a transcript the press has not reached.
    store.create(card(), { transcriptPath: "/tmp/a.jsonl" });
    store.transition(UI_ID, "open", "pending", { pressKey: "press-1", pendingSince: new Date(clock).toISOString() });
    store.markStaleBySession(SESSION);
    rebuild.mockReturnValue([card()]);

    const [, payload] = await call(UI_CARDS_GET_METHOD, { uiId: UI_ID });

    expect(rebuild).toHaveBeenCalledWith(SESSION);
    expect((payload as { card: CardRecord }).card.state).toBe("pending");
    expect(store.lockInfo(UI_ID)).toMatchObject({ pressKey: "press-1", stale: false });
    expect(store.sessionIsStale(SESSION)).toBe(false);
  });

  it("rebuilds a stale session before answering", async () => {
    store.create(card(), { transcriptPath: "/tmp/a.jsonl" });
    store.markStaleBySession(SESSION);
    const [, payload] = await call(UI_CARDS_GET_METHOD, { uiId: UI_ID });
    expect(rebuild).toHaveBeenCalledWith(SESSION);
    expect(payload).toEqual({ card: card({ state: "answered", answeredEntryId: "e1" }) });
    expect(store.sessionIsStale(SESSION)).toBe(false);
  });

  it("rebuilds a lost row when the caller names the session, and answers null when it really is not there", async () => {
    const [, found] = await call(UI_CARDS_GET_METHOD, { uiId: UI_ID, sessionKey: SESSION });
    expect(rebuild).toHaveBeenCalledWith(SESSION);
    expect(found).toEqual({ card: card({ state: "answered", answeredEntryId: "e1" }) });

    rebuild.mockReturnValue([]);
    const [ok, missing] = await call(UI_CARDS_GET_METHOD, { uiId: "ui_zzzzzzzzzzzzzzzzzzzz", sessionKey: SESSION });
    expect(ok).toBe(true);
    expect(missing).toEqual({ card: null });
  });

  it("drops a session's rows when its transcript is gone", async () => {
    store.create(card());
    store.markStaleBySession(SESSION);
    rebuild.mockReturnValue(null);
    const [, payload] = await call(UI_CARDS_GET_METHOD, { uiId: UI_ID });
    expect(payload).toEqual({ card: null });
    expect(store.listBySession(SESSION)).toEqual([]);
  });

  it("gives a press whose turn vanished its card back before answering", async () => {
    store.create(card());
    store.transition(UI_ID, "open", "pending", { pressKey: "p1", pendingSince: new Date(0).toISOString() });
    clock = PENDING_PRESS_TTL_MS;
    const [, payload] = await call(UI_CARDS_GET_METHOD, { uiId: UI_ID });
    expect((payload as { card: CardRecord }).card.state).toBe("open");
  });

  it("refuses a missing uiId and an uninstalled runtime, by name", async () => {
    const [ok, , error] = await call(UI_CARDS_GET_METHOD, {});
    expect(ok).toBe(false);
    expect(error?.message).toBe("uiId is required");
    const [ok2, , error2] = await call(UI_CARDS_GET_METHOD, { uiId: UI_ID }, false);
    expect(ok2).toBe(false);
    expect(error2?.code).toBe("UNAVAILABLE");
  });
});

describe("ui.cards.list", () => {
  it("lists a session's cards, rebuilding first when stale", async () => {
    store.create(card());
    store.create(card({ uiId: "ui_bbbbbbbbbbbbbbbbbbbb", createdAt: "t1" }));
    const [ok, payload] = await call(UI_CARDS_LIST_METHOD, { sessionKey: SESSION });
    expect(ok).toBe(true);
    expect((payload as { cards: CardRecord[] }).cards.map((c) => c.uiId)).toEqual([UI_ID, "ui_bbbbbbbbbbbbbbbbbbbb"]);
    expect(rebuild).not.toHaveBeenCalled();

    store.markStaleBySession(SESSION);
    const [, rebuilt] = await call(UI_CARDS_LIST_METHOD, { sessionKey: SESSION });
    expect(rebuild).toHaveBeenCalledWith(SESSION);
    expect((rebuilt as { cards: CardRecord[] }).cards).toEqual([card({ state: "answered", answeredEntryId: "e1" })]);
  });

  it("refuses a missing sessionKey", async () => {
    const [ok, , error] = await call(UI_CARDS_LIST_METHOD, {});
    expect(ok).toBe(false);
    expect(error?.message).toBe("sessionKey is required");
  });
});

describe("scope", () => {
  it("classifies both read RPCs as READ", () => {
    expect(resolveRequiredOperatorScopeForMethod(UI_CARDS_GET_METHOD)).toBe(READ_SCOPE);
    expect(resolveRequiredOperatorScopeForMethod(UI_CARDS_LIST_METHOD)).toBe(READ_SCOPE);
  });
});
