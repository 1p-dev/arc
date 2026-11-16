/**
 * An instance whose stored config still holds media understanding's and image
 * generation's retired endpoint and header settings boots and simply loses
 * them (plan one-provider-connection, phase 5). This runs the gateway boot's
 * own steps (server.impl.ts) on a real file: read for write, find the legacy
 * entries, migrate, write through the config transaction, read again. The
 * retired settings sit at every level media reads them from (a capability, its
 * models, the shared models, a custom connection), beside the settings that
 * must survive. Media headers were plain strings, never a Vault reference.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { loadConfig, migrateLegacyConfig, readConfigFileSnapshot, readConfigFileSnapshotForWrite, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

// Inert fixture values, never real keys.
const PLAIN_HEADER = "Bearer fixture-stale-media-key"; // secret-scan-ok: inert fixture
const STALE_HOST = "proxy.example";

const STORED = {
  models: {
    providers: {
      myimages: {
        baseUrl: "https://images.example/v1",
        api: "openai-completions",
        imageBaseUrl: `https://${STALE_HOST}/v1`,
        models: [],
      },
    },
  },
  tools: {
    media: {
      models: [{ provider: "openai", model: "whisper-1", baseUrl: `https://${STALE_HOST}/shared` }],
      audio: {
        enabled: true,
        language: "de",
        baseUrl: `https://${STALE_HOST}/audio`,
        headers: { Authorization: PLAIN_HEADER },
        models: [
          {
            provider: "deepgram",
            model: "nova-3",
            baseUrl: `https://${STALE_HOST}/entry`,
            headers: { "X-Token": PLAIN_HEADER },
            providerOptions: { deepgram: { smart_format: true } },
          },
        ],
      },
      video: { enabled: true, headers: { Authorization: PLAIN_HEADER } },
      image: { enabled: true, baseUrl: `https://${STALE_HOST}/image` },
    },
  },
};

describe("booting on a config that still holds media's and images' retired settings", () => {
  it("migrates them away on the boot's own path, keeps the other settings, and the config then loads clean", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      const initial = await readConfigFileSnapshotForWrite();
      // The strict schema would refuse these keys; the boot sees them as legacy entries to migrate.
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(["tools.media", "models.providers"]),
      );

      const { config: migrated, changes } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      const log = changes.join("\n");
      expect(log).toContain("tools.media.audio.models[0].headers");
      expect(log).toContain("models.providers.myimages.imageBaseUrl");
      expect(log).not.toContain(PLAIN_HEADER);
      expect(log).not.toContain(STALE_HOST);
      await writeConfigFile(migrated!, initial.writeOptions);

      const after = await readConfigFileSnapshot();
      expect(after.valid).toBe(true);
      expect(after.legacyIssues).toEqual([]);

      const onDisk = await fs.readFile(configPath, "utf-8");
      expect(onDisk).not.toContain(PLAIN_HEADER);
      expect(onDisk).not.toContain(STALE_HOST);
      expect(onDisk).not.toContain('"imageBaseUrl"');
      expect(onDisk).not.toContain('"headers"');

      const loaded = loadConfig();
      expect(loaded.tools?.media?.audio?.language).toBe("de");
      expect(loaded.tools?.media?.audio?.models?.[0]).toMatchObject({
        provider: "deepgram",
        model: "nova-3",
        providerOptions: { deepgram: { smart_format: true } },
      });
      expect(loaded.tools?.media?.models?.[0]).toEqual({ provider: "openai", model: "whisper-1" });
      expect(loaded.tools?.media?.video?.enabled).toBe(true);
      expect(loaded.tools?.media?.image?.enabled).toBe(true);
      expect(loaded.models?.providers?.myimages?.baseUrl).toBe("https://images.example/v1");
    });
  });
});
