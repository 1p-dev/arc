import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../agents/auth-profiles/paths.js";
import {
  clearDiscoveredModelMetadata,
  setDiscoveredModelMetadata,
} from "../agents/providers/discovered-model-metadata.js";
import { isOperatorModelPin } from "../agents/routing/chosen-by.js";
import { recordRemovedAccounts } from "../agents/routing/removed-accounts.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../agents/routing/store.js";
import type { AvailabilityVerdict } from "../canon/availability-verdict.js";
import { curatedSuccessor } from "../catalog/curated-models.js";
import { loadSessionStore, saveSessionStore } from "../config/sessions/store.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { settleOffPathEntryWrites } from "./off-path-entry-writes.js";
import {
  previewSessionModelPin,
  type ReconcileSessionModelPinDeps,
  reconcileSessionModelPinDetailed,
} from "./reconcile-model-pin.js";

function makeEntry(overrides: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "sess-1",
    updatedAt: 1000,
    providerOverride: "anthropic",
    modelOverride: "claude-opus-5-6",
    ...overrides,
  } as SessionEntry;
}

function makeVerdict(overrides: Partial<AvailabilityVerdict>): AvailabilityVerdict {
  return {
    automatic: true,
    pickable: true,
    enabled: true,
    canBill: false,
    billingPhrase: "in_your_plan",
    reason: "ready",
    explanation: "Claude Opus 5.5 is ready for Chat.",
    readyProfiles: ["anthropic:default"],
    accounts: [{ profileId: "anthropic:default", status: "ready", canBill: false }],
    ...overrides,
  };
}

describe("reconcileSessionModelPin", () => {
  afterEach(() => {
    clearDiscoveredModelMetadata();
  });
  it("lazily applies migrated-model-pin redirects without scanning", () => {
    const entry = makeEntry({ providerOverride: "cliproxy", modelOverride: "claude-opus-5-6" });
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        resolveMigratedModelRef: (ref) =>
          ref === "cliproxy/claude-opus-5-6" ? "anthropic/claude-opus-5-6" : undefined,
        evaluate: () => makeVerdict({}),
      },
    });
    expect(result.migrated).toBe(true);
    expect(result.changed).toBe(true);
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-opus-5-6");
  });

  it("keeps operator pin when enabled (including Only when picked) and clears temporaryFallback on recovery", () => {
    const entry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-6-sol",
      temporaryFallback: {
        active: true,
        pinnedModel: "openai/gpt-6-sol",
        fallbackModel: "anthropic/claude-opus-5-5",
        reason: "cooldown_account_model",
        retryAt: 5000,
      },
      poolFenceNoticeSentKey: "told",
    });
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluate: (query) => {
          expect(query.caller).toBe("operator");
          return makeVerdict({
            automatic: false,
            pickable: true,
            enabled: true,
            reason: "only_when_picked_model",
            explanation: "GPT-6 Sol is set to only when picked for Chat.",
            readyProfiles: ["openai:api-key"],
          });
        },
      },
    });
    expect(result.repinned).toBe(false);
    expect(result.changed).toBe(true);
    expect(entry.providerOverride).toBe("openai");
    expect(entry.modelOverride).toBe("gpt-6-sol");
    expect(entry.temporaryFallback).toBeUndefined();
    expect(entry.poolFenceNoticeSentKey).toBeUndefined();
  });

  it("repins once lazily to active enabled default and emits repinNotice when pin is disabled", () => {
    const entry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6",
      authProfileOverride: "anthropic:default",
    });
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        now: () => 42_000,
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "disabled_model_for_kind",
            explanation: "Claude Opus 5.6 is switched off for Chat.",
            readyProfiles: [],
          }),
        resolveDefaultRoute: () => ({
          primary: { provider: "openai-codex", model: "gpt-6-sol" },
          fallbacks: [],
          source: "default",
        }),
      },
    });
    expect(result.repinned).toBe(true);
    expect(result.changed).toBe(true);
    expect(entry.providerOverride).toBe("openai-codex");
    expect(entry.modelOverride).toBe("gpt-6-sol");
    expect(entry.authProfileOverride).toBeUndefined();
    expect(entry.repinNotice).toEqual({
      oldModel: "anthropic/claude-opus-5-6",
      newModel: "openai-codex/gpt-6-sol",
      reason: "Claude Opus 5.6 is switched off for Chat.",
      at: 42_000,
    });
    expect(result.repinNotice).toEqual(entry.repinNotice);
  });

  it("keeps the pin intact and emits temporaryFallback when all accounts are cooling or unreachable", () => {
    const entry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6",
    });
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: true,
            reason: "cooldown_account_model",
            explanation: "Claude Opus 5.6 is temporarily cooling on its accounts.",
            retryAt: 99_000,
            readyProfiles: [],
          }),
        resolveDefaultRoute: () => ({
          primary: { provider: "openai-codex", model: "gpt-6-sol" },
          fallbacks: [],
          source: "default",
        }),
      },
    });
    expect(result.repinned).toBe(false);
    // Pin is NOT cleared or overwritten.
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-opus-5-6");
    expect(entry.repinNotice).toBeUndefined();
    expect(entry.temporaryFallback).toEqual({
      active: true,
      pinnedModel: "anthropic/claude-opus-5-6",
      fallbackModel: "openai-codex/gpt-6-sol",
      reason: "cooldown_account_model",
      retryAt: 99_000,
    });
    expect(result.temporaryFallback).toEqual(entry.temporaryFallback);
  });

  it.each([
    ["clears", "the operator's", undefined],
    ["keeps", "an agent's", "agent"],
    ["keeps", "a rule's", "rule"],
  ] as const)(
    "%s the fallback recorded for %s model while only an account that is only when picked is left",
    (does, _whose, by) => {
      const temporaryFallback = {
        active: true as const,
        pinnedModel: "anthropic/claude-opus-5-6",
        fallbackModel: "openai-codex/gpt-6-sol",
        reason: "cooldown_account_model" as const,
      };
      const entry = makeEntry({ temporaryFallback, ...(by ? { modelInitiatedBy: by } : {}) });
      const result = reconcileSessionModelPinDetailed({
        entry,
        cfg: {},
        deps: {
          // As the real check answers it: only the operator's own pick may use such an account.
          evaluate: (query) =>
            makeVerdict({
              automatic: false,
              reason: "only_when_picked_account",
              readyProfiles: query.caller === "operator" ? ["anthropic:kept"] : [],
            }),
        },
      });
      expect(entry.temporaryFallback).toEqual(does === "keeps" ? temporaryFallback : undefined);
      expect(result.repinned).toBe(false);
      expect(entry.modelOverride).toBe("claude-opus-5-6");
    },
  );

  it("never lets Antigravity hijack a direct Anthropic pin", () => {
    const entry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6",
    });
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluate: (query) => {
          expect(query.modelRef).toEqual({ provider: "anthropic", model: "claude-opus-5-6" });
          return makeVerdict({ readyProfiles: ["anthropic:direct", "anthropic:via:cliproxy:c1"] });
        },
      },
    });
    expect(result.repinned).toBe(false);
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-opus-5-6");
  });

  it("preserves defaultRoute.primaryProfileId on lazy repin and honours :via: authProfileOverride during evaluation", () => {
    const entry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-5",
      authProfileOverride: "openai:via:cliproxy:o1",
      authProfileOverrideSource: "user",
    });
    let observedAllowedProfileIds: readonly string[] | undefined;
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluate: (query) => {
          observedAllowedProfileIds = query.allowedProfileIds;
          return makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "disabled_account",
            explanation: "Account disabled",
            readyProfiles: [],
            accounts: [],
          });
        },
        resolveDefaultRoute: () => ({
          source: "default",
          primary: { provider: "anthropic", model: "claude-opus-5-5" },
          primaryProfileId: "anthropic:via:cliproxy:a1",
          fallbacks: [],
        }),
      },
    });
    expect(observedAllowedProfileIds).toEqual(["openai:via:cliproxy:o1"]);
    expect(result.repinned).toBe(true);
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-opus-5-5@anthropic:via:cliproxy:a1");
    expect(entry.modelAccountByArc).toBe(true);
  });

  it("repins once, with the notice, a pin on an account off in Arc (T-1206)", () => {
    const entry = makeEntry({
      providerOverride: "openai",
      modelOverride: "gpt-5",
      authProfileOverride: "openai:via:cliproxy:o1",
      authProfileOverrideSource: "user",
    });
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_used_in_arc",
            explanation: "OpenAI (o1) is not used in Arc. Turn it on in its account window.",
            readyProfiles: [],
            accounts: [],
          }),
        resolveDefaultRoute: () => ({
          source: "default",
          primary: { provider: "anthropic", model: "claude-opus-5-5" },
          fallbacks: [],
        }),
      },
    });
    expect(result.repinned).toBe(true);
    expect(result.repinNotice).toMatchObject({
      oldModel: "openai/gpt-5",
      newModel: "anthropic/claude-opus-5-5",
      reason: "OpenAI (o1) is not used in Arc. Turn it on in its account window.",
    });
    expect(entry.providerOverride).toBe("anthropic");
  });

  it("never redirects a router pin onto a dead :via: profile absent from auth-profiles.json", () => {
    const entry = makeEntry({ providerOverride: "cliproxy", modelOverride: "claude-haiku-5-5" });
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        resolveMigratedModelRef: (ref) =>
          ref === "cliproxy/claude-haiku-5-5" ? "anthropic/claude-haiku-5-5@anthropic:via:cliproxy:a1" : undefined,
        evaluateDeps: {
          store: {
            version: 1,
            profiles: {
              "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k" }, // secret-scan-ok
            },
          },
        },
        evaluate: (query) => {
          expect(query.modelRef).toEqual({ provider: "cliproxy", model: "claude-haiku-5-5" });
          return makeVerdict({
            readyProfiles: ["cliproxy:default"],
            accounts: [{ profileId: "cliproxy:default", status: "ready", canBill: false }],
          });
        },
      },
    });
    expect(result.migrated).toBe(false);
    expect(result.repinned).toBe(false);
    expect(entry.providerOverride).toBe("cliproxy");
    expect(entry.modelOverride).toBe("claude-haiku-5-5");
  });

  it("lazily repins a session already pinned to a removed :via: profile (not_connected) while keeping bare not_connected pins", () => {
    const deadViaEntry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-haiku-5-5@anthropic:via:cliproxy:a1",
    });
    const deadViaResult = reconcileSessionModelPinDetailed({
      entry: deadViaEntry,
      cfg: {},
      deps: {
        now: () => 50_000,
        evaluateDeps: {
          store: {
            version: 1,
            profiles: {
              "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k" }, // secret-scan-ok
            },
          },
        },
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_connected",
            explanation: "No connected account serves anthropic/claude-haiku-5-5.",
            readyProfiles: [],
            accounts: [],
          }),
        resolveDefaultRoute: () => ({
          source: "platform",
          primary: { provider: "cliproxy", model: "claude-sonnet-5-5" },
          fallbacks: [],
        }),
      },
    });
    expect(deadViaResult.repinned).toBe(true);
    expect(deadViaResult.changed).toBe(true);
    expect(deadViaEntry.providerOverride).toBe("cliproxy");
    expect(deadViaEntry.modelOverride).toBe("claude-sonnet-5-5");
    expect(deadViaEntry.repinNotice).toMatchObject({
      oldModel: "anthropic/claude-haiku-5-5",
      newModel: "cliproxy/claude-sonnet-5-5",
      at: 50_000,
    });

    // Non-:via: bare pin with `not_connected` (e.g. CLI backend or unseeded store) stays untouched.
    const bareEntry = makeEntry({ providerOverride: "claude-cli", modelOverride: "sonnet" });
    const bareResult = reconcileSessionModelPinDetailed({
      entry: bareEntry,
      cfg: {},
      deps: {
        evaluateDeps: {
          store: {
            version: 1,
            profiles: {
              "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k" }, // secret-scan-ok
            },
          },
        },
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_connected",
            explanation: "claude-cli is not connected.",
            readyProfiles: [],
            accounts: [],
          }),
        resolveDefaultRoute: () => ({
          source: "platform",
          primary: { provider: "cliproxy", model: "claude-sonnet-5-5" },
          fallbacks: [],
        }),
      },
    });
    expect(bareResult.repinned).toBe(false);
    expect(bareEntry.providerOverride).toBe("claude-cli");
    expect(bareEntry.modelOverride).toBe("sonnet");
  });

  it("keeps the pinned model when a connected routable provider still serves it, and falls back to default if only-when-picked", () => {
    setDiscoveredModelMetadata("cliproxy", "claude-haiku-5-5", {
      canonicalRef: "anthropic/claude-haiku-5-5",
    });

    const store = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key" as const, provider: "cliproxy", key: "k" }, // secret-scan-ok
      },
    };

    // Case 1: re-added client-key-only router serves claude-haiku-5-5 and is routable -> keeps Haiku (D-1201).
    const keptHaikuEntry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-haiku-5-5@anthropic:via:cliproxy:a1",
    });
    const keptResult = reconcileSessionModelPinDetailed({
      entry: keptHaikuEntry,
      cfg: {},
      deps: {
        now: () => 60_000,
        evaluateDeps: { store },
        evaluate: (query) => {
          if (query.modelRef.provider === "cliproxy" && query.modelRef.model === "claude-haiku-5-5") {
            return makeVerdict({
              automatic: true,
              enabled: true,
              readyProfiles: ["cliproxy:default"],
              accounts: [{ profileId: "cliproxy:default", status: "ready", canBill: false }],
            });
          }
          return makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_connected",
            explanation: "No connected account serves anthropic/claude-haiku-5-5.",
            readyProfiles: [],
            accounts: [],
          });
        },
        resolveDefaultRoute: () => ({
          source: "platform",
          primary: { provider: "cliproxy", model: "claude-sonnet-5-5" },
          fallbacks: [],
        }),
      },
    });
    expect(keptResult.repinned).toBe(true);
    expect(keptHaikuEntry.providerOverride).toBe("cliproxy");
    expect(keptHaikuEntry.modelOverride).toBe("claude-haiku-5-5");
    expect(keptHaikuEntry.repinNotice).toMatchObject({
      oldModel: "anthropic/claude-haiku-5-5",
      newModel: "cliproxy/claude-haiku-5-5",
      at: 60_000,
    });

    // Case 2: candidate serving claude-haiku-5-5 is only-when-picked (`automatic: false`) -> falls back to Default.
    const onlyPickedEntry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-haiku-5-5@anthropic:via:cliproxy:a1",
    });
    const fallbackResult = reconcileSessionModelPinDetailed({
      entry: onlyPickedEntry,
      cfg: {},
      deps: {
        now: () => 61_000,
        evaluateDeps: { store },
        evaluate: (query) => {
          if (query.modelRef.provider === "cliproxy" && query.modelRef.model === "claude-haiku-5-5") {
            return makeVerdict({
              automatic: false,
              pickable: true,
              enabled: true,
              reason: "only_when_picked_model",
              explanation: "Only when picked.",
              readyProfiles: ["cliproxy:default"],
              accounts: [{ profileId: "cliproxy:default", status: "ready", canBill: false }],
            });
          }
          return makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_connected",
            explanation: "No connected account serves anthropic/claude-haiku-5-5.",
            readyProfiles: [],
            accounts: [],
          });
        },
        resolveDefaultRoute: () => ({
          source: "platform",
          primary: { provider: "cliproxy", model: "claude-sonnet-5-5" },
          fallbacks: [],
        }),
      },
    });
    expect(fallbackResult.repinned).toBe(true);
    expect(onlyPickedEntry.providerOverride).toBe("cliproxy");
    expect(onlyPickedEntry.modelOverride).toBe("claude-sonnet-5-5");
    expect(onlyPickedEntry.repinNotice?.newModel).toBe("cliproxy/claude-sonnet-5-5");
  });

  it.each([
    { what: "may be used by itself", automatic: true, model: "claude-haiku-5-5" },
    { what: "is used only when picked", automatic: false, model: "claude-sonnet-5-5" },
  ])(
    "a pin whose router account is gone goes on as $model when the provider's other account $what",
    ({ automatic, model }) => {
      const other = "anthropic:work";
      const entry = makeEntry({ modelOverride: "claude-haiku-5-5@anthropic:via:cliproxy:a1" });
      const askedPools: Array<string | undefined> = [];
      const result = reconcileSessionModelPinDetailed({
        entry,
        cfg: {},
        poolId: "team",
        deps: {
          now: () => 70_000,
          evaluateDeps: {
            store: { version: 1, profiles: { [other]: { type: "api_key", provider: "anthropic", key: "k" } } }, // secret-scan-ok
          },
          evaluate: (query) => {
            askedPools.push(query.poolId);
            // The pin itself is asked with the accounts it may use, which are gone.
            return query.allowedProfileIds
              ? makeVerdict({
                  automatic: false,
                  pickable: false,
                  enabled: false,
                  reason: "not_connected",
                  explanation: "No connected account serves anthropic/claude-haiku-5-5.",
                  readyProfiles: [],
                  accounts: [],
                })
              : makeVerdict({
                  automatic,
                  readyProfiles: [other],
                  accounts: [{ profileId: other, status: "ready", canBill: false }],
                });
          },
          resolveDefaultRoute: () => ({
            source: "platform",
            primary: { provider: "anthropic", model: "claude-sonnet-5-5" },
            fallbacks: [],
          }),
        },
      });
      expect(result.repinned).toBe(true);
      expect(entry).toMatchObject({ providerOverride: "anthropic", modelOverride: model });
      expect(entry.repinNotice?.accountOnly).toBe(automatic ? true : undefined);
      expect(new Set(askedPools)).toEqual(new Set(["team"]));
    },
  );

  describe("a repin keeps who chose the pin", () => {
    // The same-model repin onto the router connection (Case 1 above): an automatic move, never a new pick.
    const routerStore = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key" as const, provider: "cliproxy", key: "k" }, // secret-scan-ok
      },
    };
    const repinDeps: ReconcileSessionModelPinDeps = {
      now: () => 60_000,
      evaluateDeps: { store: routerStore },
      evaluate: (query) =>
        query.modelRef.provider === "cliproxy" && query.modelRef.model === "claude-haiku-5-5"
          ? makeVerdict({
              readyProfiles: ["cliproxy:default"],
              accounts: [{ profileId: "cliproxy:default", status: "ready", canBill: false }],
            })
          : makeVerdict({
              automatic: false,
              pickable: false,
              enabled: false,
              reason: "not_connected",
              explanation: "No connected account serves anthropic/claude-haiku-5-5.",
              readyProfiles: [],
              accounts: [],
            }),
      resolveDefaultRoute: () => ({
        source: "platform",
        primary: { provider: "cliproxy", model: "claude-sonnet-5-5" },
        fallbacks: [],
      }),
    };

    const modelRule = { ruleId: "coding", when: [{ provider: "scope", value: "coding" }] };
    for (const by of [undefined, "auto", "agent", "rule", "promoted"] as const) {
      it(`keeps ${by ?? "the operator's (no stamp)"} on the repinned entry and the persisted row`, async () => {
        setDiscoveredModelMetadata("cliproxy", "claude-haiku-5-5", { canonicalRef: "anthropic/claude-haiku-5-5" });
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repin-keeps-stamp-"));
        closePlayerOneDb();
        setPlayerOneDbPathForTests(path.join(tmp, "1p.db"));
        try {
          const storePath = path.join(tmp, "sessions.json");
          const sessionKey = "agent:main:main";
          const stored = makeEntry({
            providerOverride: "anthropic",
            modelOverride: "claude-haiku-5-5@anthropic:via:cliproxy:a1",
            ...(by === "promoted"
              ? { modelPromotedFrom: "anthropic/claude-opus-5-5" }
              : by
                ? { modelInitiatedBy: by, ...(by === "rule" ? { modelRule } : {}) }
                : {}),
          });
          await saveSessionStore(storePath, { [sessionKey]: stored });
          const entry = { ...stored };

          const result = reconcileSessionModelPinDetailed({
            entry,
            cfg: {},
            storePath,
            sessionKey,
            deps: repinDeps,
          });
          await settleOffPathEntryWrites();

          expect(result.repinned).toBe(true);
          const persisted = loadSessionStore(storePath, "test")[sessionKey];
          for (const row of [entry, persisted]) {
            expect(row?.providerOverride).toBe("cliproxy");
            expect(row?.modelOverride).toBe("claude-haiku-5-5");
            expect(row?.modelInitiatedBy).toBe(by === "promoted" ? undefined : by);
            expect(row?.modelRule).toEqual(by === "rule" ? modelRule : undefined);
            expect(row?.modelPromotedFrom).toBe(by === "promoted" ? "anthropic/claude-opus-5-5" : undefined);
            // Only the operator's own pin may then use the router (model-selection, the walk): Auto's and an agent's
            // are refused there.
            expect(isOperatorModelPin(row)).toBe(by === undefined);
          }
        } finally {
          closePlayerOneDb();
          setPlayerOneDbPathForTests(null);
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      });
    }
  });
});

// Read from the catalogue, so a later move changes the map, not this file.
const OLD_OPUS = "claude-opus-5";
const NEW_OPUS = curatedSuccessor("anthropic", OLD_OPUS)!;

describe("reconcileSessionModelPinDetailed's supersededFrom", () => {
  it("names the pin as stored when it moved off a superseded model", () => {
    const entry = makeEntry({ modelOverride: OLD_OPUS });
    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: { evaluate: () => makeVerdict({}) },
    });
    expect(result.superseded).toBe(true);
    expect(result.supersededFrom).toBe(`anthropic/${OLD_OPUS}`);
    expect(entry.modelOverride).toBe(NEW_OPUS);
  });

  it("is absent when the pin is current", () => {
    const result = reconcileSessionModelPinDetailed({
      entry: makeEntry(),
      cfg: {},
      deps: { evaluate: () => makeVerdict({}) },
    });
    expect(result.superseded).toBe(false);
    expect(result).not.toHaveProperty("supersededFrom");
  });
});

describe("previewSessionModelPin", () => {
  const store = { version: 1, profiles: {} } as never;

  it("runs the superseded redirect on a copy and leaves the entry it was given alone", () => {
    const entry = makeEntry({ modelOverride: OLD_OPUS });
    const before = structuredClone(entry);
    const preview = previewSessionModelPin({ entry, deps: { evaluateDeps: { store } } });
    expect(preview).toMatchObject({
      model: `anthropic/${NEW_OPUS}`,
      supersededFrom: `anthropic/${OLD_OPUS}`,
    });
    expect(preview?.entry).not.toBe(entry);
    expect(entry).toEqual(before);
  });

  it("runs the migrated redirect first, as a turn does", () => {
    const entry = makeEntry({ providerOverride: "cliproxy", modelOverride: OLD_OPUS });
    const preview = previewSessionModelPin({
      entry,
      deps: {
        evaluateDeps: { store },
        resolveMigratedModelRef: (ref) => (ref === `cliproxy/${OLD_OPUS}` ? `anthropic/${OLD_OPUS}` : undefined),
      },
    });
    expect(preview).toMatchObject({
      model: `anthropic/${NEW_OPUS}`,
      migratedFrom: `cliproxy/${OLD_OPUS}`,
      supersededFrom: `anthropic/${OLD_OPUS}`,
    });
    expect(entry.providerOverride).toBe("cliproxy");
  });

  it("is undefined with no pin, and for a harness chat", () => {
    expect(previewSessionModelPin({ entry: makeEntry({ modelOverride: undefined }) })).toBeUndefined();
    expect(
      previewSessionModelPin({
        entry: makeEntry({ modelOverride: OLD_OPUS, acp: {} as SessionEntry["acp"] }),
      }),
    ).toBeUndefined();
  });
});

describe("reconcileSessionModelPin removed account gate", () => {
  let prevSingleStore: string | undefined;
  let tmpDir: string | undefined;

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  function setupRemoved(profileIds: string[]) {
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
    recheckAuthSingleStoreEnabled();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "reconcile-removed-"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    recordRemovedAccounts(profileIds, "operator", Date.UTC(2026, 11, 21));
  }

  it("does not lazily repin a chat pinned to a removed direct authProfileOverride when other provider accounts are off", () => {
    setupRemoved(["anthropic:removed-direct"]);
    const entry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6",
      authProfileOverride: "anthropic:removed-direct",
      authProfileOverrideSource: "user",
    });
    const store = {
      version: 1,
      profiles: { "anthropic:off": { type: "api_key", provider: "anthropic", key: "sk-off" } },
    } as never;

    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluateDeps: { store },
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_in_pool",
            explanation: "Other Anthropic accounts are outside the pool.",
            readyProfiles: [],
          }),
        resolveDefaultRoute: () => ({
          primary: { provider: "openai", model: "gpt-5.5" },
          fallbacks: [],
          source: "default",
        }),
      },
    });

    expect(result.repinned).toBe(false);
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-opus-5-6");
    expect(entry.authProfileOverride).toBe("anthropic:removed-direct");
    expect(entry.repinNotice).toBeUndefined();
  });

  it("does not lazily repin a chat pinned to model@<removed direct account> when other provider accounts are off", () => {
    setupRemoved(["anthropic:removed-direct"]);
    const entry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6@anthropic:removed-direct",
    });
    const store = {
      version: 1,
      profiles: { "anthropic:off": { type: "api_key", provider: "anthropic", key: "sk-off" } },
    } as never;

    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluateDeps: { store },
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "disabled_account",
            explanation: "Other Anthropic accounts are disabled.",
            readyProfiles: [],
          }),
        resolveDefaultRoute: () => ({
          primary: { provider: "openai", model: "gpt-5.5" },
          fallbacks: [],
          source: "default",
        }),
      },
    });

    expect(result.repinned).toBe(false);
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-opus-5-6@anthropic:removed-direct");
    expect(entry.repinNotice).toBeUndefined();
  });

  it("keeps a missing router (:via:) pin intact when a removal record exists", () => {
    setupRemoved(["anthropic:via:cliproxy:a2"]);
    const entry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-6@anthropic:via:cliproxy:a2",
    });
    const store = { version: 1, profiles: {} } as never;

    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluateDeps: { store },
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_connected",
            explanation: "No live accounts.",
            readyProfiles: [],
          }),
        resolveDefaultRoute: () => ({
          primary: { provider: "openai", model: "gpt-5.5" },
          fallbacks: [],
          source: "default",
        }),
      },
    });

    expect(result.repinned).toBe(false);
    expect(entry.providerOverride).toBe("anthropic");
    expect(entry.modelOverride).toBe("claude-opus-5-6@anthropic:via:cliproxy:a2");
    expect(entry.repinNotice).toBeUndefined();
  });

  it("control: lazily repins a missing router (:via:) pin when no removal record exists", () => {
    setupRemoved([]);
    const entry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5@anthropic:via:cliproxy:a2",
    });
    const store = { version: 1, profiles: {} } as never;

    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluateDeps: { store },
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_connected",
            explanation: "No live accounts.",
            readyProfiles: [],
          }),
        resolveDefaultRoute: () => ({
          primary: { provider: "openai", model: "gpt-5.5" },
          fallbacks: [],
          source: "default",
        }),
      },
    });

    expect(result.repinned).toBe(true);
    expect(entry.providerOverride).toBe("openai");
    expect(entry.modelOverride).toBe("gpt-5.5");
  });

  it("still lazily repins a missing direct pin when no removal record exists", () => {
    setupRemoved([]);
    const entry = makeEntry({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5@anthropic:missing-unrecorded",
    });
    const store = { version: 1, profiles: {} } as never;

    const result = reconcileSessionModelPinDetailed({
      entry,
      cfg: {},
      deps: {
        evaluateDeps: { store },
        evaluate: () =>
          makeVerdict({
            automatic: false,
            pickable: false,
            enabled: false,
            reason: "not_in_pool",
            explanation: "Outside pool.",
            readyProfiles: [],
          }),
        resolveDefaultRoute: () => ({
          primary: { provider: "openai", model: "gpt-5.5" },
          fallbacks: [],
          source: "default",
        }),
      },
    });

    expect(result.repinned).toBe(true);
    expect(entry.providerOverride).toBe("openai");
    expect(entry.modelOverride).toBe("gpt-5.5");
  });
});
