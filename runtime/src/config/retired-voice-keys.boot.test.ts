/**
 * An instance whose stored config still holds voice's retired key and
 * endpoint settings boots and simply loses them (plan one-provider-connection,
 * phase 6). This runs the gateway boot's own steps (server.impl.ts) on a real
 * file: read for write, find the legacy entries, migrate, write through the
 * config transaction, read again. The retired settings sit everywhere voice
 * read them from (spoken replies, Discord's voice and one Discord account's,
 * Talk and one Talk provider, the telephony plugin's speech and Realtime
 * keys), as plain values and as Vault references, beside the settings that
 * must survive.
 */
import fs from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { sanitizeConfigForBoot } from "./boot-sanitize.js";
import { findLegacyConfigIssues } from "./legacy.js";
import { retiredVoiceKeysIn, stripRetiredVoiceKeys } from "./retired-voice-keys.js";
import { withTempHome, writePlayerOneConfig } from "./test-helpers.js";

const { loadConfig, migrateLegacyConfig, readConfigFileSnapshot, readConfigFileSnapshotForWrite, writeConfigFile } =
  await vi.importActual<typeof import("./config.js")>("./config.js");

// Inert fixture values, never real keys.
const PLAIN_KEY = "fixture-stale-voice-key"; // secret-scan-ok: inert fixture
const VAULT_REF = { source: "vault", provider: "player-one", id: "fixture-voice-item" } as const;
const STALE_HOST = "speech-proxy.example";

const STORED = {
  messages: {
    tts: {
      provider: "elevenlabs",
      elevenlabs: { apiKey: PLAIN_KEY, baseUrl: `https://${STALE_HOST}`, voiceId: "fixture-voice" },
      openai: { apiKey: VAULT_REF, baseUrl: `https://${STALE_HOST}/v1`, voice: "alloy" },
    },
  },
  channels: {
    discord: {
      enabled: false,
      voice: { enabled: true, tts: { openai: { apiKey: PLAIN_KEY, model: "fixture-speech" } } },
      accounts: { work: { voice: { tts: { elevenlabs: { apiKey: VAULT_REF, voiceId: "fixture-work-voice" } } } } },
    },
  },
  talk: {
    apiKey: PLAIN_KEY,
    provider: "elevenlabs",
    providers: {
      elevenlabs: { apiKey: VAULT_REF, baseUrl: `https://${STALE_HOST}`, voiceId: "fixture-talk-voice" },
    },
  },
  plugins: {
    entries: {
      "voice-call": {
        enabled: false,
        config: {
          tts: { provider: "openai", openai: { apiKey: PLAIN_KEY, voice: "alloy" } },
          streaming: { enabled: true, openaiApiKey: VAULT_REF, sttModel: "fixture-live" },
        },
      },
    },
  },
};

describe("booting on a config that still holds voice's retired settings", () => {
  it("migrates them away on the boot's own path, keeps the other settings, and the config then loads clean", async () => {
    await withTempHome(async (home) => {
      const configPath = await writePlayerOneConfig(home, STORED);

      const initial = await readConfigFileSnapshotForWrite();
      // The strict schemas would refuse these keys; the boot sees them as legacy entries to migrate.
      expect(initial.snapshot.legacyIssues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining([
          "messages.tts",
          "channels.discord",
          "talk.apiKey",
          "talk.providers",
          "plugins.entries.voice-call.config.tts.openai.apiKey",
          "plugins.entries.voice-call.config.streaming.openaiApiKey",
        ]),
      );

      const { config: migrated, changes } = migrateLegacyConfig(initial.snapshot.parsed);
      expect(migrated).not.toBeNull();
      const log = changes.join("\n");
      for (const path of [
        "messages.tts.elevenlabs.apiKey",
        "messages.tts.openai.baseUrl",
        "channels.discord.voice.tts.openai.apiKey",
        "channels.discord.accounts.work.voice.tts.elevenlabs.apiKey",
        "talk.apiKey",
        "talk.providers.elevenlabs.baseUrl",
        "plugins.entries.voice-call.config.tts.openai.apiKey",
        "plugins.entries.voice-call.config.streaming.openaiApiKey",
      ]) {
        expect(log, path).toContain(path);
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
      expect(onDisk).not.toContain('"openaiApiKey"');

      const loaded = loadConfig();
      expect(loaded.messages?.tts).toMatchObject({
        provider: "elevenlabs",
        elevenlabs: { voiceId: "fixture-voice" },
        openai: { voice: "alloy" },
      });
      const discordSpeech = loaded.channels?.discord?.voice?.tts?.openai;
      expect(discordSpeech).toMatchObject({ model: "fixture-speech" });
      expect(discordSpeech).not.toHaveProperty("apiKey");
      const accountSpeech = loaded.channels?.discord?.accounts?.work?.voice?.tts?.elevenlabs;
      expect(accountSpeech).toMatchObject({ voiceId: "fixture-work-voice" });
      expect(accountSpeech).not.toHaveProperty("apiKey");
      expect(loaded.talk?.providers?.elevenlabs).toEqual({ voiceId: "fixture-talk-voice" });
      expect(loaded.talk).not.toHaveProperty("apiKey");
      expect(loaded.plugins?.entries?.["voice-call"]?.config).toMatchObject({
        tts: { provider: "openai", openai: { voice: "alloy" } },
        streaming: { enabled: true, sttModel: "fixture-live" },
      });
    });
  });
});

describe("a boot that must drop the retired settings itself", () => {
  it("drops each key at its own path, never the block around it", () => {
    // As when the migration cannot reach a key (one in an $include, a write
    // that failed): the boot sanitizer's own drops, before the config is used.
    const result = sanitizeConfigForBoot(structuredClone(STORED));
    expect(result).not.toBeNull();
    const retired = retiredVoiceKeysIn(structuredClone(STORED)).map((entry) => entry.path);
    expect(result!.droppedPaths.toSorted()).toEqual(retired.toSorted());
    // Talk's provider entry and the telephony plugin's blocks keep everything else.
    // (The plugin's config is not in the core schema: each key has a legacy rule at its own path.)
    expect(result!.config.talk?.providers?.elevenlabs).toEqual({ voiceId: "fixture-talk-voice" });
    expect(result!.config.plugins?.entries?.["voice-call"]?.config).toMatchObject({
      tts: { provider: "openai", openai: { voice: "alloy" } },
      streaming: { enabled: true, sttModel: "fixture-live" },
    });
  });
});

describe("the telephony plugin's retired keys", () => {
  it("each has a legacy rule at its own path, so a boot drops that key and never its block", () => {
    const config = {
      plugins: {
        entries: {
          "voice-call": {
            config: {
              tts: {
                elevenlabs: { apiKey: PLAIN_KEY, baseUrl: `https://${STALE_HOST}` },
                openai: { apiKey: VAULT_REF, baseUrl: `https://${STALE_HOST}/v1` },
              },
              streaming: { openaiApiKey: PLAIN_KEY },
            },
          },
        },
      },
    };
    const retired = retiredVoiceKeysIn(config, "plugins").map((entry) => entry.path);
    expect(retired).toHaveLength(5);
    expect(
      findLegacyConfigIssues(config)
        .map((issue) => issue.path)
        .toSorted(),
    ).toEqual(retired.toSorted());
  });
});

describe("the retired voice settings, by path", () => {
  it("names each with the feature it served, and strips only those", () => {
    const root = structuredClone(STORED);
    const found = retiredVoiceKeysIn(root);
    expect(found.filter((entry) => entry.feature === "realtime-transcription").map((entry) => entry.path)).toEqual([
      "plugins.entries.voice-call.config.streaming.openaiApiKey",
    ]);
    expect(found.filter((entry) => entry.feature === "speech")).toHaveLength(10);
    // A root names only its own block.
    expect(retiredVoiceKeysIn(root, "talk").map((entry) => entry.path)).toEqual([
      "talk.apiKey",
      "talk.providers.elevenlabs.apiKey",
      "talk.providers.elevenlabs.baseUrl",
    ]);
    expect(stripRetiredVoiceKeys(root)).toHaveLength(11);
    expect(retiredVoiceKeysIn(root)).toEqual([]);
    expect(root.talk).toEqual({ provider: "elevenlabs", providers: { elevenlabs: { voiceId: "fixture-talk-voice" } } });
    // A second pass changes nothing.
    expect(stripRetiredVoiceKeys(root)).toEqual([]);
  });

  it("ignores a hostile or malformed shape without throwing", () => {
    for (const root of [null, "talk", [], { talk: [] }, { messages: { tts: "x" } }, { plugins: { entries: null } }]) {
      expect(retiredVoiceKeysIn(root)).toEqual([]);
    }
    // A prototype key in a Talk provider id is a provider id like any other, read as an own property only.
    const polluted = JSON.parse('{"talk":{"providers":{"__proto__":{"apiKey":"x"}}}}');
    expect(() => stripRetiredVoiceKeys(polluted)).not.toThrow();
    expect(({} as Record<string, unknown>).apiKey).toBeUndefined();
  });
});
