/**
 * An instance whose stored config still holds a provider's inline key, a key
 * in a provider's or a model's headers (Azure's `api-key` from the CLI), the
 * LanceDB memory's own key and endpoint, the LLM task tool's own model and
 * account, or a retired skill's entry boots and simply loses them (plan
 * one-provider-connection, phase 7). This runs the gateway boot's own steps
 * (server.impl.ts) on a real file: read for write, find the legacy entries,
 * migrate, write through the config transaction, read again. The retired
 * settings sit beside the settings that must survive, as plain values and as
 * Vault references.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { mergeStagedConfigKeys } from "../backup/restore-config-merge.js";
import { sanitizeConfigForBoot } from "./boot-sanitize.js";
import { findLegacyConfigIssues } from "./legacy.js";
import {
  retiredProviderKeySettingsInConfig,
  retiredProviderKeysIn,
  stripRetiredProviderKeys,
} from "./retired-provider-keys.js";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { loadConfig, migrateLegacyConfig, readConfigFileSnapshot, readConfigFileSnapshotForWrite, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

// Inert fixture values, never real keys.
const PLAIN_KEY = "fixture-stale-inline-key"; // secret-scan-ok: inert fixture
const VAULT_REF = { source: "vault", provider: "player-one", id: "fixture-inline-item" } as const;
const STALE_HOST = "embeddings-proxy.example";

const STORED = {
  models: {
    providers: {
      litellm: {
        baseUrl: "https://litellm.internal.example/v1",
        api: "openai-completions",
        apiKey: PLAIN_KEY,
        headers: { "api-key": PLAIN_KEY, "x-tenant": "fixture-tenant" },
        models: [{ id: "fixture-model", name: "Fixture model", headers: { "X-Api-Key": PLAIN_KEY, "x-trace": "on" } }],
      },
      "cloud-ollama": {
        baseUrl: "https://ollama.com",
        apiKey: VAULT_REF,
        headers: { Authorization: VAULT_REF },
        models: [],
      },
      ollama: { baseUrl: "http://127.0.0.1:11434", api: "ollama", models: [] },
    },
  },
  plugins: {
    entries: {
      "memory-lancedb": {
        enabled: false,
        config: { embedding: { apiKey: PLAIN_KEY, baseUrl: `https://${STALE_HOST}/v1`, model: "fixture-embed" } },
      },
      "llm-task": {
        enabled: false,
        config: {
          defaultProvider: "openai-codex",
          defaultModel: "fixture-model",
          defaultAuthProfileId: "main",
          maxTokens: 800,
        },
      },
    },
  },
  skills: {
    entries: {
      sag: { enabled: true, apiKey: VAULT_REF },
      "openai-whisper-api": { env: { OPENAI_API_KEY: PLAIN_KEY } },
      weather: { enabled: true },
    },
  },
};

const RETIRED_PATHS = [
  "models.providers.litellm.apiKey",
  "models.providers.litellm.headers.api-key",
  "models.providers.litellm.models[0].headers.X-Api-Key",
  "models.providers.cloud-ollama.apiKey",
  "models.providers.cloud-ollama.headers.Authorization",
  "plugins.entries.memory-lancedb.config.embedding.apiKey",
  "plugins.entries.memory-lancedb.config.embedding.baseUrl",
  "plugins.entries.llm-task.config.defaultProvider",
  "plugins.entries.llm-task.config.defaultModel",
  "plugins.entries.llm-task.config.defaultAuthProfileId",
  "skills.entries.sag",
  "skills.entries.openai-whisper-api",
];

describe("booting on a config that still holds the last own keys and providers", () => {
  it("migrates them away on the boot's own path, keeps the other settings, and the config then loads clean", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      const initial = await readConfigFileSnapshotForWrite();
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining([
          "models.providers",
          "plugins.entries.memory-lancedb.config.embedding.apiKey",
          "plugins.entries.llm-task.config.defaultModel",
          "skills.entries.sag",
        ]),
      );

      const { config: migrated, changes } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      const log = changes.join("\n");
      for (const path of RETIRED_PATHS) {
        expect(log, path).toContain(`Removed retired ${path}:`);
      }
      // Names only, never a value.
      expect(log).not.toContain(PLAIN_KEY);
      expect(log).not.toContain(STALE_HOST);
      expect(log).not.toContain(VAULT_REF.id);
      await writeConfigFile(migrated!, initial.writeOptions);

      const after = await readConfigFileSnapshot();
      expect(after.valid).toBe(true);
      expect(after.legacyIssues).toEqual([]);

      const onDisk = await fs.readFile(configPath, "utf-8");
      expect(onDisk).not.toContain(PLAIN_KEY);
      expect(onDisk).not.toContain(STALE_HOST);
      expect(onDisk).not.toContain(VAULT_REF.id);

      const loaded = loadConfig();
      expect(loaded.models?.providers?.litellm).toMatchObject({
        baseUrl: "https://litellm.internal.example/v1",
        models: [{ id: "fixture-model" }],
      });
      expect(loaded.models?.providers?.litellm).not.toHaveProperty("apiKey");
      // A header named for a credential goes; a behaviour header stays.
      expect(loaded.models?.providers?.litellm?.headers).toEqual({ "x-tenant": "fixture-tenant" });
      expect(loaded.models?.providers?.litellm?.models?.[0]?.headers).toEqual({ "x-trace": "on" });
      expect(loaded.models?.providers?.["cloud-ollama"]?.headers).toEqual({});
      expect(loaded.models?.providers?.ollama).toMatchObject({ baseUrl: "http://127.0.0.1:11434" });
      expect(loaded.plugins?.entries?.["memory-lancedb"]?.config).toEqual({ embedding: { model: "fixture-embed" } });
      expect(loaded.plugins?.entries?.["llm-task"]?.config).toEqual({ maxTokens: 800 });
      expect(loaded.skills?.entries).toEqual({ weather: { enabled: true } });
    });
  });

  it("refuses an inline provider key written afterwards, by name, at its own path", async () => {
    await withTempHome(async (home) => {
      await writePlayerOneConfig(home, {
        models: { providers: { litellm: { baseUrl: "https://litellm.internal.example/v1", models: [] } } },
      });
      const snapshot = await readConfigFileSnapshot();
      expect(snapshot.valid).toBe(true);
      const withKey = structuredClone(snapshot.config) as typeof snapshot.config & {
        models: { providers: Record<string, Record<string, unknown>> };
      };
      withKey.models.providers.litellm.apiKey = PLAIN_KEY;
      // The legacy rule names it, so a write that carries it is refused rather than stored.
      expect(findLegacyConfigIssues(withKey).map((issue) => issue.path)).toEqual(["models.providers"]);
      // And a key put in a header instead: Azure's api-key, or Authorization.
      for (const name of ["api-key", "Authorization"]) {
        const withHeader = structuredClone(snapshot.config) as typeof withKey;
        withHeader.models.providers.litellm.headers = { [name]: PLAIN_KEY };
        expect(
          findLegacyConfigIssues(withHeader).map((issue) => issue.path),
          name,
        ).toEqual(["models.providers"]);
      }
    });
  });
});

describe("a boot that must drop the retired settings itself", () => {
  it("drops each key at its own path, never the block around it", () => {
    // As when the migration cannot reach a key (one in an $include, a write
    // that failed): the boot sanitizer's own drops, before the config is used.
    const result = sanitizeConfigForBoot(structuredClone(STORED));
    expect(result).not.toBeNull();
    expect(result!.droppedPaths).toEqual(
      expect.arrayContaining([
        "models.providers.litellm.apiKey",
        "models.providers.cloud-ollama.apiKey",
        // A header named for a credential is dropped alone, its block kept.
        "models.providers.litellm.headers.api-key",
        "models.providers.litellm.models.0.headers.X-Api-Key",
        "models.providers.cloud-ollama.headers.Authorization",
      ]),
    );
    expect(result!.config.models?.providers?.litellm?.headers).toEqual({ "x-tenant": "fixture-tenant" });
    // The provider entries keep everything else; the providers block is never dropped whole.
    expect(result!.config.models?.providers?.litellm).toMatchObject({ baseUrl: "https://litellm.internal.example/v1" });
    expect(result!.config.models?.providers?.ollama).toMatchObject({ api: "ollama" });
  });
});

describe("a restored archive an older build wrote", () => {
  it("loses the retired settings from its models, plugins and skills blocks before the merge", () => {
    const live: Record<string, unknown> = {};
    mergeStagedConfigKeys(live, structuredClone(STORED) as Record<string, unknown>, ["models", "plugins", "skills"]);
    expect(retiredProviderKeysIn(live)).toEqual([]);
    expect(JSON.stringify(live)).not.toContain(PLAIN_KEY);
    expect((live.models as { providers: Record<string, unknown> }).providers.litellm).toMatchObject({
      baseUrl: "https://litellm.internal.example/v1",
    });
  });
});

describe("the retired settings, by path", () => {
  it("names each with the feature it served, and strips only those", () => {
    const root = structuredClone(STORED);
    const found = retiredProviderKeysIn(root);
    expect(found.map((entry) => entry.path).toSorted()).toEqual(RETIRED_PATHS.toSorted());
    expect(found.filter((entry) => entry.feature === "embedding").map((entry) => entry.path)).toEqual([
      "plugins.entries.memory-lancedb.config.embedding.apiKey",
      "plugins.entries.memory-lancedb.config.embedding.baseUrl",
    ]);
    expect(found.find((entry) => entry.path === "skills.entries.sag")?.feature).toBe("speech");
    expect(found.find((entry) => entry.path === "skills.entries.openai-whisper-api")?.feature).toBe("transcription");
    expect(retiredProviderKeysIn(root, "models").map((entry) => entry.feature)).toEqual([
      "chat",
      "chat",
      "chat",
      "chat",
      "chat",
    ]);
    // The re-add notice names each under chat, by path only.
    expect(retiredProviderKeySettingsInConfig(STORED, "chat")).toEqual(
      expect.arrayContaining([
        "models.providers.litellm.headers.api-key",
        "models.providers.litellm.models[0].headers.X-Api-Key",
        "models.providers.cloud-ollama.headers.Authorization",
      ]),
    );
    expect(stripRetiredProviderKeys(root)).toHaveLength(RETIRED_PATHS.length);
    expect(retiredProviderKeysIn(root)).toEqual([]);
    expect(root.skills.entries).toEqual({ weather: { enabled: true } });
    // A second pass changes nothing.
    expect(stripRetiredProviderKeys(root)).toEqual([]);
  });

  it("ignores a hostile or malformed shape without throwing", () => {
    for (const root of [
      null,
      "models",
      [],
      { models: [] },
      { models: { providers: "x" } },
      { plugins: { entries: null } },
      { skills: { entries: [] } },
    ]) {
      expect(retiredProviderKeysIn(root)).toEqual([]);
    }
    // A prototype key as a provider id is a provider id like any other, read as an own property only.
    const polluted = JSON.parse('{"models":{"providers":{"__proto__":{"apiKey":"x"}}}}');
    expect(() => stripRetiredProviderKeys(polluted)).not.toThrow();
    expect(({} as Record<string, unknown>).apiKey).toBeUndefined();
  });
});
