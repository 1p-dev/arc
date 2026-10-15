/**
 * Delete and restore publish no transcript mutation, so their handlers mark
 * a session's cards stale by name. A no-op before the install, a stale mark
 * on every row of that session after it, which the next read rebuilds.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { installUiCards, markUiCardsSessionStale, type UiCardsRuntime } from "./index.js";
import type { CardRecord, CardSpec } from "./types.js";

const LIMITS = {
  maxComponents: 120,
  maxDepth: 12,
  maxRenderedNodes: 400,
  maxListItems: 100,
  maxVaultFields: 4,
  maxActionNames: 20,
  maxDataBytes: 32768,
  maxTextChars: 4000,
  maxLabelChars: 80,
  maxFieldLabelChars: 80,
};

function card(uiId: string, sessionKey: string): CardRecord {
  return {
    version: "v0.9.1",
    catalogue: "player-one-chat@1",
    uiId,
    sessionKey,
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
  };
}

let runtime: UiCardsRuntime | null = null;

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
});

afterEach(() => {
  runtime?.dispose();
  runtime = null;
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("markUiCardsSessionStale", () => {
  it("is a no-op before the install", () => {
    expect(markUiCardsSessionStale("agent:main:main")).toBe(0);
  });

  it("marks every row of the named session and no other", () => {
    runtime = installUiCards({
      validate: (input) => ({ ok: true, card: input as CardSpec }),
      limits: LIMITS,
      catalogue: "player-one-chat@1",
    });
    runtime.store.create(card("ui_aaaaaaaaaaaaaaaaaaaa", "agent:main:gone"));
    runtime.store.create(card("ui_bbbbbbbbbbbbbbbbbbbb", "agent:main:gone"));
    runtime.store.create(card("ui_cccccccccccccccccccc", "agent:main:kept"));

    expect(markUiCardsSessionStale("agent:main:gone")).toBe(2);

    expect(runtime.store.sessionIsStale("agent:main:gone")).toBe(true);
    expect(runtime.store.sessionIsStale("agent:main:kept")).toBe(false);
  });
});
