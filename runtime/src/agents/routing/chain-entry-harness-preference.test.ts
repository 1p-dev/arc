/**
 * Contract tests for optional harness preferences on routing list entries:
 * read, write, validate, preserve across every path, fail closed on bad input,
 * and what a turn on Arc reads of a list that also has entries for other harnesses.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHAIN_ENTRY_HARNESSES, splitTrailingThinkingLevel } from "../../canon/chain-entry.js";
import { curatedSuccessor } from "../../catalog/curated-models.js";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";
import {
  ChainEntrySchema,
  ModelRoutingSchema,
  SessionRoutingOverrideSchema,
} from "../../config/zod-schema.model-routing.js";
import { chainEntryProviderReader } from "../../gateway/harness-pool/providers.js";
import { chainEntryCandidate } from "../../gateway/harness-pool/session-profile.js";
import { routingProfilesHandlers } from "../../gateway/server-methods/routing-profiles.js";
import { routingHandlers } from "../../gateway/server-methods/routing.js";
import { resolveMigratedSessionModelPin } from "../../sessions/migrated-model-pin.js";
import {
  buildMigratedModelRefPlan,
  rewriteMigratedModelChain,
  rewriteMigratedModelEntry,
} from "../auth-profiles/migrate-saved-choices.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { retargetChain, retargetChainEntry, type RetargetIds } from "../providers/retarget/refs.js";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { normalizeChainEntries } from "../tools/routing-chain-entries.js";
import { withRouteAt } from "../tools/routing-chain-order.js";
import { diagnoseRoutingTable, hasRoutingDiagnosticErrors } from "./diagnostics.js";
import { buildMigratedRoutingTable } from "./migrate.js";
import { withRoutingProfile } from "./profile-writes.js";
import { resolveProfileEntryThinking } from "./profiles.js";
import { withoutEntriesNaming } from "./removed-account-entries.js";
import { flushRouterCaches, resolveRoute } from "./router.js";
import {
  activateRoute,
  closeRoutingStore,
  getRouteActivation,
  getSessionRoute,
  readRoutingTable,
  setModelSwitch,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "./store.js";
import { migrateSupersededRoutingChains, supersedeChain, supersedeChainEntry } from "./superseded.js";
import { commitRoutingTable } from "./table-commit.js";
import { providersNamedInWrittenChains } from "./written-providers.js";

const OLD_OPUS = "anthropic/claude-opus-5";
const NEW_OPUS = `anthropic/${curatedSuccessor("anthropic", "claude-opus-5")}`;
const FAKE_MODEL = "player-one-dev-fake/echo-32k";
const FAKE_MODEL_2 = "player-one-dev-fake/echo-64k";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function freshStores(opts?: { connectFakeProvider?: boolean }): { dir: string; routingDb: string } {
  const dir = makeTempDir("routing-entry-harness-");
  const routingDb = path.join(dir, "routing.db");
  setRoutingDbPathForTests(routingDb);
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  if (opts?.connectFakeProvider) {
    upsertProvider(
      { id: "player-one-dev-fake", type: "player-one-dev-fake", enabled: true, discovery: false },
      "operator",
    );
    for (const id of ["echo-32k", "echo-64k"]) {
      setModelSwitch("chat", `player-one-dev-fake/${id}`, "always");
    }
  }
  flushRouterCaches();
  return { dir, routingDb };
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("write-boundary validation and diagnostics", () => {
  it("accepts native arc, every canonical harness id, auto, and unchanged model-only entries", () => {
    expect(ChainEntrySchema.safeParse("anthropic/claude-opus-4-8").success).toBe(true);
    expect(ChainEntrySchema.safeParse("anthropic/claude-opus-4-8[high]").success).toBe(true);
    expect(ChainEntrySchema.safeParse("anthropic/claude-opus-4-8[harness=auto]").success).toBe(true);
    for (const harness of CHAIN_ENTRY_HARNESSES) {
      expect(ChainEntrySchema.safeParse(`anthropic/claude-opus-4-8[harness=${harness}]`).success).toBe(true);
      expect(ChainEntrySchema.safeParse(`anthropic/claude-opus-4-8@work[high,harness=${harness}]`).success).toBe(true);
    }
  });

  it("refuses unknown, empty, duplicate, unknown-key, and bare harness entries with a plain message", () => {
    const unknown = ChainEntrySchema.safeParse("anthropic/claude-opus-4-8[harness=bogus]");
    expect(unknown.success).toBe(false);
    if (!unknown.success) {
      expect(unknown.error.issues[0]?.message).toContain('"bogus"');
      expect(unknown.error.issues[0]?.message).toContain("arc");
      expect(unknown.error.issues[0]?.message).toContain("claude");
    }

    const empty = ChainEntrySchema.safeParse("anthropic/claude-opus-4-8[harness=]");
    expect(empty.success).toBe(false);
    if (!empty.success) {
      expect(empty.error.issues[0]?.message).toMatch(/empty/i);
    }

    const dup = ChainEntrySchema.safeParse("anthropic/claude-opus-4-8[harness=claude,harness=codex]");
    expect(dup.success).toBe(false);
    if (!dup.success) {
      expect(dup.error.issues[0]?.message).toMatch(/duplicate/i);
    }

    const unknownKey = ChainEntrySchema.safeParse("anthropic/claude-opus-4-8[run=claude]");
    expect(unknownKey.success).toBe(false);
    if (!unknownKey.success) {
      expect(unknownKey.error.issues[0]?.message).toContain("run=claude");
    }

    const bareHarness = ChainEntrySchema.safeParse("[harness=claude]");
    expect(bareHarness.success).toBe(false);
    if (!bareHarness.success) {
      expect(bareHarness.error.issues[0]?.message).toMatch(/needs a model in front of it/i);
    }

    const doubleBracket = ChainEntrySchema.safeParse("anthropic/claude-opus-4-8[high][harness=claude]");
    expect(doubleBracket.success).toBe(false);
    if (!doubleBracket.success) {
      expect(doubleBracket.error.issues[0]?.message).toMatch(/one trailing bracket/i);
    }

    // Table commit and session override schemas enforce the exact same boundary.
    freshStores();
    const committed = commitRoutingTable({
      lists: { bad: { models: ["anthropic/claude-opus-4-8[high,harness=bogus]"] } },
    });
    expect(committed.ok).toBe(false);
    if (!committed.ok && committed.reason === "invalid") {
      expect(committed.message).toContain("bogus");
      expect(committed.message).toContain("is not a known harness");
    }

    const sessionBad = SessionRoutingOverrideSchema.safeParse({
      models: ["anthropic/claude-opus-4-8[harness=bogus]"],
    });
    expect(sessionBad.success).toBe(false);
  });

  it("reports stored malformed harness entries in diagnoseRoutingTable and stays clean on valid entries", () => {
    const badTable: ModelRoutingConfig = {
      lists: { broken: { models: ["anthropic/claude-opus-4-8[harness=bogus]"] } },
      rules: [
        {
          id: "r-bad",
          when: [{ provider: "agent", value: "a" }],
          use: { models: ["anthropic/claude-opus-4-8[high,harness=]"] },
        },
      ],
      default: { models: ["anthropic/claude-opus-4-8[foo=bar]"] },
    };
    const diags = diagnoseRoutingTable(badTable);
    expect(hasRoutingDiagnosticErrors(diags)).toBe(true);
    const entryErrors = diags.filter((d) => d.code === "invalid_chain_entry");
    expect(entryErrors).toHaveLength(3);
    expect(entryErrors.map((d) => d.message).join("\n")).toContain('"bogus"');

    const goodTable: ModelRoutingConfig = {
      lists: {
        coding: {
          models: [
            "anthropic/claude-opus-4-8[high,harness=claude]",
            "anthropic/claude-opus-4-8[high,harness=arc]",
            "openai/gpt-5.5@work[medium]",
          ],
        },
      },
      default: { list: "coding" },
    };
    expect(diagnoseRoutingTable(goodTable).filter((d) => d.code === "invalid_chain_entry")).toEqual([]);
  });
});

describe("round-trip preservation across edit, reorder, tool, gateway, backup/restore, and migrations", () => {
  it("preserves harness preferences, old entries byte-for-byte, and repeated models on two harnesses through commit, edit, reorder, session, and activation", async () => {
    freshStores();
    const initial: ModelRoutingConfig = {
      lists: {
        mixed: {
          label: "Mixed",
          models: [
            "anthropic/claude-opus-4-8",
            "anthropic/claude-opus-4-8@work[high,harness=claude]",
            "anthropic/claude-opus-4-8@work[medium,harness=arc]",
            "google-antigravity/gemini-3-pro@google-antigravity:via:cliproxy:a8[high,harness=antigravity]",
          ],
        },
      },
      rules: [
        {
          id: "coder",
          when: [{ provider: "agent", value: "coder" }],
          use: {
            models: [
              "anthropic/claude-opus-4-8@work[high,harness=claude]",
              "anthropic/claude-opus-4-8@work[high,harness=arc]",
            ],
          },
        },
      ],
      default: { models: ["openai/gpt-5.5[low]", "openai/gpt-5.5[low,harness=codex]"] },
    };

    const committed = commitRoutingTable(initial);
    expect(committed.ok).toBe(true);
    expect(readRoutingTable().lists?.mixed?.models).toEqual(initial.lists?.mixed?.models);
    expect(readRoutingTable().rules?.[0]?.use).toEqual(initial.rules?.[0]?.use);
    expect(readRoutingTable().default).toEqual(initial.default);

    // Reorder entries (swap the two harnesses for the same model) and save again.
    const reorderedModels = [
      "anthropic/claude-opus-4-8@work[high,harness=arc]",
      "anthropic/claude-opus-4-8@work[high,harness=claude]",
    ];
    const edited = withRouteAt(readRoutingTable(), "rule:coder", { models: reorderedModels });
    expect(commitRoutingTable(edited).ok).toBe(true);
    expect(readRoutingTable().rules?.[0]?.use).toEqual({ models: reorderedModels });

    // Per-chat route and scoped activation round-trip.
    const chatChain = {
      models: [
        "anthropic/claude-opus-4-8@work[high,harness=claude]",
        "anthropic/claude-opus-4-8@work[low,harness=arc]",
      ],
    };
    expect(SessionRoutingOverrideSchema.safeParse(chatChain).success).toBe(true);
    await setSessionRoute("agent:main:chat-harness", chatChain, "operator");
    expect(getSessionRoute("agent:main:chat-harness")).toEqual(chatChain);

    activateRoute({
      sessionKey: "agent:main:chat-harness",
      use: chatChain,
      owner: "voice",
      ttlMs: 60_000,
    });
    expect(getRouteActivation("agent:main:chat-harness")?.use).toEqual(chatChain);
  });

  it("preserves harness preferences and rejects bad harnesses through gateway routing and routing.profiles methods", async () => {
    freshStores();
    const callHandler = async (
      handler: (args: {
        params: Record<string, unknown>;
        respond: (ok: boolean, payload?: unknown, error?: unknown) => void;
        req: { type: "req"; id: string; method: string; params?: Record<string, unknown> };
        client: null;
        isWebchatConnect: () => boolean;
        context: Record<string, never>;
      }) => Promise<void> | void,
      method: string,
      params: Record<string, unknown>,
    ) => {
      let result: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
      await handler({
        params,
        respond: (ok, payload, error) => {
          result = { ok, payload, error };
        },
        req: { type: "req", id: "req-1", method, params },
        client: null,
        isWebchatConnect: () => false,
        context: {},
      });
      return result!;
    };

    const models = [
      "anthropic/claude-opus-4-8",
      "anthropic/claude-opus-4-8@work[high,harness=claude]",
      "anthropic/claude-opus-4-8@work[medium,harness=arc]",
    ];

    const setRes = await callHandler(routingHandlers["routing.set"] as never, "routing.set", {
      table: {
        lists: { main: { label: "Main", models } },
        rules: [{ id: "r1", when: [{ provider: "agent", value: "a" }], use: { list: "main" } }],
      },
    });
    expect(setRes.ok).toBe(true);

    const getRes = await callHandler(routingHandlers["routing.get"] as never, "routing.get", {});
    expect(getRes.ok).toBe(true);
    expect((getRes.payload as { table: ModelRoutingConfig }).table.lists?.main?.models).toEqual(models);

    const badSet = await callHandler(routingHandlers["routing.set"] as never, "routing.set", {
      table: { lists: { bad: { models: ["anthropic/claude-opus-4-8[harness=bogus]"] } } },
    });
    expect(badSet.ok).toBe(false);
    expect((badSet.error as { message?: string })?.message).toContain("bogus");

    const sessionSet = await callHandler(routingHandlers["routing.session.set"] as never, "routing.session.set", {
      sessionKey: "agent:main:gw-chat",
      use: { models },
    });
    expect(sessionSet.ok).toBe(true);
    const sessionGet = await callHandler(routingHandlers["routing.session.get"] as never, "routing.session.get", {
      sessionKey: "agent:main:gw-chat",
    });
    expect(sessionGet.ok).toBe(true);
    expect((sessionGet.payload as { use: unknown }).use).toEqual({ models });

    const sessionBad = await callHandler(routingHandlers["routing.session.set"] as never, "routing.session.set", {
      sessionKey: "agent:main:gw-chat",
      use: { models: ["anthropic/claude-opus-4-8[harness=bogus]"] },
    });
    expect(sessionBad.ok).toBe(false);

    const profSet = await callHandler(
      routingProfilesHandlers["routing.profiles.set"] as never,
      "routing.profiles.set",
      {
        id: "gw-prof",
        label: "GW Profile",
        models: ["anthropic/claude-opus-4-8[HARNESS=CLAUDE, high]", "anthropic/claude-opus-4-8[high,harness=arc]"],
      },
    );
    expect(profSet.ok).toBe(true);
    expect((profSet.payload as { profile: { models: string[] } }).profile.models).toEqual([
      "anthropic/claude-opus-4-8[high,harness=claude]",
      "anthropic/claude-opus-4-8[high,harness=arc]",
    ]);

    const profBad = await callHandler(
      routingProfilesHandlers["routing.profiles.set"] as never,
      "routing.profiles.set",
      {
        id: "gw-prof",
        models: ["anthropic/claude-opus-4-8[harness=bogus]"],
      },
    );
    expect(profBad.ok).toBe(false);
  });

  it("survives backup export and restore (SQLite snapshot copy) byte-for-byte", async () => {
    const { routingDb } = freshStores();
    const expectedList = [
      "anthropic/claude-opus-4-8",
      "anthropic/claude-opus-4-8@work[high,harness=claude]",
      "anthropic/claude-opus-4-8@work[low,harness=arc]",
      "google-antigravity/gemini-3-pro@google-antigravity:via:cliproxy:a8[harness=antigravity]",
    ];
    expect(
      commitRoutingTable({
        lists: { snap: { label: "Snap", models: expectedList } },
        default: { models: expectedList },
      }).ok,
    ).toBe(true);
    await setSessionRoute("agent:main:snap-chat", { models: expectedList }, "operator");

    // Simulate backup export snapshot + restore to a new state directory.
    closeRoutingStore();
    const restoredDir = makeTempDir("routing-entry-harness-restored-");
    const restoredDb = path.join(restoredDir, "routing.db");
    fs.copyFileSync(routingDb, restoredDb);
    setRoutingDbPathForTests(restoredDb);
    flushRouterCaches();

    const restored = readRoutingTable();
    expect(restored.lists?.snap?.models).toEqual(expectedList);
    expect(restored.default).toEqual({ models: expectedList });
    expect(getSessionRoute("agent:main:snap-chat")).toEqual({ models: expectedList });
  });

  it("normalizes tool chain entries through the owner, preserving valid harnesses and leaving invalid ones for validation refusal", () => {
    expect(
      normalizeChainEntries([
        "anthropic/claude-opus-4-8",
        "anthropic/claude-opus-4-8[HIGH, HARNESS=CLAUDE]",
        "anthropic/claude-opus-4-8@work[harness=ARC, medium]",
        "anthropic/claude-opus-4-8[default,harness=auto]",
        "anthropic/claude-opus-4-8[harness=bogus]",
      ]),
    ).toEqual([
      "anthropic/claude-opus-4-8",
      "anthropic/claude-opus-4-8[high,harness=claude]",
      "anthropic/claude-opus-4-8@work[medium,harness=arc]",
      "anthropic/claude-opus-4-8",
      "anthropic/claude-opus-4-8[harness=bogus]",
    ]);
  });

  it("preserves harness preferences and dedupes equivalent spellings in profile writes", () => {
    const res = withRoutingProfile(
      {},
      {
        id: "team-code",
        label: "Team code",
        models: [
          "anthropic/claude-opus-4-8@work[HARNESS=CLAUDE, high]",
          "anthropic/claude-opus-4-8@work[high,harness=claude]",
          "anthropic/claude-opus-4-8@work[high,harness=arc]",
          "anthropic/claude-opus-4-8[harness=auto]",
          "anthropic/claude-opus-4-8",
        ],
      },
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.table.lists?.["team-code"]?.models).toEqual([
        "anthropic/claude-opus-4-8@work[high,harness=claude]",
        "anthropic/claude-opus-4-8@work[high,harness=arc]",
        "anthropic/claude-opus-4-8",
      ]);
      expect(ModelRoutingSchema.safeParse(res.table).success).toBe(true);
    }

    const bad = withRoutingProfile({}, { id: "team-code", models: ["anthropic/claude-opus-4-8[harness=bogus]"] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.message).toContain('"bogus"');
    }
  });

  it("preserves harness preferences through legacy migration, superseded rewrite, retarget, saved-choices migration, migrated pin, and removed-account cleanup", async () => {
    // Legacy config migration
    const migrated = buildMigratedRoutingTable({
      agents: {
        defaults: {
          model: {
            primary: "anthropic/claude-opus-4-8[high,harness=claude]",
            fallbacks: ["anthropic/claude-opus-4-8[high,harness=arc]"],
          },
        },
      },
    });
    expect(migrated.lists?.main?.models).toEqual([
      "anthropic/claude-opus-4-8[high,harness=claude]",
      "anthropic/claude-opus-4-8[high,harness=arc]",
    ]);

    // Superseded model rewrite keeps harness and keeps repeated model on two harnesses
    expect(supersedeChainEntry(`${OLD_OPUS}@work[high,harness=claude]`)).toBe(`${NEW_OPUS}@work[high,harness=claude]`);
    expect(supersedeChainEntry(`${OLD_OPUS}[harness=bogus]`)).toBeUndefined();
    expect(
      supersedeChain([
        `${OLD_OPUS}@work[high,harness=claude]`,
        `${OLD_OPUS}@work[low,harness=arc]`,
        `${NEW_OPUS}@work[medium,harness=claude]`,
      ]),
    ).toEqual([`${NEW_OPUS}@work[high,harness=claude]`, `${NEW_OPUS}@work[low,harness=arc]`]);

    freshStores();
    writeRoutingTable({
      lists: {
        s: {
          models: [`${OLD_OPUS}[high,harness=claude]`, `${OLD_OPUS}[low,harness=arc]`],
        },
      },
    });
    expect(await migrateSupersededRoutingChains()).toBe(1);
    expect(readRoutingTable().lists?.s?.models).toEqual([
      `${NEW_OPUS}[high,harness=claude]`,
      `${NEW_OPUS}[low,harness=arc]`,
    ]);

    // Retarget keeps harness and repeated models on different harnesses
    const ids: RetargetIds = {
      from: "1p-provider",
      to: "player-one-provider",
      targetProfiles: ["player-one-provider:default"],
    };
    expect(retargetChainEntry(ids, "1p-provider/claude-opus-5-5[high,harness=claude]")).toBe(
      "player-one-provider/claude-opus-5-5[high,harness=claude]",
    );
    expect(retargetChainEntry(ids, "1p-provider/claude-opus-5-5[harness=bogus]")).toBeUndefined();
    expect(
      retargetChain(ids, [
        "player-one-provider/m[high,harness=claude]",
        "1p-provider/m[low,harness=claude]",
        "1p-provider/m[low,harness=arc]",
      ]),
    ).toEqual(["player-one-provider/m[high,harness=claude]", "player-one-provider/m[low,harness=arc]"]);

    // Virtual-account saved-choices migration keeps harness and repeated model on two harnesses
    const virtualStore: AuthProfileStore = {
      version: 1,
      profiles: {
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { source: "vault", provider: "player-one", id: "item-cliproxy-client" },
          accountKind: "subscription",
          servedModels: ["claude-opus-4-8"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "a1",
            label: "CLIProxyAPI",
          },
        },
      },
    };
    const plan = buildMigratedModelRefPlan({
      store: virtualStore,
      defaultPoolAccountOrder: ["anthropic:via:cliproxy:a1"],
    });
    const profileMap = new Map<string, string>();
    expect(rewriteMigratedModelEntry("cliproxy/claude-opus-4-8[high,harness=claude]", plan, profileMap)).toEqual([
      "anthropic/claude-opus-4-8@anthropic:via:cliproxy:a1[high,harness=claude]",
    ]);
    expect(rewriteMigratedModelEntry("cliproxy/claude-opus-4-8[harness=bogus]", plan, profileMap)).toBeUndefined();
    expect(
      rewriteMigratedModelChain(
        ["cliproxy/claude-opus-4-8[high,harness=claude]", "cliproxy/claude-opus-4-8[medium,harness=arc]"],
        plan,
        profileMap,
      ),
    ).toEqual([
      "anthropic/claude-opus-4-8@anthropic:via:cliproxy:a1[high,harness=claude]",
      "anthropic/claude-opus-4-8@anthropic:via:cliproxy:a1[medium,harness=arc]",
    ]);

    // Migrated session model pin preserves harness
    const pinMoved = resolveMigratedSessionModelPin(
      {
        modelOverride: "cliproxy/claude-opus-4-8[high,harness=claude]",
      },
      (oldRef) =>
        oldRef === "cliproxy/claude-opus-4-8" ? "anthropic/claude-opus-4-8@anthropic:via:cliproxy:a1" : undefined,
      () => undefined,
      () => true,
    );
    expect(pinMoved?.afterModel).toBe("anthropic/claude-opus-4-8@anthropic:via:cliproxy:a1[high,harness=claude]");
    expect(
      resolveMigratedSessionModelPin(
        { modelOverride: "cliproxy/claude-opus-4-8[harness=bogus]" },
        () => "anthropic/claude-opus-4-8@anthropic:via:cliproxy:a1",
        () => undefined,
        () => true,
      ),
    ).toBeUndefined();

    // Removed-account cleanup preserves surviving entries' harness preferences
    expect(
      withoutEntriesNaming(
        [
          "anthropic/claude-opus-4-8@dead[high,harness=claude]",
          "anthropic/claude-opus-4-8@live[high,harness=claude]",
          "anthropic/claude-opus-4-8@live[medium,harness=arc]",
        ],
        new Set(["dead"]),
      ),
    ).toEqual([
      "anthropic/claude-opus-4-8@live[high,harness=claude]",
      "anthropic/claude-opus-4-8@live[medium,harness=arc]",
    ]);

    // written-providers reads through owner and ignores malformed entries fail-closed
    expect(
      providersNamedInWrittenChains({
        lists: {
          a: {
            models: [
              "anthropic/claude-opus-4-8[high,harness=claude]",
              "openai/gpt-5.5[harness=bogus]",
              "google/gemini-3-pro[harness=arc]",
            ],
          },
        },
      }),
    ).toEqual(new Set(["anthropic", "google"]));
  });
});

describe("fail-closed on read and zero routing behavior change", () => {
  it("router drops stored entries with an unknown or malformed harness as unparseable and never treats them as Auto", () => {
    freshStores({ connectFakeProvider: true });
    // Bypass write validation to simulate a corrupt or hand-edited row in SQLite.
    writeRoutingTable({
      rules: [
        {
          id: "corrupt-harness",
          when: [{ provider: "agent", value: "bad-agent" }],
          use: {
            models: [
              `${FAKE_MODEL}[harness=bogus]`,
              `${FAKE_MODEL}[high,harness=]`,
              `${FAKE_MODEL}[harness=claude,harness=codex]`,
              `${FAKE_MODEL}[foo=bar]`,
              FAKE_MODEL_2,
            ],
          },
        },
      ],
    });
    flushRouterCaches();

    const route = resolveRoute({ cfg: {}, context: { agentId: "bad-agent" } });
    expect(route.source).toBe("rule");
    expect(route.primary).toEqual({ provider: "player-one-dev-fake", model: "echo-64k" });
    expect(route.fallbacks).toEqual([]);
    expect(route.dropped).toEqual([
      { ref: `${FAKE_MODEL}[harness=bogus]`, reason: "unparseable", wasPrimary: true },
      { ref: `${FAKE_MODEL}[high,harness=]`, reason: "unparseable" },
      { ref: `${FAKE_MODEL}[harness=claude,harness=codex]`, reason: "unparseable" },
      { ref: `${FAKE_MODEL}[foo=bar]`, reason: "unparseable" },
    ]);

    // When a rule holds ONLY a bad-harness entry, the router drops it and never routes its model.
    writeRoutingTable({
      rules: [
        {
          id: "solo-corrupt",
          when: [{ provider: "agent", value: "solo-bad" }],
          use: { models: [`${FAKE_MODEL}[harness=bogus]`] },
        },
      ],
    });
    flushRouterCaches();
    const soloRoute = resolveRoute({ cfg: {}, context: { agentId: "solo-bad" } });
    expect(soloRoute.matchedRuleId).not.toBe("solo-corrupt");
    expect(soloRoute.dropped).toEqual([
      { ref: `${FAKE_MODEL}[harness=bogus]`, reason: "unparseable", wasPrimary: true },
    ]);

    // Harness-pool and profile readers also fail closed on malformed harness entries.
    expect(chainEntryProviderReader({})(`${FAKE_MODEL}[harness=bogus]`)).toBeUndefined();
    expect(chainEntryCandidate(`${FAKE_MODEL}[harness=bogus]`)).toBeUndefined();
    expect(chainEntryCandidate(`${FAKE_MODEL}[high,harness=claude]`)).toEqual({
      provider: "player-one-dev-fake",
      id: "echo-32k",
      thinking: "high",
    });
    expect(
      resolveProfileEntryThinking("custom", FAKE_MODEL, {
        table: { lists: { custom: { models: [`${FAKE_MODEL}[high,harness=bogus]`] } } },
      }),
    ).toEqual({ hasChain: true });
    expect(
      resolveProfileEntryThinking("custom", FAKE_MODEL, {
        table: { lists: { custom: { models: [`${FAKE_MODEL}[high,harness=claude]`] } } },
      }),
    ).toEqual({ hasChain: true, thinking: "high" });
  });

  it("preserves identical model/pool/account/effort while keeping repeated models on distinct harnesses in compileChain", () => {
    freshStores({ connectFakeProvider: true });
    writeRoutingTable({
      lists: {
        plain: { models: [`${FAKE_MODEL}@player-one-dev-fake:work[high]`, `${FAKE_MODEL_2}[low]`] },
        withHarness: {
          models: [
            `${FAKE_MODEL}@player-one-dev-fake:work[high,harness=claude]`,
            `${FAKE_MODEL}@player-one-dev-fake:work[high,harness=arc]`,
            `${FAKE_MODEL_2}[low,harness=codex]`,
          ],
        },
      },
      rules: [
        { id: "r-plain", when: [{ provider: "agent", value: "a-plain" }], use: { list: "plain" } },
        { id: "r-harness", when: [{ provider: "agent", value: "a-harness" }], use: { list: "withHarness" } },
      ],
    });
    flushRouterCaches();

    const plainRoute = resolveRoute({ cfg: {}, context: { agentId: "a-plain" } });
    // A harness's own scope reads every entry; a turn on Arc leaves some out (below).
    const harnessRoute = resolveRoute({ cfg: {}, context: { agentId: "a-harness", scope: "harness:claude" } });

    expect(plainRoute.source).toBe("rule");
    expect(harnessRoute.source).toBe("rule");
    expect(harnessRoute.primary).toEqual(plainRoute.primary);
    expect(harnessRoute.fallbacks).toEqual([`${FAKE_MODEL}@player-one-dev-fake:work`, FAKE_MODEL_2]);
    expect(harnessRoute.primaryHarness).toBe("claude");
    expect(harnessRoute.entryHarnesses).toEqual(["claude", "arc", "codex"]);
    expect(harnessRoute.thinking).toEqual(plainRoute.thinking);
    expect(harnessRoute.primaryProfileId).toBe("player-one-dev-fake:work");
    expect(harnessRoute.primaryProfileId).toEqual(plainRoute.primaryProfileId);
    expect(harnessRoute.poolId).toEqual(plainRoute.poolId);
    expect(harnessRoute.poolSource).toEqual(plainRoute.poolSource);
    expect(harnessRoute.dropped).toEqual(plainRoute.dropped);
  });

  it("preserves variant-bracket model names like provider/model[1m][high] through parse, validation, format, and routing", () => {
    freshStores({ connectFakeProvider: true });
    const variantModel = "player-one-dev-fake/echo-32k[1m]";
    setModelSwitch("chat", variantModel, "always");

    expect(ChainEntrySchema.safeParse(`${variantModel}[high]`).success).toBe(true);
    expect(ChainEntrySchema.safeParse(`${variantModel}[high,harness=claude]`).success).toBe(true);

    const committed = commitRoutingTable({
      rules: [
        {
          id: "variant-plain",
          when: [{ provider: "agent", value: "a-variant-plain" }],
          use: { models: [`${variantModel}[high]`] },
        },
        {
          id: "variant-harness",
          when: [{ provider: "agent", value: "a-variant-harness" }],
          use: { models: [`${variantModel}[high,harness=claude]`] },
        },
      ],
    });
    expect(committed.ok).toBe(true);
    flushRouterCaches();

    const plainRoute = resolveRoute({ cfg: {}, context: { agentId: "a-variant-plain" } });
    const harnessRoute = resolveRoute({ cfg: {}, context: { agentId: "a-variant-harness" } });
    expect(plainRoute.source).toBe("rule");
    expect(plainRoute.primary).toEqual({ provider: "player-one-dev-fake", model: "echo-32k[1m]" });
    expect(plainRoute.thinking).toEqual({ [variantModel]: "high" });
    expect(harnessRoute.source).toBe("rule");
    expect(harnessRoute.primary).toEqual(plainRoute.primary);
    expect(harnessRoute.thinking).toEqual(plainRoute.thinking);
  });

  it("preserves per-entry harness preferences and keeps repeated models on different harnesses distinct in compileChain", () => {
    freshStores({ connectFakeProvider: true });
    const parsedClaude = splitTrailingThinkingLevel(`${FAKE_MODEL}[high,harness=claude]`);
    const parsedAntigravity = splitTrailingThinkingLevel(`${FAKE_MODEL}[high,harness=antigravity]`);
    expect(parsedClaude.harness).toBe("claude");
    expect(parsedAntigravity.harness).toBe("antigravity");

    writeRoutingTable({
      rules: [
        {
          id: "pref-claude",
          when: [{ provider: "agent", value: "agent-claude" }],
          use: { models: [`${FAKE_MODEL}[high,harness=claude]`] },
        },
        {
          id: "pref-antigravity",
          when: [{ provider: "agent", value: "agent-antigravity" }],
          use: { models: [`${FAKE_MODEL}[high,harness=antigravity]`] },
        },
        {
          id: "pref-auto",
          when: [{ provider: "agent", value: "agent-auto" }],
          use: { models: [`${FAKE_MODEL}[high]`] },
        },
        {
          id: "pref-both",
          when: [{ provider: "agent", value: "agent-both" }],
          use: {
            models: [`${FAKE_MODEL}[high,harness=claude]`, `${FAKE_MODEL}[medium,harness=codex]`],
          },
        },
      ],
    });
    flushRouterCaches();

    const claudeRoute = resolveRoute({ cfg: {}, context: { agentId: "agent-claude" } });
    const antigravityRoute = resolveRoute({ cfg: {}, context: { agentId: "agent-antigravity" } });
    const autoRoute = resolveRoute({ cfg: {}, context: { agentId: "agent-auto" } });
    const bothRoute = resolveRoute({ cfg: {}, context: { agentId: "agent-both" } });

    expect(autoRoute.source).toBe("rule");
    expect(autoRoute.primaryHarness).toBeUndefined();
    expect(autoRoute.entryHarnesses).toBeUndefined();

    expect(claudeRoute.source).toBe("rule");
    expect(claudeRoute.primary).toEqual(autoRoute.primary);
    expect(claudeRoute.primaryHarness).toBe("claude");
    expect(claudeRoute.entryHarnesses).toEqual(["claude"]);

    expect(antigravityRoute.source).toBe("rule");
    expect(antigravityRoute.primary).toEqual(autoRoute.primary);
    expect(antigravityRoute.primaryHarness).toBe("antigravity");
    expect(antigravityRoute.entryHarnesses).toEqual(["antigravity"]);

    expect(bothRoute.source).toBe("rule");
    expect(bothRoute.primary).toEqual({ provider: "player-one-dev-fake", model: "echo-32k" });
    expect(bothRoute.fallbacks).toEqual([FAKE_MODEL]);
    expect(bothRoute.primaryHarness).toBe("claude");
    expect(bothRoute.entryHarnesses).toEqual(["claude", "codex"]);
  });
});

describe("a turn on Arc and entries written for another harness", () => {
  const WORK = "player-one-dev-fake:work";
  const route = (models: string[], scope?: string) => {
    writeRoutingTable({ rules: [{ id: "r", when: [{ provider: "agent", value: "a" }], use: { models } }] });
    flushRouterCaches();
    return resolveRoute({ cfg: {}, context: { agentId: "a", ...(scope ? { scope } : {}) } });
  };

  it.each([
    ["one for Arc", `${FAKE_MODEL_2}[low,harness=arc]`],
    ["one with no harness", `${FAKE_MODEL_2}[low]`],
  ])("leaves them out, with their account and effort, when the rule also has %s", (_what, own) => {
    freshStores({ connectFakeProvider: true });
    const onArc = route([`${FAKE_MODEL}@${WORK}[high,harness=claude]`, own, `${FAKE_MODEL}[harness=codex]`]);

    expect(onArc).toMatchObject({
      source: "rule",
      primary: { provider: "player-one-dev-fake", model: "echo-64k" },
      fallbacks: [],
      thinking: { [FAKE_MODEL_2]: "low" },
    });
    expect(onArc.primaryProfileId).toBeUndefined();
    expect(onArc.dropped).toBeUndefined();
  });

  it("reads every entry of the rule that still settles where a new chat runs, and of no other", () => {
    freshStores({ connectFakeProvider: true });
    const models = [`${FAKE_MODEL}[harness=claude]`, FAKE_MODEL_2];
    const use = { auto: true as const, models };
    const rule = (id: string) => ({ id, when: [{ provider: "agent", value: id }], use });
    writeRoutingTable({ rules: [rule("open"), rule("other")] });
    flushRouterCaches();
    const ofAgent = (agentId: string) => resolveRoute({ cfg: {}, context: { agentId, placeOpenRuleId: "open" } });

    expect(ofAgent("open").primary).toEqual({ provider: "player-one-dev-fake", model: "echo-32k" });
    expect(ofAgent("open").autoPick?.models).toEqual([FAKE_MODEL, FAKE_MODEL_2]);
    expect(ofAgent("other").autoPick?.models).toEqual([FAKE_MODEL_2]);
    // The next turn on Arc asks without it.
    expect(resolveRoute({ cfg: {}, context: { agentId: "open" } }).autoPick?.models).toEqual([FAKE_MODEL_2]);
  });

  it("reads a rule written for other harnesses alone as it is", () => {
    freshStores({ connectFakeProvider: true });
    const onArc = route([`${FAKE_MODEL}[harness=claude]`, `${FAKE_MODEL_2}[harness=codex]`]);

    expect(onArc.primary).toEqual({ provider: "player-one-dev-fake", model: "echo-32k" });
    expect(onArc.fallbacks).toEqual([FAKE_MODEL_2]);
  });

  it("leaves every entry to a harness's own scope", () => {
    freshStores({ connectFakeProvider: true });
    const onClaude = route([`${FAKE_MODEL}[harness=claude]`, FAKE_MODEL_2], "harness:claude");

    expect(onClaude.primaryHarness).toBe("claude");
    expect(onClaude.fallbacks).toEqual([FAKE_MODEL_2]);
  });

  it("holds for a named list, the default, one chat's own route and an activation", async () => {
    freshStores({ connectFakeProvider: true });
    const models = [`${FAKE_MODEL}[harness=claude]`, FAKE_MODEL_2];
    writeRoutingTable({
      lists: { shared: { models } },
      rules: [{ id: "r-list", when: [{ provider: "agent", value: "a-list" }], use: { list: "shared" } }],
      default: { models },
    });
    await setSessionRoute("agent:main:chat-own", { models }, "operator");
    activateRoute({ sessionKey: "agent:main:chat-activated", owner: "test", use: { models } });
    flushRouterCaches();

    const second = { provider: "player-one-dev-fake", model: "echo-64k" };
    for (const [context, source] of [
      [{ agentId: "a-list" }, "rule"],
      [{}, "default"],
      [{ sessionId: "agent:main:chat-own" }, "session"],
      [{ sessionId: "agent:main:chat-activated" }, "activation"],
    ] as const) {
      expect(resolveRoute({ cfg: {}, context })).toMatchObject({ source, primary: second, fallbacks: [] });
    }
  });

  it("narrows an Auto pick to the entries Arc reads", () => {
    freshStores({ connectFakeProvider: true });
    writeRoutingTable({ default: { auto: true, models: [`${FAKE_MODEL}[harness=claude]`, FAKE_MODEL_2] } });
    flushRouterCaches();

    expect(resolveRoute({ cfg: {}, context: {} }).autoPick?.models).toEqual([FAKE_MODEL_2]);
  });
});
