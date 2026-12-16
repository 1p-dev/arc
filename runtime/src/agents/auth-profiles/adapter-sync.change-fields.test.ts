import { describe, expect, it } from "vitest";
import type { VirtualAccountSnapshot } from "../providers/virtual-account-adapter.js";
import { applyAdapterAccountsToStore, changedVirtualCredentialFields, changeLinesToLog } from "./adapter-sync.js";
import type { AuthProfileStore, VirtualAccountCredential } from "./types.js";

// A counted account change rebuilds the model catalogue (`discovery changed reason=accounts`). The router lists an
// account's models in no fixed order, so a reshuffle is not a change, and a real one names its fields, never their
// values, in the log (T-1216).

const KEY_REF = { source: "vault" as const, provider: "player-one" as const, id: "item-cliproxy-client" };
const NOW = Date.parse("2026-12-16T09:00:00Z");
const PROFILE = "anthropic:via:cliproxy:a1";
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
const KINDS: VirtualAccountSnapshot["servedKinds"] = ["chat", "image-description", "pdf-reading"];

function snapshot(overrides: Partial<VirtualAccountSnapshot> = {}): VirtualAccountSnapshot {
  return {
    provider: "anthropic",
    accountKind: "subscription",
    ref: "5b1e0c2d9a7f4e31",
    prefix: "a1",
    servedModels: [...MODELS],
    servedKinds: [...KINDS],
    display: { status: "active" },
    label: "CLIProxyAPI",
    observedAt: NOW,
    ...overrides,
  };
}

function syncedStore(): AuthProfileStore {
  const store: AuthProfileStore = {
    version: 1,
    profiles: { "cliproxy:default": { type: "api_key", provider: "cliproxy", keyRef: KEY_REF } },
  };
  applyAdapterAccountsToStore(store, {
    adapterId: "cliproxy",
    provider: "cliproxy",
    snapshots: [snapshot()],
    now: NOW,
  });
  return store;
}

function apply(store: AuthProfileStore, snaps: VirtualAccountSnapshot[]) {
  return applyAdapterAccountsToStore(store, {
    adapterId: "cliproxy",
    provider: "cliproxy",
    snapshots: snaps,
    now: NOW + 300_000,
  });
}

describe("adapter-sync: which account fields changed (T-1216)", () => {
  it("does not count a reshuffled model or kind list as a change, and keeps the stored order", () => {
    const store = syncedStore();
    const res = apply(store, [
      snapshot({ servedModels: [...MODELS].toReversed(), servedKinds: [...(KINDS ?? [])].toReversed() }),
    ]);
    expect(res.changed).toBe(false);
    expect(res.updated).toEqual([]);
    expect(changeLinesToLog(res)).toEqual([]);
    const cred = store.profiles[PROFILE] as VirtualAccountCredential;
    expect(cred.servedModels).toEqual(MODELS);
    expect(cred.servedKinds).toEqual(KINDS);
  });

  it("counts a status flip and logs the profile and field name, not the value", () => {
    const store = syncedStore();
    const res = apply(store, [snapshot({ display: { status: "disabled_upstream" } })]);
    expect(res.updated).toEqual([PROFILE]);
    expect(res.updatedFields[PROFILE]).toEqual(["display"]);
    const lines = changeLinesToLog(res);
    expect(lines).toEqual([`virtual account updated profile=${PROFILE} fields=display`]);
    expect(lines.join("\n")).not.toContain("disabled_upstream");
  });

  it("counts a model the account gained or lost, without naming the model", () => {
    const store = syncedStore();
    const res = apply(store, [snapshot({ servedModels: [...MODELS, "claude-opus-5-5-mini"] })]);
    expect(res.updatedFields[PROFILE]).toEqual(["servedModels"]);
    const lines = changeLinesToLog(res);
    expect(lines).toEqual([`virtual account updated profile=${PROFILE} fields=servedModels`]);
    for (const id of [...MODELS, "claude-opus-5-5-mini"]) {
      expect(lines.join("\n")).not.toContain(id);
    }
  });

  it("names every field that differs, in a fixed order", () => {
    const store = syncedStore();
    const prev = store.profiles[PROFILE] as VirtualAccountCredential;
    const next: VirtualAccountCredential = {
      ...prev,
      accountKind: "api",
      servedModels: ["claude-haiku-5-5"],
      display: { status: "not_serving" },
    };
    expect(changedVirtualCredentialFields(prev, next)).toEqual(["accountKind", "servedModels", "display"]);
    expect(changedVirtualCredentialFields(prev, { ...prev })).toEqual([]);
  });

  it("logs an added account in one line", () => {
    const store = syncedStore();
    const res = apply(store, [
      snapshot(),
      snapshot({ provider: "openai-codex", ref: "9c3a6e1f0b2d4a77", prefix: "a2" }),
    ]);
    expect(res.added).toEqual(["openai-codex:via:cliproxy:a2"]);
    expect(changeLinesToLog(res)).toContain(
      "virtual accounts changed added=openai-codex:via:cliproxy:a2 removed=- unpinnedDefaultOff=false",
    );
  });
});
