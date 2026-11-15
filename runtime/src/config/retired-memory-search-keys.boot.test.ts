/**
 * The per-agent memory index was removed on 2026-11-15, and with it every
 * setting it read: `memorySearch` (in agents.defaults, an agent entry, or the
 * top level an older build moved), `memory.backend` and `memory.qmd`, and
 * `agents.defaults.compaction.postIndexSync`. An
 * instance whose stored config still holds them loads it on every read, keeps
 * the embedding model the old setting named as the first row of the
 * embeddings list, and loses the settings at the boot. This runs the gateway
 * boot's own steps (server.impl.ts) on a real file: the boot read, the seed on
 * the config as stored, the legacy migration written through the config
 * transaction, the read again, and a second boot that carries nothing.
 */
import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeRoutingStore, readKindLists, setRoutingDbPathForTests } from "../agents/routing/store.js";
import { defaultEmbeddingModelFor } from "../embeddings/catalogue.js";
import { retiredPicksAwaitingCarry, seedKindListsFromConfig } from "../gateway/kind-lists-seed.js";
import { retiredMemorySearchPickOf, withoutRetiredAgentEntryKeys } from "./retired-memory-search-keys.js";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const {
  loadConfig,
  migrateLegacyConfig,
  readConfigFileSnapshot,
  readConfigFileSnapshotForWrite,
  readGatewayBootConfigSnapshot,
  writeConfigFile,
} = await vi.importActual<typeof import("./config.js")>("./config.js");

// Inert fixture values, never real keys.
const STALE_KEY = "fixture-stale-july-google-key"; // secret-scan-ok: inert fixture
const GEMINI = defaultEmbeddingModelFor("gemini") ?? "";

const STORED = {
  memorySearch: { provider: "openai" },
  memory: { backend: "qmd", citations: "off", qmd: { command: "qmd" } },
  agents: {
    defaults: {
      memorySearch: { provider: "gemini", model: GEMINI, remote: { apiKey: STALE_KEY }, chunking: { tokens: 300 } },
      compaction: { postIndexSync: "await", mode: "safeguard" },
      pdfMaxPages: 25,
    },
    list: [{ id: "main", default: true, memorySearch: { enabled: false } }, { id: "voice" }],
  },
};

describe("booting on a config that still holds the per-agent memory index's settings", () => {
  beforeEach(() => {
    setRoutingDbPathForTests(":memory:");
  });
  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
  });

  it("loads, carries the embedding model into the list once, and the migration then removes every setting", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      // A setting this build retired never refuses a config: it loads on every read, without them.
      const loaded = loadConfig();
      expect(JSON.stringify(loaded)).not.toContain("memorySearch");
      expect(loaded.memory).toEqual({ citations: "off" });
      expect(loaded.agents?.defaults?.pdfMaxPages).toBe(25);
      expect(loaded.agents?.defaults?.compaction).not.toHaveProperty("postIndexSync");
      expect(loaded.agents?.list?.map((agent) => agent.id)).toEqual(["main", "voice"]);

      // The boot read hands on the config without them; the config as stored still has them, for the seed.
      const boot = await readGatewayBootConfigSnapshot();
      expect(boot.valid).toBe(true);
      expect(boot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(["agents.defaults.memorySearch", "agents.list", "memorySearch", "memory"]),
      );
      expect(retiredMemorySearchPickOf(boot.config)).toBeUndefined();
      expect(retiredMemorySearchPickOf(boot.resolved)).toEqual({ provider: "gemini", model: GEMINI });
      expect(retiredPicksAwaitingCarry(boot.config, boot.resolved)).toBe(true);

      const carried = await seedKindListsFromConfig(boot.config, boot.resolved);
      expect(carried).toEqual(expect.arrayContaining([expect.objectContaining({ purpose: "embedding" })]));
      expect(readKindLists("embedding").routable[0]).toBe(`gemini/${GEMINI}`);
      expect(retiredPicksAwaitingCarry(boot.config, boot.resolved)).toBe(false);

      // The legacy migration, on the boot's own path.
      const initial = await readConfigFileSnapshotForWrite();
      const { config: migrated, changes, unsetPaths } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      expect(changes.join("\n")).toContain("Removed retired agents.defaults.memorySearch");
      expect(changes.join("\n")).toContain("Removed retired agents.list.0.memorySearch");
      expect(changes.join("\n")).toContain("Removed retired memory.backend");
      expect(changes.join("\n")).not.toContain(STALE_KEY);
      // The write merges onto the file as stored, so the settings the loaded config never held are unset by name.
      expect(unsetPaths).toEqual(
        expect.arrayContaining([
          ["agents", "defaults", "memorySearch"],
          ["agents", "list", "0", "memorySearch"],
          ["memorySearch"],
          ["memory", "backend"],
          ["memory", "qmd"],
          ["agents", "defaults", "compaction", "postIndexSync"],
        ]),
      );
      await writeConfigFile(migrated!, { ...initial.writeOptions, unsetPaths });

      const after = await readConfigFileSnapshot();
      expect(after.valid).toBe(true);
      expect(after.legacyIssues).toEqual([]);
      const onDisk = fs.readFileSync(configPath, "utf-8");
      expect(onDisk).not.toContain("memorySearch");
      expect(onDisk).not.toContain("qmd");
      expect(onDisk).not.toContain("postIndexSync");
      expect(onDisk).not.toContain(STALE_KEY);
      // The settings beside them stay.
      expect(onDisk).toContain("pdfMaxPages");
      expect(onDisk).toContain("citations");

      // The next boot finds nothing to carry, and the list keeps its first row.
      const next = await readGatewayBootConfigSnapshot();
      expect(await seedKindListsFromConfig(next.config, next.resolved)).toEqual([]);
      expect(readKindLists("embedding").routable[0]).toBe(`gemini/${GEMINI}`);
    });
  });
});

describe("the embedding model a retired memorySearch named", () => {
  it("is read from agents.defaults first, then the top-level block and the legacy agent block an older build moved", () => {
    const named = { memorySearch: { provider: "openai", model: "m" } };
    expect(retiredMemorySearchPickOf({ agents: { defaults: named } })).toEqual({ provider: "openai", model: "m" });
    expect(retiredMemorySearchPickOf(named)).toEqual({ provider: "openai", model: "m" });
    expect(retiredMemorySearchPickOf({ agent: named })).toEqual({ provider: "openai", model: "m" });
    expect(
      retiredMemorySearchPickOf({ ...named, agents: { defaults: { memorySearch: { provider: "voyage" } } } }),
    ).toEqual({ provider: "voyage", model: "" });
    expect(retiredMemorySearchPickOf({ memorySearch: { provider: "auto" } })).toBeUndefined();
    expect(retiredMemorySearchPickOf({ agents: { defaults: { memorySearch: { enabled: true } } } })).toBeUndefined();
  });
});

describe("an agent's own file that still holds memorySearch", () => {
  it("is read without it, and the entry handed in is never changed", () => {
    const entry = { id: "main", memorySearch: { provider: "openai" }, skills: ["a"] };
    expect(withoutRetiredAgentEntryKeys(entry)).toEqual({ id: "main", skills: ["a"] });
    expect(entry.memorySearch).toEqual({ provider: "openai" });
    const clean = { id: "voice" };
    expect(withoutRetiredAgentEntryKeys(clean)).toBe(clean);
  });
});
