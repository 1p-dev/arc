/**
 * An instance whose stored config still holds web search's retired key and
 * endpoint settings boots and simply loses them (plan one-provider-connection,
 * phase 4). This runs the gateway boot's own steps (server.impl.ts) on a real
 * file: read for write, find the legacy entries, migrate, write through the
 * config transaction, read again. Each retired key is stored once as a plain
 * value and once as a Vault reference, under tools.web and under
 * plugins.entries, beside the non-secret settings that must survive.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { loadConfig, migrateLegacyConfig, readConfigFileSnapshot, readConfigFileSnapshotForWrite, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

// Inert fixture values, never real keys.
const PLAIN_KEY = "fixture-stale-search-key"; // secret-scan-ok: inert fixture
const VAULT_ITEM = "fixture-search-vault-item";
const VAULT_REF = { source: "vault", provider: "player-one", id: VAULT_ITEM } as const;
const STALE_HOST = "proxy.example";

const STORED = {
  tools: {
    web: {
      search: {
        provider: "gemini",
        apiKey: PLAIN_KEY,
        gemini: { apiKey: VAULT_REF, baseUrl: `https://${STALE_HOST}/v1beta`, model: "gemini-2.5-flash" },
        kimi: { apiKey: PLAIN_KEY, mode: "basic" },
        perplexity: { apiKey: VAULT_REF, model: "sonar" },
      },
      fetch: {
        firecrawl: { apiKey: VAULT_REF, baseUrl: `https://${STALE_HOST}`, onlyMainContent: false },
      },
    },
  },
  plugins: {
    entries: {
      brave: { enabled: true, config: { webSearch: { apiKey: PLAIN_KEY, mode: "llm-context" } } },
      tavily: { enabled: true, config: { webSearch: { apiKey: VAULT_REF, baseUrl: `https://${STALE_HOST}` } } },
      perplexity: { config: { webSearch: { apiKey: PLAIN_KEY, model: "perplexity/sonar-pro" } } },
    },
  },
};

describe("booting on a config that still holds web search's retired settings", () => {
  it("migrates them away on the boot's own path, keeps the non-secret settings, and the config then loads clean", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      const initial = await readConfigFileSnapshotForWrite();
      // The strict schema would refuse these keys; the boot sees them as legacy entries to migrate.
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining([
          "tools.web.search.apiKey",
          "tools.web.search.gemini.apiKey",
          "tools.web.fetch.firecrawl.apiKey",
          "plugins.entries.brave.config.webSearch.apiKey",
          "plugins.entries.tavily.config.webSearch.apiKey",
        ]),
      );

      const { config: migrated, changes } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      const log = changes.join("\n");
      expect(log).not.toContain(PLAIN_KEY);
      expect(log).not.toContain(VAULT_ITEM);
      expect(log).not.toContain(STALE_HOST);
      await writeConfigFile(migrated!, initial.writeOptions);

      const after = await readConfigFileSnapshot();
      expect(after.valid).toBe(true);
      expect(after.legacyIssues).toEqual([]);

      const onDisk = await fs.readFile(configPath, "utf-8");
      expect(onDisk).not.toContain(PLAIN_KEY);
      expect(onDisk).not.toContain(VAULT_ITEM);
      expect(onDisk).not.toContain(STALE_HOST);
      expect(onDisk).not.toContain('"apiKey"');
      expect(onDisk).not.toContain('"baseUrl"');

      const loaded = loadConfig();
      expect(loaded.tools?.web?.search?.provider).toBe("gemini");
      expect(loaded.tools?.web?.fetch?.firecrawl?.onlyMainContent).toBe(false);
      // The legacy blocks' non-secret settings now sit under their plugins.
      expect(loaded.plugins?.entries?.google?.config?.webSearch).toEqual({ model: "gemini-2.5-flash" });
      expect(loaded.plugins?.entries?.moonshot?.config?.webSearch).toEqual({ mode: "basic" });
      expect(loaded.plugins?.entries?.brave?.config?.webSearch).toEqual({ mode: "llm-context" });
      expect(loaded.plugins?.entries?.brave?.enabled).toBe(true);
      expect(loaded.plugins?.entries?.tavily?.enabled).toBe(true);
    });
  });
});
