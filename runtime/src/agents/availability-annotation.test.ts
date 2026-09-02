import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerAvailabilityFaultHook } from "../canon/availability.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/store.js";
import { collectModelAvailabilityAnnotations } from "./availability-annotation.js";
import {
  closeProvidersStore,
  setProvidersDbPathForTests,
  upsertProvider,
} from "./providers/store.js";
import {
  closeRoutingStore,
  flagModelUnavailable,
  setModelIgnored,
  setRoutingDbPathForTests,
} from "./routing/store.js";

const NOW = 1_700_000_000_000;

describe("availability annotation (ruling 23 choosing surfaces)", () => {
  let root: string;
  let agentDir: string;
  let previousSingleStore: string | undefined;

  function writeAuthStore(store: Record<string, unknown>): void {
    fs.writeFileSync(
      path.join(agentDir, "auth-profiles.json"),
      JSON.stringify({ version: 1, ...store }),
      "utf8",
    );
  }

  beforeEach(() => {
    previousSingleStore = process.env.OPENCLAW_AUTH_SINGLE_STORE;
    process.env.OPENCLAW_AUTH_SINGLE_STORE = "0";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "availability-annotation-"));
    agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    setRoutingDbPathForTests(path.join(root, "routing.db"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
    writeAuthStore({
      profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" } },
    });
  });

  afterEach(() => {
    registerAvailabilityFaultHook(null);
    clearRuntimeAuthProfileStoreSnapshots();
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    if (previousSingleStore === undefined) {
      delete process.env.OPENCLAW_AUTH_SINGLE_STORE;
    } else {
      process.env.OPENCLAW_AUTH_SINGLE_STORE = previousSingleStore;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("annotates nothing when nothing blocks", () => {
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(lookup("anthropic", "claude-opus-5")).toBeUndefined();
  });

  it("model arm: an automatic flag reports model_unavailable/automatic", () => {
    flagModelUnavailable({
      modelKey: "anthropic/claude-opus-5",
      reason: "not_in_catalog",
      catalogSignature: "sig",
    });
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(lookup("anthropic", "claude-opus-5")).toEqual({
      state: "unavailable",
      level: "model",
      reason: "model_unavailable",
      source: "automatic",
    });
    // Other models of the same provider are untouched.
    expect(lookup("anthropic", "claude-sonnet-5")).toBeUndefined();
  });

  it("model arm: an operator ignore reports model_ignored/operator", () => {
    setModelIgnored("anthropic/claude-opus-5", true);
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(lookup("anthropic", "claude-opus-5")).toEqual({
      state: "unavailable",
      level: "model",
      reason: "model_ignored",
      source: "operator",
    });
  });

  it("account arm: all accounts cooled reports the earliest recovery; one available account clears it", () => {
    writeAuthStore({
      profiles: {
        "anthropic:a": { type: "api_key", provider: "anthropic", key: "k" },
        "anthropic:b": { type: "api_key", provider: "anthropic", key: "k" },
      },
      usageStats: {
        "anthropic:a": { usageCooldownUntil: NOW + 60_000 },
        "anthropic:b": { usageCooldownUntil: NOW + 30_000 },
      },
    });
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(lookup("anthropic", "claude-opus-5")).toEqual({
      state: "cooled",
      level: "account",
      reason: "cooled",
      source: "automatic",
      until: NOW + 30_000,
    });

    // One healthy sibling means the provider serves: no annotation.
    writeAuthStore({
      profiles: {
        "anthropic:a": { type: "api_key", provider: "anthropic", key: "k" },
        "anthropic:b": { type: "api_key", provider: "anthropic", key: "k" },
      },
      usageStats: { "anthropic:a": { usageCooldownUntil: NOW + 60_000 } },
    });
    const fresh = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(fresh("anthropic", "claude-opus-5")).toBeUndefined();
  });

  it("account arm: every account operator-disabled reports account_disabled/operator; permanent wins over timed", () => {
    writeAuthStore({
      profiles: {
        "anthropic:a": { type: "api_key", provider: "anthropic", key: "k" },
        "anthropic:b": { type: "api_key", provider: "anthropic", key: "k" },
      },
      operatorDisabled: {
        "anthropic:a": { setAt: NOW, until: NOW + 7_200_000 },
        "anthropic:b": { setAt: NOW },
      },
    });
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    // One permanent account keeps the provider-level report permanent: no until.
    expect(lookup("anthropic", "claude-opus-5")).toEqual({
      state: "unavailable",
      level: "account",
      reason: "account_disabled",
      source: "operator",
    });
  });

  it("account arm: a failure-ladder disable reports account_disabled/AUTOMATIC -- never dressed as operator intent", () => {
    writeAuthStore({
      profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" } },
      usageStats: {
        "anthropic:default": { disabledUntil: NOW + 90_000, disabledReason: "billing" },
      },
    });
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(lookup("anthropic", "claude-opus-5")).toEqual({
      state: "unavailable",
      level: "account",
      reason: "account_disabled",
      source: "automatic",
      until: NOW + 90_000,
    });
  });

  it("ladder: operator account disable outranks an operator model ignore; operator model ignore outranks automatic account cooling", () => {
    // account operator-disable + model ignore -> account (higher level).
    writeAuthStore({
      profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" } },
      operatorDisabled: { "anthropic:default": { setAt: NOW } },
    });
    setModelIgnored("anthropic/claude-opus-5", true);
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(lookup("anthropic", "claude-opus-5")?.reason).toBe("account_disabled");
    expect(lookup("anthropic", "claude-opus-5")?.source).toBe("operator");

    // model ignore + account cooling -> model (operator beats automatic).
    writeAuthStore({
      profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" } },
      usageStats: { "anthropic:default": { usageCooldownUntil: NOW + 60_000 } },
    });
    const cooledLookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(cooledLookup("anthropic", "claude-opus-5")?.reason).toBe("model_ignored");
    expect(cooledLookup("anthropic", "claude-opus-5")?.source).toBe("operator");
    // The un-ignored sibling still reports the cooling truthfully.
    expect(cooledLookup("anthropic", "claude-sonnet-5")?.reason).toBe("cooled");
  });

  it("provider arm (#488): enabled=false reports provider_disabled/operator and governs every other level", () => {
    upsertProvider(
      { id: "anthropic", type: "anthropic", enabled: false, discovery: false },
      "operator",
    );
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    // The claim is simply true now: the router and the admission gates
    // enforce the same set this reads, so "provider off" IS the state.
    expect(lookup("anthropic", "claude-opus-5")).toEqual({
      state: "unavailable",
      level: "provider",
      reason: "provider_disabled",
      source: "operator",
    });

    // The broadest deliberate switch governs: a model ignore underneath it
    // does not change the reported level (ladder rung 2).
    setModelIgnored("anthropic/claude-opus-5", true);
    const withIgnore = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(withIgnore("anthropic", "claude-opus-5")).toEqual({
      state: "unavailable",
      level: "provider",
      reason: "provider_disabled",
      source: "operator",
    });

    // Switched back on: the model ignore is the governing intent again, and
    // no flag rides along -- providerIntentOff is retired.
    upsertProvider(
      { id: "anthropic", type: "anthropic", enabled: true, discovery: false },
      "operator",
    );
    const reEnabled = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(reEnabled("anthropic", "claude-opus-5")).toEqual({
      state: "unavailable",
      level: "model",
      reason: "model_ignored",
      source: "operator",
    });
  });

  it("class-P injection reaches the annotation through the canon hook", () => {
    registerAvailabilityFaultHook(({ provider, profileId }) =>
      provider === "anthropic" && profileId === "anthropic:default"
        ? { state: "cooled", kind: "transient", until: NOW + 45_000 }
        : null,
    );
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(lookup("anthropic", "claude-opus-5")).toEqual({
      state: "cooled",
      level: "account",
      reason: "cooled",
      source: "automatic",
      until: NOW + 45_000,
    });
  });

  it("an expired window annotates nothing (read-side derivation, no expiry event)", () => {
    writeAuthStore({
      profiles: { "anthropic:default": { type: "api_key", provider: "anthropic", key: "k" } },
      usageStats: { "anthropic:default": { usageCooldownUntil: NOW - 1 } },
      operatorDisabled: { "anthropic:default": { setAt: NOW - 10_000, until: NOW - 1 } },
    });
    const lookup = collectModelAvailabilityAnnotations({ agentDir, now: NOW });
    expect(lookup("anthropic", "claude-opus-5")).toBeUndefined();
  });
});
