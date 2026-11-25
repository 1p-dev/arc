import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { clearConfigCache, writeConfigFile } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveSessionEntryByKey, saveSessionStore, type SessionEntry } from "../config/sessions.js";
import { setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { withStateDirEnv } from "../test-helpers/state-dir-env.js";
import {
  canonicalizeSpawnedByForAgent,
  findStoreKeysIgnoreCase,
  loadSessionEntry,
  migrateAndPruneGatewaySessionStoreKey,
  pruneLegacyStoreKeys,
  resolveGatewaySessionStoreTarget,
  resolveSessionStoreKey,
} from "./session-utils.lookup.js";

/**
 * Characterisation of the session-store lookup cluster: the canonical store key,
 * the store target with its legacy key variants, and the per-turn point query
 * behind `loadSessionEntry`. Pinned against the session-utils hub before the
 * cluster moved here, unchanged by the move.
 */

/**
 * Realpath a store path without requiring the file itself to exist: the SQLite
 * migration consumes the legacy sessions.json once it has imported it, so only
 * the containing directory is guaranteed to still be on disk.
 */
function resolveSyncRealpath(filePath: string): string {
  return path.join(fs.realpathSync.native(path.dirname(filePath)), path.basename(filePath));
}

function writeJsonStore(storePath: string, entries: Record<string, Partial<SessionEntry>>) {
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.writeFileSync(storePath, JSON.stringify(entries), "utf8");
}

/**
 * `loadSessionEntry` reads the live config, so each case gets its own state dir,
 * config file and store; the config cache is cleared on the way in and out.
 */
async function withLoadedConfig<T>(
  params: {
    prefix: string;
    config: (stateDir: string) => PlayerOneConfig;
    stores: (stateDir: string) => Record<string, Record<string, Partial<SessionEntry>>>;
  },
  fn: (ctx: { stateDir: string }) => T,
): Promise<T> {
  clearConfigCache();
  try {
    return await withStateDirEnv(params.prefix, async ({ stateDir }) => {
      for (const [storePath, entries] of Object.entries(params.stores(stateDir))) {
        writeJsonStore(storePath, entries);
      }
      await writeConfigFile(params.config(stateDir));
      clearConfigCache();
      return fn({ stateDir });
    });
  } finally {
    clearConfigCache();
  }
}

const opsWorkConfig = (store: string): PlayerOneConfig =>
  ({
    session: { mainKey: "work", store },
    agents: { list: [{ id: "ops", default: true }] },
  }) as PlayerOneConfig;

describe("resolveSessionStoreKey", () => {
  test("maps main aliases to default agent main", () => {
    const cfg = {
      session: { mainKey: "work" },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    expect(resolveSessionStoreKey({ cfg, sessionKey: "main" })).toBe("agent:ops:work");
    expect(resolveSessionStoreKey({ cfg, sessionKey: "work" })).toBe("agent:ops:work");
    expect(resolveSessionStoreKey({ cfg, sessionKey: "agent:ops:main" })).toBe("agent:ops:work");
    // Mixed-case main alias must also resolve to the configured mainKey (idempotent)
    expect(resolveSessionStoreKey({ cfg, sessionKey: "agent:ops:MAIN" })).toBe("agent:ops:work");
    expect(resolveSessionStoreKey({ cfg, sessionKey: "MAIN" })).toBe("agent:ops:work");
  });

  test("canonicalizes bare keys to default agent", () => {
    const cfg = {
      session: { mainKey: "main" },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    expect(resolveSessionStoreKey({ cfg, sessionKey: "discord:group:123" })).toBe("agent:ops:discord:group:123");
    expect(resolveSessionStoreKey({ cfg, sessionKey: "agent:alpha:main" })).toBe("agent:alpha:main");
  });

  test("falls back to first list entry when no agent is marked default", () => {
    const cfg = {
      session: { mainKey: "main" },
      agents: { list: [{ id: "ops" }, { id: "review" }] },
    } as PlayerOneConfig;
    expect(resolveSessionStoreKey({ cfg, sessionKey: "main" })).toBe("agent:ops:main");
    expect(resolveSessionStoreKey({ cfg, sessionKey: "discord:group:123" })).toBe("agent:ops:discord:group:123");
  });

  test("falls back to main when agents.list is missing", () => {
    const cfg = {
      session: { mainKey: "work" },
    } as PlayerOneConfig;
    expect(resolveSessionStoreKey({ cfg, sessionKey: "main" })).toBe("agent:main:work");
    expect(resolveSessionStoreKey({ cfg, sessionKey: "thread-1" })).toBe("agent:main:thread-1");
  });

  test("normalizes session key casing", () => {
    const cfg = {
      session: { mainKey: "main" },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    // Bare keys with different casing must resolve to the same canonical key
    expect(resolveSessionStoreKey({ cfg, sessionKey: "CoP" })).toBe(resolveSessionStoreKey({ cfg, sessionKey: "cop" }));
    expect(resolveSessionStoreKey({ cfg, sessionKey: "MySession" })).toBe("agent:ops:mysession");
    // Prefixed agent keys with mixed-case rest must also normalize
    expect(resolveSessionStoreKey({ cfg, sessionKey: "agent:ops:CoP" })).toBe("agent:ops:cop");
    expect(resolveSessionStoreKey({ cfg, sessionKey: "agent:alpha:MySession" })).toBe("agent:alpha:mysession");
  });

  test("honors global scope", () => {
    const cfg = {
      session: { scope: "global", mainKey: "work" },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    expect(resolveSessionStoreKey({ cfg, sessionKey: "main" })).toBe("global");
    const target = resolveGatewaySessionStoreTarget({ cfg, key: "main" });
    expect(target.canonicalKey).toBe("global");
    expect(target.agentId).toBe("ops");
  });

  test("passes global, unknown and empty keys through", () => {
    const cfg = {
      session: { mainKey: "work" },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    expect(resolveSessionStoreKey({ cfg, sessionKey: "GLOBAL" })).toBe("global");
    expect(resolveSessionStoreKey({ cfg, sessionKey: " unknown " })).toBe("unknown");
    expect(resolveSessionStoreKey({ cfg, sessionKey: "   " })).toBe("");
  });
});

describe("resolveGatewaySessionStoreTarget", () => {
  test("uses canonical key for main alias", () => {
    const storeTemplate = path.join(os.tmpdir(), "player-one-session-utils", "{agentId}", "sessions.json");
    const cfg = {
      session: { mainKey: "main", store: storeTemplate },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    const target = resolveGatewaySessionStoreTarget({ cfg, key: "main" });
    expect(target.canonicalKey).toBe("agent:ops:main");
    expect(target.storeKeys).toEqual(expect.arrayContaining(["agent:ops:main", "main"]));
    expect(target.storePath).toBe(path.resolve(storeTemplate.replace("{agentId}", "ops")));
  });

  test("includes legacy mixed-case store key", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-utils-case-"));
    const storePath = path.join(dir, "sessions.json");
    // Simulate a legacy store with a mixed-case key
    writeJsonStore(storePath, { "agent:ops:MySession": { sessionId: "s1", updatedAt: 1 } });
    const cfg = {
      session: { mainKey: "main", store: storePath },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    // Client passes the lowercased canonical key (as returned by sessions.list)
    const target = resolveGatewaySessionStoreTarget({ cfg, key: "agent:ops:mysession" });
    expect(target.canonicalKey).toBe("agent:ops:mysession");
    // Migrating the legacy JSON into the SQLite store case-normalizes the key,
    // so there is no mixed-case ghost left to enumerate -- but the legacy entry
    // must still be reachable under the canonical key.
    expect(target.storeKeys).toEqual(expect.arrayContaining(["agent:ops:mysession"]));
    const found = target.storeKeys.some((k) => Boolean(resolveSessionEntryByKey(storePath, k)?.entry));
    expect(found).toBe(true);
    expect(resolveSessionEntryByKey(storePath, "agent:ops:MySession")?.entry?.sessionId).toBe("s1");
  });

  test("includes all case-variant duplicate keys", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-utils-dupes-"));
    const storePath = path.join(dir, "sessions.json");
    // Simulate a store with both canonical and legacy mixed-case entries
    writeJsonStore(storePath, {
      "agent:ops:mysession": { sessionId: "s-lower", updatedAt: 2 },
      "agent:ops:MySession": { sessionId: "s-mixed", updatedAt: 1 },
    });
    const cfg = {
      session: { mainKey: "main", store: storePath },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    const target = resolveGatewaySessionStoreTarget({ cfg, key: "agent:ops:mysession" });
    // The SQLite migration collapses case variants, so delete/reset/patch only
    // ever has one key to act on and no duplicate can survive the migration.
    expect(target.storeKeys).toEqual(["agent:ops:mysession"]);
    // The newer of the two duplicates is the one that survives.
    expect(resolveSessionEntryByKey(storePath, "agent:ops:mysession")?.entry?.sessionId).toBe("s-lower");
    expect(resolveSessionEntryByKey(storePath, "agent:ops:MySession")?.entry?.sessionId).toBe("s-lower");
  });

  test("finds legacy main alias key when mainKey is customized", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-utils-alias-"));
    const storePath = path.join(dir, "sessions.json");
    // Legacy store has entry under "agent:ops:MAIN" but mainKey is "work"
    writeJsonStore(storePath, { "agent:ops:MAIN": { sessionId: "s1", updatedAt: 1 } });
    const cfg = opsWorkConfig(storePath);
    const target = resolveGatewaySessionStoreTarget({ cfg, key: "agent:ops:main" });
    expect(target.canonicalKey).toBe("agent:ops:work");
    // storeKeys must still reach the legacy main alias entry; the SQLite
    // migration case-normalizes "agent:ops:MAIN" to "agent:ops:main".
    expect(target.storeKeys).toEqual(expect.arrayContaining(["agent:ops:main"]));
    expect(resolveSessionEntryByKey(storePath, "agent:ops:MAIN")?.entry?.sessionId).toBe("s1");
  });

  test("preserves discovered store paths for non-round-tripping agent dirs", async () => {
    await withStateDirEnv("session-utils-discovered-store-", async ({ stateDir }) => {
      const retiredStorePath = path.join(stateDir, "agents", "Retired Agent", "sessions", "sessions.json");
      writeJsonStore(retiredStorePath, {
        "agent:retired-agent:main": { sessionId: "sess-retired", updatedAt: 1 },
      });

      const cfg = {
        session: {
          mainKey: "main",
          store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: { list: [{ id: "main", default: true }] },
      } as PlayerOneConfig;

      const target = resolveGatewaySessionStoreTarget({ cfg, key: "agent:retired-agent:main" });

      expect(target.storePath).toBe(resolveSyncRealpath(retiredStorePath));
    });
  });

  test("enumerates legacy variants of an in-memory store only when asked to scan", () => {
    const cfg = {
      session: { mainKey: "main", store: path.join(os.tmpdir(), "never-read", "sessions.json") },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    const store = {
      "agent:ops:mysession": { sessionId: "s-lower", updatedAt: 2 },
      "agent:ops:MySession": { sessionId: "s-mixed", updatedAt: 1 },
      "agent:ops:other": { sessionId: "s-other", updatedAt: 3 },
    } as Record<string, SessionEntry>;

    const scanned = resolveGatewaySessionStoreTarget({ cfg, key: "agent:ops:mysession", store });
    expect(scanned.canonicalKey).toBe("agent:ops:mysession");
    expect(scanned.storeKeys).toEqual(["agent:ops:mysession", "agent:ops:MySession"]);

    const unscanned = resolveGatewaySessionStoreTarget({
      cfg,
      key: "agent:ops:MySession",
      store,
      scanLegacyKeys: false,
    });
    // The raw key still rides along when it differs from the canonical one; the
    // case-variant scan does not run.
    expect(unscanned.storeKeys).toEqual(["agent:ops:mysession", "agent:ops:MySession"]);
    expect(
      resolveGatewaySessionStoreTarget({
        cfg,
        key: "agent:ops:mysession",
        store,
        scanLegacyKeys: false,
      }).storeKeys,
    ).toEqual(["agent:ops:mysession"]);
  });

  test("global and unknown keys carry the raw key beside the canonical one", () => {
    const cfg = {
      session: { scope: "global", mainKey: "work", store: path.join(os.tmpdir(), "x.json") },
      agents: { list: [{ id: "ops", default: true }] },
    } as PlayerOneConfig;
    expect(resolveGatewaySessionStoreTarget({ cfg, key: "main", store: {} }).storeKeys).toEqual(["global", "main"]);
    expect(resolveGatewaySessionStoreTarget({ cfg, key: "global", store: {} }).storeKeys).toEqual(["global"]);
  });
});

describe("loadSessionEntry", () => {
  afterEach(() => {
    clearConfigCache();
  });

  test("returns the exact entry with a one-entry store and no legacy key", async () => {
    await withLoadedConfig(
      {
        prefix: "session-lookup-exact-",
        config: (stateDir) => opsWorkConfig(path.join(stateDir, "sessions.json")),
        stores: (stateDir) => ({
          [path.join(stateDir, "sessions.json")]: {
            "agent:ops:work": { sessionId: "s-work", updatedAt: 5 },
            "agent:ops:other": { sessionId: "s-other", updatedAt: 6 },
          },
        }),
      },
      ({ stateDir }) => {
        const loaded = loadSessionEntry(" agent:ops:work ");
        expect(loaded.canonicalKey).toBe("agent:ops:work");
        expect(loaded.entry?.sessionId).toBe("s-work");
        expect(loaded.legacyKey).toBeUndefined();
        expect(loaded.storePath).toBe(path.join(stateDir, "sessions.json"));
        // The point query materialises only the matched row, never the whole store.
        expect(Object.keys(loaded.store)).toEqual(["agent:ops:work"]);
        // The loaded config is the live one: `session.mainKey` is always "main"
        // after config/defaults.ts normalises it, whatever the file says.
        expect(loaded.cfg.session?.mainKey).toBe("main");
      },
    );
  });

  test("resolves the bare main alias against the live config's main key", async () => {
    await withLoadedConfig(
      {
        prefix: "session-lookup-alias-",
        config: (stateDir) => opsWorkConfig(path.join(stateDir, "sessions.json")),
        stores: (stateDir) => ({
          [path.join(stateDir, "sessions.json")]: {
            "agent:ops:main": { sessionId: "s-main", updatedAt: 1 },
          },
        }),
      },
      () => {
        // A configured mainKey of "work" is ignored by the loader, so "main"
        // canonicalises to agent:ops:main, not agent:ops:work.
        const loaded = loadSessionEntry("main");
        expect(loaded.canonicalKey).toBe("agent:ops:main");
        expect(loaded.entry?.sessionId).toBe("s-main");
        expect(loaded.legacyKey).toBeUndefined();
      },
    );
  });

  test("prefers the canonical row over a newer row under the raw spelling", async () => {
    await withLoadedConfig(
      {
        prefix: "session-lookup-exact-first-",
        config: (stateDir) => opsWorkConfig(path.join(stateDir, "sessions.json")),
        stores: (stateDir) => ({
          [path.join(stateDir, "sessions.json")]: {
            "agent:ops:work": { sessionId: "s-canonical", updatedAt: 1 },
            work: { sessionId: "s-raw", updatedAt: 9 },
          },
        }),
      },
      () => {
        // Scan targets are tried canonical-first and the first hit wins, so a
        // newer row under the raw key never shadows the canonical one.
        const loaded = loadSessionEntry("work");
        expect(loaded.canonicalKey).toBe("agent:ops:work");
        expect(loaded.entry?.sessionId).toBe("s-canonical");
        expect(loaded.legacyKey).toBeUndefined();
      },
    );
  });

  test("reaches a mixed-case legacy row under the canonical key", async () => {
    await withLoadedConfig(
      {
        prefix: "session-lookup-case-",
        config: (stateDir) => opsWorkConfig(path.join(stateDir, "sessions.json")),
        stores: (stateDir) => ({
          [path.join(stateDir, "sessions.json")]: {
            "agent:ops:MySession": { sessionId: "s-mixed", updatedAt: 1 },
          },
        }),
      },
      () => {
        const loaded = loadSessionEntry("agent:ops:mysession");
        expect(loaded.canonicalKey).toBe("agent:ops:mysession");
        expect(loaded.entry?.sessionId).toBe("s-mixed");
        // The SQLite migration case-normalises the row key, so no legacy key remains.
        expect(loaded.legacyKey).toBeUndefined();
      },
    );
  });

  test("returns no entry, an empty store and the configured path for a missing key", async () => {
    await withLoadedConfig(
      {
        prefix: "session-lookup-miss-",
        config: (stateDir) => opsWorkConfig(path.join(stateDir, "sessions.json")),
        stores: (stateDir) => ({
          [path.join(stateDir, "sessions.json")]: {
            "agent:ops:work": { sessionId: "s-work", updatedAt: 5 },
          },
        }),
      },
      ({ stateDir }) => {
        const loaded = loadSessionEntry("agent:ops:nothing-here");
        expect(loaded.canonicalKey).toBe("agent:ops:nothing-here");
        expect(loaded.entry).toBeUndefined();
        expect(loaded.legacyKey).toBeUndefined();
        expect(loaded.store).toEqual({});
        expect(loaded.storePath).toBe(path.join(stateDir, "sessions.json"));
      },
    );
  });

  test("resolves global and unknown keys against the default agent's store", async () => {
    await withLoadedConfig(
      {
        prefix: "session-lookup-global-",
        config: (stateDir) =>
          ({
            session: { scope: "global", mainKey: "work", store: path.join(stateDir, "s.json") },
            agents: { list: [{ id: "ops", default: true }] },
          }) as PlayerOneConfig,
        stores: (stateDir) => ({
          [path.join(stateDir, "s.json")]: {
            global: { sessionId: "s-global", updatedAt: 1 },
            unknown: { sessionId: "s-unknown", updatedAt: 1 },
          },
        }),
      },
      ({ stateDir }) => {
        const globalEntry = loadSessionEntry("main");
        expect(globalEntry.canonicalKey).toBe("global");
        expect(globalEntry.entry?.sessionId).toBe("s-global");
        expect(globalEntry.storePath).toBe(path.join(stateDir, "s.json"));
        const unknownEntry = loadSessionEntry("Unknown");
        expect(unknownEntry.canonicalKey).toBe("unknown");
        expect(unknownEntry.entry?.sessionId).toBe("s-unknown");
      },
    );
  });

  test("reads discovered stores from non-round-tripping agent dirs", async () => {
    await withLoadedConfig(
      {
        prefix: "session-utils-load-entry-",
        config: (stateDir) =>
          ({
            session: {
              mainKey: "main",
              store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
            },
            agents: { list: [{ id: "main", default: true }] },
          }) as PlayerOneConfig,
        stores: (stateDir) => ({
          [path.join(stateDir, "agents", "Retired Agent", "sessions", "sessions.json")]: {
            "agent:retired-agent:main": { sessionId: "sess-retired", updatedAt: 7 },
          },
        }),
      },
      ({ stateDir }) => {
        const loaded = loadSessionEntry("agent:retired-agent:main");
        expect(loaded.storePath).toBe(
          resolveSyncRealpath(path.join(stateDir, "agents", "Retired Agent", "sessions", "sessions.json")),
        );
        expect(loaded.entry?.sessionId).toBe("sess-retired");
      },
    );
  });

  test("takes the newest row when several stores hold the same key for one agent", async () => {
    const templated = (stateDir: string) =>
      ({
        session: {
          mainKey: "main",
          store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json"),
        },
        agents: { list: [{ id: "main", default: true }] },
      }) as PlayerOneConfig;
    const templatePath = (stateDir: string) =>
      path.join(stateDir, "agents", "retired-agent", "sessions", "sessions.json");
    const discoveredPath = (stateDir: string) =>
      path.join(stateDir, "agents", "Retired Agent", "sessions", "sessions.json");
    const key = "agent:retired-agent:main";

    const run = async (
      prefix: string,
      rows: { template: number; discovered: number },
      expected: { sessionId: string; storePath: (stateDir: string) => string },
    ) => {
      clearConfigCache();
      try {
        await withStateDirEnv(prefix, async ({ stateDir }) => {
          setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
          try {
            fs.mkdirSync(path.dirname(templatePath(stateDir)), { recursive: true });
            fs.mkdirSync(path.dirname(discoveredPath(stateDir)), { recursive: true });
            await saveSessionStore(templatePath(stateDir), {
              [key]: { sessionId: "s-template", updatedAt: rows.template } as SessionEntry,
            });
            await saveSessionStore(discoveredPath(stateDir), {
              [key]: { sessionId: "s-discovered", updatedAt: rows.discovered } as SessionEntry,
            });
            await writeConfigFile(templated(stateDir));
            clearConfigCache();

            const loaded = loadSessionEntry(key);
            const diagnostics = JSON.stringify({
              template: resolveSessionEntryByKey(templatePath(stateDir), key),
              discovered: resolveSessionEntryByKey(discoveredPath(stateDir), key),
              loaded: { storePath: loaded.storePath, entry: loaded.entry },
            });
            expect(loaded.entry?.sessionId, diagnostics).toBe(expected.sessionId);
            expect(loaded.storePath, diagnostics).toBe(resolveSyncRealpath(expected.storePath(stateDir)));
          } finally {
            setSessionsDbPathForTests(null);
          }
        });
      } finally {
        clearConfigCache();
      }
    };

    await run(
      "session-lookup-newest-a-",
      { template: 1, discovered: 9 },
      { sessionId: "s-discovered", storePath: discoveredPath },
    );
    await run(
      "session-lookup-newest-b-",
      { template: 9, discovered: 1 },
      { sessionId: "s-template", storePath: templatePath },
    );
  });
});

describe("legacy store key cleanup", () => {
  test("findStoreKeysIgnoreCase returns every case variant and nothing else", () => {
    const store = {
      "agent:ops:work": 1,
      "agent:ops:WORK": 2,
      "Agent:Ops:Work": 3,
      "agent:ops:worker": 4,
    };
    expect(findStoreKeysIgnoreCase(store, "agent:ops:work")).toEqual([
      "agent:ops:work",
      "agent:ops:WORK",
      "Agent:Ops:Work",
    ]);
    expect(findStoreKeysIgnoreCase(store, "nope")).toEqual([]);
  });

  test("pruneLegacyStoreKeys removes alias and case-variant ghost keys", () => {
    const store: Record<string, unknown> = {
      "agent:ops:work": { sessionId: "canonical", updatedAt: 3 },
      "agent:ops:MAIN": { sessionId: "legacy-upper", updatedAt: 1 },
      "agent:ops:Main": { sessionId: "legacy-mixed", updatedAt: 2 },
      "agent:ops:main": { sessionId: "legacy-lower", updatedAt: 4 },
    };
    pruneLegacyStoreKeys({
      store,
      canonicalKey: "agent:ops:work",
      candidates: ["agent:ops:work", "agent:ops:main"],
    });
    expect(Object.keys(store).toSorted()).toEqual(["agent:ops:work"]);
  });

  test("pruneLegacyStoreKeys ignores blank candidates and keeps unrelated keys", () => {
    const store: Record<string, unknown> = {
      "agent:ops:work": { sessionId: "canonical" },
      "agent:ops:other": { sessionId: "other" },
    };
    pruneLegacyStoreKeys({
      store,
      canonicalKey: "agent:ops:work",
      candidates: ["", "   ", "agent:ops:WORK"],
    });
    expect(Object.keys(store).toSorted()).toEqual(["agent:ops:other", "agent:ops:work"]);
  });

  test("migrateAndPruneGatewaySessionStoreKey adopts a legacy alias row onto the canonical key", () => {
    const cfg = opsWorkConfig(path.join(os.tmpdir(), "never-read", "sessions.json"));
    const legacyEntry = { sessionId: "s-legacy", updatedAt: 1 } as SessionEntry;
    const store: Record<string, SessionEntry> = { "agent:ops:MAIN": legacyEntry };
    const result = migrateAndPruneGatewaySessionStoreKey({ cfg, key: "agent:ops:main", store });
    expect(result.primaryKey).toBe("agent:ops:work");
    expect(result.target.canonicalKey).toBe("agent:ops:work");
    expect(result.entry).toBe(legacyEntry);
    expect(store).toEqual({ "agent:ops:work": legacyEntry });
  });

  test("migrateAndPruneGatewaySessionStoreKey keeps an existing canonical row and prunes its variants", () => {
    const cfg = opsWorkConfig(path.join(os.tmpdir(), "never-read", "sessions.json"));
    const canonical = { sessionId: "s-canonical", updatedAt: 2 } as SessionEntry;
    const store: Record<string, SessionEntry> = {
      "agent:ops:work": canonical,
      "agent:ops:Work": { sessionId: "s-variant", updatedAt: 9 } as SessionEntry,
      "agent:ops:main": { sessionId: "s-alias", updatedAt: 9 } as SessionEntry,
      "agent:ops:other": { sessionId: "s-other", updatedAt: 1 } as SessionEntry,
    };
    const result = migrateAndPruneGatewaySessionStoreKey({ cfg, key: "work", store });
    expect(result.primaryKey).toBe("agent:ops:work");
    expect(result.entry).toBe(canonical);
    expect(Object.keys(store).toSorted()).toEqual(["agent:ops:other", "agent:ops:work"]);
  });
});

describe("canonicalizeSpawnedByForAgent", () => {
  const cfg = {
    session: { mainKey: "work" },
    agents: { list: [{ id: "ops", default: true }] },
  } as PlayerOneConfig;

  test("returns undefined for a blank value", () => {
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", undefined)).toBeUndefined();
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "   ")).toBeUndefined();
  });

  test("passes global and unknown through lowercased", () => {
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "GLOBAL")).toBe("global");
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "Unknown")).toBe("unknown");
  });

  // A detached session's place (teammate action=place) is no key, and a whole-map reader must still read it as none.
  test("keeps the detached mark as it is, unprefixed", () => {
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "!top")).toBe("!top");
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", " !TOP ")).toBe("!top");
  });

  test("scopes a bare key to the agent and resolves the main alias", () => {
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "Thread-1")).toBe("agent:ops:thread-1");
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "main")).toBe("agent:ops:work");
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "agent:OPS:MAIN")).toBe("agent:ops:work");
  });

  test("keeps another agent's prefix and resolves that agent's main alias", () => {
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "agent:review:main")).toBe("agent:review:work");
    expect(canonicalizeSpawnedByForAgent(cfg, "ops", "agent:review:thread")).toBe("agent:review:thread");
  });
});
