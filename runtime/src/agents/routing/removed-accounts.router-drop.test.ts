import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chainAccountFactsFromStore } from "./chain-accounts.js";
import {
  forgetRemovedAccounts,
  isPendingRouterDrop,
  isRemovedAccount,
  promotePendingRouterDropsForConnection,
  readPendingRouterDrops,
  readRemovedAccounts,
  reconcilePendingRouterDrops,
  recordRemovedAccounts,
  ROUTER_DROP_CONFIRM_MS,
} from "./removed-accounts.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests } from "./store.js";

const ACCOUNT = "anthropic:via:cliproxy:a1";
const ROUTER = "cliproxy:default";
const START = Date.UTC(2026, 0, 5, 8, 0, 0);

describe("an account its router no longer lists", () => {
  let dir = "";

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-drop-"));
    setRoutingDbPathForTests(path.join(dir, "routing.db"));
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const identityOf = (profileId: string) => `identity of ${profileId}`;

  /**
   * One successful list of `router`; `live` are the accounts stored after it, `unusable` those the router lists though
   * Arc can't use them. `cut` is a list that was cut short.
   */
  const listed = (
    at: number,
    params: { live?: string[]; missing?: string[]; unusable?: string[]; cut?: boolean; router?: string } = {},
  ) =>
    reconcilePendingRouterDrops({
      connectionProfileId: params.router ?? ROUTER,
      liveProfileIds: new Set(params.live ?? []),
      ...(params.cut
        ? {}
        : { listedIdentities: new Set([...(params.live ?? []), ...(params.unusable ?? [])].map(identityOf)) }),
      newlyMissing: (params.missing ?? []).map((profileId) => ({ profileId, identityHash: identityOf(profileId) })),
      now: at,
    });

  it("isn't removed on the first list without it, nor on another one too soon after", () => {
    listed(START, { missing: [ACCOUNT] });
    listed(START + ROUTER_DROP_CONFIRM_MS - 1);
    expect(readRemovedAccounts().has(ACCOUNT)).toBe(false);
    expect(isPendingRouterDrop(ACCOUNT, new Set())).toBe(true);
  });

  it("is removed once a later list, ten minutes on, still leaves it out", () => {
    listed(START, { missing: [ACCOUNT] });
    expect(listed(START + ROUTER_DROP_CONFIRM_MS)).toBe(1);
    expect(readRemovedAccounts().get(ACCOUNT)).toMatchObject({ cause: "router-dropped" });
    expect(readPendingRouterDrops().size).toBe(0);
  });

  it("goes on waiting when its removal can't be recorded, and a later list confirms it", () => {
    listed(START, { missing: [ACCOUNT] });
    const db = openRoutingStoreHandle()!.db;
    db.exec(
      "CREATE TRIGGER refuse_removal BEFORE INSERT ON removed_accounts BEGIN SELECT RAISE(ABORT, 'refused'); END",
    );
    expect(listed(START + ROUTER_DROP_CONFIRM_MS)).toBe(0);
    expect(readRemovedAccounts().has(ACCOUNT)).toBe(false);
    expect(isPendingRouterDrop(ACCOUNT, new Set())).toBe(true);

    db.exec("DROP TRIGGER refuse_removal");
    expect(listed(START + ROUTER_DROP_CONFIRM_MS + 60_000)).toBe(1);
    expect(readRemovedAccounts().get(ACCOUNT)).toMatchObject({ cause: "router-dropped" });
    expect(isPendingRouterDrop(ACCOUNT, new Set())).toBe(false);
  });

  it("is forgotten when the router lists it again, and a later miss counts from the start", () => {
    listed(START, { missing: [ACCOUNT] });
    listed(START + 60_000, { live: [ACCOUNT] });
    expect(readPendingRouterDrops().size).toBe(0);
    const again = START + ROUTER_DROP_CONFIRM_MS;
    listed(again, { missing: [ACCOUNT] });
    expect(readRemovedAccounts().has(ACCOUNT)).toBe(false);
    expect(readPendingRouterDrops().get(ACCOUNT)?.firstMissedAt).toBe(again);
  });

  it("is passed over in a chain, not a reason to stop it, unlike one removed in Arc", () => {
    const store = {
      version: 1,
      profiles: { "openai:key": { type: "api_key" as const, provider: "openai", key: "k" } }, // secret-scan-ok: fixture
    };
    listed(START, { missing: [ACCOUNT] });
    listed(START + ROUTER_DROP_CONFIRM_MS);
    const facts = chainAccountFactsFromStore(store);
    expect(facts.refusal(ACCOUNT)).toBe("account_removed");
    expect(facts.removedRecord(ACCOUNT)).toBeUndefined();
    expect(isRemovedAccount(ACCOUNT, new Set())).toBe(false);

    recordRemovedAccounts([ACCOUNT], "operator", START);
    expect(chainAccountFactsFromStore(store).removedRecord(ACCOUNT)).toBeDefined();
    expect(isRemovedAccount(ACCOUNT, new Set())).toBe(true);
  });

  it("isn't missing while the router lists it, though Arc can't use it", () => {
    listed(START, { missing: [ACCOUNT], unusable: [ACCOUNT] });
    expect(readPendingRouterDrops().size).toBe(0);
  });

  it("isn't confirmed by a list that has it, and the ten minutes then start over", () => {
    listed(START, { missing: [ACCOUNT] });
    expect(listed(START + ROUTER_DROP_CONFIRM_MS, { unusable: [ACCOUNT] })).toBe(0);
    expect(isPendingRouterDrop(ACCOUNT, new Set())).toBe(true);

    const gone = START + ROUTER_DROP_CONFIRM_MS + 60_000;
    expect(listed(gone)).toBe(0);
    expect(listed(gone + ROUTER_DROP_CONFIRM_MS - 1)).toBe(0);
    expect(listed(gone + ROUTER_DROP_CONFIRM_MS)).toBe(1);
  });

  it("is neither marked nor confirmed by a list that was cut short", () => {
    listed(START, { missing: [ACCOUNT], cut: true });
    expect(readPendingRouterDrops().size).toBe(0);

    listed(START, { missing: [ACCOUNT] });
    expect(listed(START + ROUTER_DROP_CONFIRM_MS, { cut: true })).toBe(0);
    expect(readRemovedAccounts().has(ACCOUNT)).toBe(false);
    expect(listed(START + ROUTER_DROP_CONFIRM_MS + 1)).toBe(1);
  });

  it("counts as deleted in the router, not as removed in Arc, when the router is removed during the wait", () => {
    listed(START, { missing: [ACCOUNT] });
    expect(promotePendingRouterDropsForConnection("cliproxy:work", START + 1)).toBe(0);
    expect(promotePendingRouterDropsForConnection(ROUTER, START + 1)).toBe(1);
    expect(readRemovedAccounts().get(ACCOUNT)).toMatchObject({ cause: "router-dropped" });
    expect(isRemovedAccount(ACCOUNT, new Set())).toBe(false);
  });

  it("isn't confirmed by another router's list", () => {
    listed(START, { missing: [ACCOUNT] });
    listed(START + ROUTER_DROP_CONFIRM_MS, { router: "cliproxy:work" });
    expect(readRemovedAccounts().has(ACCOUNT)).toBe(false);
    expect(readPendingRouterDrops().has(ACCOUNT)).toBe(true);
  });

  it("leaves nothing behind once it is stored again", () => {
    listed(START, { missing: [ACCOUNT] });
    forgetRemovedAccounts([ACCOUNT]);
    expect(readPendingRouterDrops().size).toBe(0);
  });
});
