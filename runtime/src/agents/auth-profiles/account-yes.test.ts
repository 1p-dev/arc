import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeRoutingStore, setRoutingDbPathForTests } from "../routing/store.js";
import { confirmAccountPlaces, placeAccountForAllowedModel, placeAccountForKind } from "./account-place.js";
import { ACCOUNT_YES_RECORDED_EVENT, recordYesForAutomaticUses, recordYesInStore } from "./account-yes-upgrade.js";
import { upsertAuthProfileWithLock } from "./profiles.js";
import { accountUsedFor, readAccountPlace, readAccountYes } from "./routability.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  coerceAccountYes,
  ensureAuthProfileStore,
  mergedAccountYesSince,
} from "./store.js";
import type { AuthProfileStore } from "./types.js";

// Frank, 2026-11-16 (the production sweep's answer 2): the operator's yes to every use that bills is recorded, who,
// when, from where and how it billed then; once an instance keeps the records, a use that bills is automatic only
// with one, and the upgrade records every use already automatic so no instance changes.

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 16, 12);
const CODEX = "openai-codex:me";
const KEY = "openai:key";
const codex = {
  type: "oauth" as const,
  provider: "openai-codex",
  access: "a",
  refresh: "r",
  expires: Date.now() + HOUR,
};
const key = { type: "api_key" as const, provider: "openai", key: "sk-o" }; // secret-scan-ok

describe("the yes, kept in the credential store", () => {
  let agentDir: string;
  let previousSingleStore: string | undefined;
  const lines: string[] = [];
  const log = { info: (line: string) => lines.push(line), warn: (line: string) => lines.push(line) };

  const writeStore = (store: Omit<AuthProfileStore, "version">) =>
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), JSON.stringify({ version: 1, ...store }), "utf8");
  const read = () => ensureAuthProfileStore(agentDir);

  beforeEach(() => {
    previousSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    setRoutingDbPathForTests(":memory:");
    agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-yes-"));
    lines.length = 0;
    writeStore({ profiles: { [CODEX]: codex } });
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (previousSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it("records every use automatic at the upgrade, once, and changes nothing that ran", async () => {
    // A key a path wrote with no place at all, a sign-in, and a second key with a use held by the last step.
    writeStore({
      profiles: { [CODEX]: codex, [KEY]: key, "openai:held": key },
      accountKindPlaces: { "openai:held": { places: { "spoken-replies": "not_routable" }, stepOpenAt: 1 } },
    });
    const before = read();
    const automatic = (profileId: string, kind: "chat" | "spoken-replies") =>
      readAccountPlace(before, profileId, kind) !== "not_routable";
    expect([
      automatic(KEY, "chat"),
      automatic(KEY, "spoken-replies"),
      automatic("openai:held", "spoken-replies"),
    ]).toEqual([true, true, false]);

    const recorded = await recordYesForAutomaticUses({ agentDir, now: NOW, log });
    expect(recorded?.since).toBe(NOW);
    const after = read();
    expect(after.accountYesSince).toBe(NOW);
    expect(readAccountYes(after, KEY, "chat")).toEqual({
      by: "upgrade",
      at: NOW,
      via: "upgrade",
      phrase: "pay_per_use",
    });
    // A sign-in's uses are recorded too, so a later change in how it bills does not take them away by surprise.
    expect(readAccountYes(after, CODEX, "chat")).toMatchObject({ by: "upgrade", phrase: "in_your_plan" });
    // What waited still waits: the held use has no yes, and reads as it did.
    expect(readAccountYes(after, "openai:held", "spoken-replies")).toBeUndefined();
    for (const [profileId, kind] of [
      [KEY, "chat"],
      [KEY, "spoken-replies"],
      ["openai:held", "spoken-replies"],
    ] as const) {
      expect(readAccountPlace(after, profileId, kind) !== "not_routable").toBe(automatic(profileId, kind));
    }
    expect(lines.filter((line) => line.includes(`evt=${ACCOUNT_YES_RECORDED_EVENT}`))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(KEY);

    // Once: a second boot records nothing and logs nothing.
    expect(await recordYesForAutomaticUses({ agentDir, now: NOW + HOUR, log })).toBeUndefined();
    expect(lines).toHaveLength(1);
  });

  it("records no yes for chat where the account belongs out of it and its place could not be saved", async () => {
    writeStore({ profiles: { [CODEX]: codex, [KEY]: key, "openai:other": key } });
    await recordYesForAutomaticUses({ agentDir, now: NOW, chatStaysOff: new Set([KEY]) });
    const after = read();
    expect(after.accountYesSince).toBe(NOW);
    expect(readAccountYes(after, KEY, "chat")).toBeUndefined();
    expect(readAccountPlace(after, KEY, "chat")).toBe("not_routable");
    // Its other uses, and every other account, are recorded as ever.
    expect(readAccountYes(after, KEY, "spoken-replies")).toMatchObject({ by: "upgrade" });
    expect(readAccountYes(after, "openai:other", "chat")).toMatchObject({ by: "upgrade" });
  });

  it("starts keeping the yes on an empty store, so the first account's billing uses ask", () => {
    const empty: AuthProfileStore = { version: 1, profiles: {} };
    expect(recordYesInStore(empty, NOW)).toEqual({ uses: [], since: NOW });
    expect(recordYesInStore(empty, NOW + 1)).toBeUndefined();
  });

  it("holds a use that bills with no yes, once kept, whatever wrote its place; a use that cannot bill needs none", async () => {
    await recordYesForAutomaticUses({ agentDir, now: NOW });
    // A key written later by a path that stores no place and records no yes.
    const store = read();
    store.profiles[KEY] = key;
    expect(readAccountPlace(store, KEY, "chat")).toBe("not_routable");
    expect(accountUsedFor({ store, profileId: KEY })?.find((row) => row.kind === "chat")).toMatchObject({
      routable: false,
      why: "needs_ok",
    });
    // The sign-in recorded at the upgrade stays on; a sign-in added later needs no yes, since it cannot bill.
    expect(readAccountPlace(store, CODEX, "chat")).toBeUndefined();
    store.profiles["openai-codex:other"] = codex;
    expect(readAccountPlace(store, "openai-codex:other", "chat")).toBeUndefined();
  });

  it("records the operator's yes from the page's switch, and withdraws it when the use is moved down", async () => {
    await recordYesForAutomaticUses({ agentDir, now: NOW });
    await upsertAuthProfileWithLock({ profileId: KEY, credential: key, agentDir, holdBillingUses: true });
    expect(readAccountPlace(read(), KEY, "spoken-replies")).toBe("not_routable");

    await placeAccountForKind({
      profileId: KEY,
      kind: "spoken-replies",
      place: "routable",
      yes: { via: "page", now: NOW },
      agentDir,
    });
    expect(readAccountYes(read(), KEY, "spoken-replies")).toEqual({
      by: "operator",
      at: NOW,
      via: "page",
      phrase: "pay_per_use",
    });
    expect(readAccountPlace(read(), KEY, "spoken-replies")).toBe("routable");
    expect(
      accountUsedFor({ store: read(), profileId: KEY })?.find((row) => row.kind === "spoken-replies"),
    ).toMatchObject({
      routable: true,
      allowed: { by: "operator", at: NOW, via: "page" },
    });

    await placeAccountForKind({ profileId: KEY, kind: "spoken-replies", place: "not_routable", agentDir });
    expect(readAccountYes(read(), KEY, "spoken-replies")).toBeUndefined();
    // Switched on again without the operator's yes (a write that is not theirs), it still waits.
    await placeAccountForKind({ profileId: KEY, kind: "spoken-replies", place: "routable", agentDir });
    expect(readAccountPlace(read(), KEY, "spoken-replies")).toBe("not_routable");
  });

  it("records the yes of the last step of adding, of an add that does not hold, and of the model-allow card", async () => {
    await recordYesForAutomaticUses({ agentDir, now: NOW });
    await upsertAuthProfileWithLock({ profileId: KEY, credential: key, agentDir, holdBillingUses: true });
    await confirmAccountPlaces({
      profileId: KEY,
      places: { transcription: "routable" },
      via: "add",
      agentDir,
      now: NOW,
    });
    expect(readAccountYes(read(), KEY, "transcription")).toMatchObject({ by: "operator", via: "add" });
    expect(readAccountYes(read(), KEY, "spoken-replies")).toBeUndefined();

    // An add that says it is the operator's (the gateway's connect for their own connection, the command line's setup)
    // records their yes for the uses it switches on; an add that does not say (a plugin through the SDK) records none.
    await upsertAuthProfileWithLock({ profileId: "openai:second", credential: key, agentDir, yes: { via: "add" } });
    expect(readAccountYes(read(), "openai:second", "spoken-replies")).toMatchObject({ by: "operator", via: "add" });
    expect(readAccountPlace(read(), "openai:second", "spoken-replies")).toBe("routable");
    await upsertAuthProfileWithLock({ profileId: "openai:plugin", credential: key, agentDir });
    expect(readAccountYes(read(), "openai:plugin", "spoken-replies")).toBeUndefined();
    expect(readAccountPlace(read(), "openai:plugin", "spoken-replies")).toBe("not_routable");

    // The model-allow card places the provider's first account for the kind, with the card's yes.
    await placeAccountForKind({ profileId: "openai:second", kind: "embedding", place: "not_routable", agentDir });
    await placeAccountForKind({ profileId: KEY, kind: "embedding", place: "not_routable", agentDir });
    const placed = await placeAccountForAllowedModel({
      provider: "openai",
      kind: "embedding",
      rowPhrase: "pay_per_use",
      via: "model-allow",
      agentDir,
    });
    expect(placed).toBeDefined();
    expect(readAccountYes(read(), placed ?? "", "embedding")).toMatchObject({ by: "operator", via: "model-allow" });
  });

  it("asks again when how a use bills changed: a sign-in's yes does not cover a key under the same id", () => {
    // A Claude sign-in recorded at the upgrade, then a key added under the same id: the key bills where the sign-in
    // did not, so the sign-in's yes does not carry over.
    const CLAUDE = "anthropic:me";
    const signInYes = { by: "upgrade" as const, at: NOW, via: "upgrade" as const, phrase: "in_your_plan" as const };
    const store: AuthProfileStore = {
      version: 1,
      profiles: { [CLAUDE]: { type: "api_key", provider: "anthropic", key: "sk-a" } }, // secret-scan-ok
      accountYes: { [CLAUDE]: { chat: signInYes } },
      accountYesSince: NOW,
    };
    expect(readAccountPlace(store, CLAUDE, "chat")).toBe("not_routable");
    // A key swapped for a key keeps the yes it had (Frank's answer 4).
    store.accountYes = { [CLAUDE]: { chat: { ...signInYes, by: "operator", via: "page", phrase: "pay_per_use" } } };
    store.profiles[CLAUDE] = { type: "api_key", provider: "anthropic", key: "sk-other" }; // secret-scan-ok
    expect(readAccountPlace(store, CLAUDE, "chat")).toBeUndefined();
  });

  it("leaves the platform's included voice key on with no yes: it cannot bill", async () => {
    await recordYesForAutomaticUses({ agentDir, now: NOW });
    const store = read();
    store.profiles["player-one-voice:default"] = { type: "api_key", provider: "player-one-voice", key: "managed" }; // secret-scan-ok
    expect(readAccountYes(store, "player-one-voice:default", "transcription")).toBeUndefined();
    expect(readAccountPlace(store, "player-one-voice:default", "transcription")).toBeUndefined();
  });

  it("says once, at warn, when it cannot read the store, and writes nothing", async () => {
    fs.writeFileSync(path.join(agentDir, "auth-profiles.json"), "{ not json", "utf8");
    clearRuntimeAuthProfileStoreSnapshots();
    expect(await recordYesForAutomaticUses({ agentDir, now: NOW, log })).toBeUndefined();
    expect(lines).toEqual([`evt=${ACCOUNT_YES_RECORDED_EVENT}-skipped reason=store_unreadable`]);
    expect(fs.readFileSync(path.join(agentDir, "auth-profiles.json"), "utf8")).toBe("{ not json");
  });

  it("keeps an agent's own store on its own mark: the upgrade never recorded its keys", () => {
    const main: AuthProfileStore = { version: 1, profiles: { [CODEX]: codex }, accountYesSince: NOW };
    const agentOwn: AuthProfileStore = { version: 1, profiles: { [KEY]: key } };
    expect(mergedAccountYesSince(main, agentOwn)).toBeUndefined();
    expect(mergedAccountYesSince(main, { ...agentOwn, accountYesSince: NOW + 1 })).toBe(NOW + 1);
    expect(mergedAccountYesSince(main, { version: 1, profiles: {} })).toBe(NOW);
  });

  it("drops a malformed record when the store is read, so it is no yes", () => {
    expect(
      coerceAccountYes({
        [KEY]: {
          chat: { by: "operator", at: NOW, via: "page", phrase: "pay_per_use" },
          embedding: { by: "agent", at: NOW, via: "page", phrase: "pay_per_use" },
          "spoken-replies": { by: "operator", at: "yesterday", via: "page", phrase: "pay_per_use" },
          transcription: { by: "operator", at: NOW, via: "somewhere", phrase: "pay_per_use" },
          "not-a-kind": { by: "operator", at: NOW, via: "page", phrase: "pay_per_use" },
        },
        "openai:empty": {},
        broken: "yes",
      }),
    ).toEqual({ [KEY]: { chat: { by: "operator", at: NOW, via: "page", phrase: "pay_per_use" } } });
  });
});
