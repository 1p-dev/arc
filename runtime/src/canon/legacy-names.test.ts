import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TEST_HARNESS_PROVIDER_ID } from "../agents/test-harness/catalog.js";
import { CORE_TOOL_GROUPS } from "../agents/tool-catalog.js";
import { DYNAMIC_TOOL_SECRET_ALIAS_PREFIX } from "../agents/tools/dynamic/secret-slot-alias.js";
import { DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME } from "../browser/constants.js";
import { MANIFEST_KEY, readPackageManifestBlock } from "../compat/legacy-names.js";
import { DEV_FAKE_PROVIDER_ID } from "../dev-fake/catalog.js";
import { GATEWAY_CLIENT_IDS } from "../gateway/protocol/client-info.js";
import {
  SIDEKICK_CDP_EVENT,
  SIDEKICK_FILES_ALL_CAP_PREFIX,
  SIDEKICK_FILES_CAP_PREFIX,
  SIDEKICK_MODE_CAP_PREFIX,
  SIDEKICK_SHELL_CAP_PREFIX,
  SIDEKICK_SURFACE_CAP_PREFIX,
  SIDEKICK_TOOL_CAP_PREFIX,
} from "../infra/sidekick-contract.js";
import { APPENDED_WITHOUT_RUN_FIELD } from "../sessions/appended-without-run.js";
import { MID_TURN_MESSAGE_CUSTOM_TYPE } from "../sessions/transcript-records.js";
import { VAULT_CUTOVER_MARKER } from "../vault/migration/cutover-marker.js";
import {
  LEGACY_BROWSER_DRIVERS,
  LEGACY_BROWSER_PROFILE_NAMES,
  LEGACY_CONNECTION_ADAPTERS,
  LEGACY_CUSTOM_TYPES,
  LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX,
  LEGACY_FRONTMATTER_METADATA_KEYS,
  LEGACY_GATEWAY_CLIENT_IDS,
  LEGACY_INTERNAL_CONTEXT_MARKERS,
  LEGACY_MATTERMOST_SIGNED_CHANNEL_ID_CONTEXT_KEYS,
  LEGACY_META_TABLE,
  LEGACY_MIGRATION_MARKER_PREFIX,
  LEGACY_MODEL_IDS,
  LEGACY_NODE_CAP_PREFIXES,
  LEGACY_NODE_EVENTS,
  LEGACY_PACKAGE_MANIFEST_KEYS,
  LEGACY_PLUGIN_IDS,
  LEGACY_PLUGIN_MANIFEST_FILENAMES,
  LEGACY_PROVIDER_IDS,
  LEGACY_REF_PROVIDERS,
  LEGACY_SESSION_VERSION_KEY,
  LEGACY_SIDEKICK_KEY_PREFIXES,
  LEGACY_SIDEKICK_SURFACES,
  LEGACY_SKILL_IDS,
  LEGACY_SLACK_ACTION_ID_PREFIXES,
  LEGACY_SLACK_COMMAND_ARG_ACTION_IDS,
  LEGACY_SYSTEM_ENTRY_TYPES,
  LEGACY_TOOL_GROUPS,
  LEGACY_TRANSCRIPT_KEYS,
  LEGACY_TRANSCRIPT_ONLY_PROVIDER,
  LEGACY_VAULT_CUTOVER_MARKERS,
  LEGACY_WIRE_HEADER_PREFIXES,
  normalizeLegacyAuthProfileId,
  normalizeLegacyAuthProfileStore,
  normalizeLegacyBrowserDriver,
  normalizeLegacyBrowserProfileName,
  normalizeLegacyBrowserProfiles,
  normalizeLegacyConfig,
  normalizeLegacyGatewayClientId,
  normalizeLegacyModelRef,
  normalizeLegacyNodeCap,
  normalizeLegacyNodeCaps,
  normalizeLegacyNodeEvent,
  normalizeLegacyPluginId,
  normalizeLegacyProviderId,
  normalizeLegacyRefsDeep,
  normalizeLegacySecretRef,
  normalizeLegacySessionEntry,
  normalizeLegacySidekickKey,
  normalizeLegacySidekickSurface,
  normalizeLegacySkillId,
  normalizeLegacySkillIds,
  normalizeLegacySlackActionId,
  normalizeLegacySystemEntryType,
  normalizeLegacyToolGroup,
  normalizeLegacyVaultCutoverMarker,
  normalizeLegacyVaultPrincipalId,
} from "./legacy-names.js";
import { PLAYER_ONE_VOICE_PROVIDER_ID } from "./player-one-voice.js";
import { PLAYER_ONE_PLUGIN_MANIFEST_FILENAME } from "./plugin-manifest-filename.js";
import { legacyWireHeaderNames, AGENT_ID_HEADER } from "./wire-headers.js";

/**
 * The read-old normalizers (operator ruling 45: keep old spellings, write new
 * ones). Three things are pinned here:
 *
 *   - the right-hand side of every map is the spelling its owner writes
 *     today, so a rename of the owner fails here instead of leaving a reader
 *     that maps old data onto a name nothing reads;
 *   - each normalizer turns old data into new and leaves new data alone, as
 *     the same object, however many times it runs;
 *   - nothing that merely contains the letters, and nothing hostile, is
 *     renamed.
 */

const runtimeRoot = fileURLToPath(new URL("../../", import.meta.url));
const source = (relative: string) => readFileSync(`${runtimeRoot}${relative}`, "utf8");
const values = (map: Readonly<Record<string, string>>) => [...new Set(Object.values(map))];

describe("every new spelling is the one its owner writes", () => {
  it("provider ids", () => {
    expect(LEGACY_PROVIDER_IDS["easy-voice"]).toBe(PLAYER_ONE_VOICE_PROVIDER_ID);
    expect(LEGACY_PROVIDER_IDS["easy-dev-fake"]).toBe(DEV_FAKE_PROVIDER_ID);
    expect(LEGACY_PROVIDER_IDS["easy-test-harness"]).toBe(TEST_HARNESS_PROVIDER_ID);
    const kimi = source("src/agents/kimi-harness-config.ts");
    expect(kimi).toContain(`const PROVIDER_ALIAS = "${LEGACY_PROVIDER_IDS["easy-proxy"]}";`);
    expect(kimi).toContain(`const MODEL_ALIAS = "${LEGACY_MODEL_IDS["easy-proxy-model"]}";`);
  });

  it("shipped skills ship under every new id, and under no old one", () => {
    const shipped = (id: string) =>
      existsSync(`${runtimeRoot}assets/skills/${id}/SKILL.md`) ||
      existsSync(`${runtimeRoot}assets/skill-data/${id}/SKILL.md`);
    for (const [old, next] of Object.entries(LEGACY_SKILL_IDS)) {
      expect(shipped(next), next).toBe(true);
      expect(shipped(old), old).toBe(false);
    }
  });

  it("the renamed plugin's manifest", () => {
    const manifest = JSON.parse(source(`extensions/player-one-models/${PLAYER_ONE_PLUGIN_MANIFEST_FILENAME}`)) as {
      id: string;
    };
    expect(values(LEGACY_PLUGIN_IDS)).toEqual([manifest.id]);
  });

  it("Sidekick capabilities, events and keys", () => {
    for (const prefix of [
      SIDEKICK_MODE_CAP_PREFIX,
      SIDEKICK_TOOL_CAP_PREFIX,
      SIDEKICK_SHELL_CAP_PREFIX,
      SIDEKICK_FILES_CAP_PREFIX,
      SIDEKICK_FILES_ALL_CAP_PREFIX,
      SIDEKICK_SURFACE_CAP_PREFIX,
    ]) {
      expect(prefix.startsWith(LEGACY_NODE_CAP_PREFIXES["rider."])).toBe(true);
      expect(normalizeLegacyNodeCap(prefix.replace(/^sidekick\./, "rider."))).toBe(prefix);
    }
    expect(LEGACY_NODE_EVENTS["rider.cdp.event"]).toBe(SIDEKICK_CDP_EVENT);
    expect(source("src/gateway/server-node-events.ts")).toContain(
      `case "${LEGACY_NODE_EVENTS["rider.mode.changed"]}":`,
    );
    expect(source("src/infra/sidekick-session-lines.ts")).toContain(
      `SIDEKICK_ENTRY_TYPE = "${LEGACY_SYSTEM_ENTRY_TYPES["rider-mode-changed"]}"`,
    );
    expect(source("src/infra/sidekick-session-lines.ts")).toContain(
      `\`${LEGACY_SIDEKICK_KEY_PREFIXES["rider-mode:"]}\${`,
    );
    expect(source("src/infra/sidekick-session-lines.ts")).toContain(
      `\`${LEGACY_SIDEKICK_KEY_PREFIXES["rider-line:"]}\${`,
    );
    expect(source("src/gateway/sidekick-mode-entry.ts")).toContain(
      `\`${LEGACY_SIDEKICK_KEY_PREFIXES["rider-conn:"]}\${`,
    );
    expect(source("src/agents/bash-tools.exec-node-shell-vault.ts")).toContain(
      `\`${LEGACY_SIDEKICK_KEY_PREFIXES["rider-node:"]}\${`,
    );
    const surfaces = source("src/sessions/surface-presence.ts");
    for (const surface of values(LEGACY_SIDEKICK_SURFACES)) {
      expect(surfaces).toContain(`"${surface}"`);
    }
  });

  it("gateway client ids", () => {
    const ids = new Set<string>(Object.values(GATEWAY_CLIENT_IDS));
    for (const next of values(LEGACY_GATEWAY_CLIENT_IDS)) {
      expect(ids.has(next), next).toBe(true);
    }
  });

  it("browser profile, tool group, transcript and marker names", () => {
    expect(normalizeLegacyBrowserProfileName("easy")).toBe(DEFAULT_PLAYER_ONE_BROWSER_PROFILE_NAME);
    expect(source("src/browser/config.ts")).toContain(
      `driver: "${normalizeLegacyBrowserDriver("openclaw")}" | "existing-session"`,
    );
    for (const group of values(LEGACY_TOOL_GROUPS)) {
      expect(Object.keys(CORE_TOOL_GROUPS)).toContain(group);
    }
    // Each old transcript key and customType is the new one under the old product token.
    for (const [name, old] of Object.entries(LEGACY_TRANSCRIPT_KEYS)) {
      expect(old, name).toMatch(/^openclaw[A-Z]/);
    }
    expect(LEGACY_TRANSCRIPT_KEYS.appendedWithoutRun.replace(/^openclaw/, "playerOne")).toBe(
      APPENDED_WITHOUT_RUN_FIELD,
    );
    expect(source("src/config/sessions/types.ts")).toContain("playerOneSessionVersion?: number;");
    const renamed = (customType: string) => customType.replace(/^openclaw\./, "player-one.");
    expect(renamed(LEGACY_CUSTOM_TYPES.midTurnMessage)).toBe(MID_TURN_MESSAGE_CUSTOM_TYPE);
    expect(source("src/agents/pi-embedded-runner/run/attempt.ts")).toContain(
      `SESSIONS_YIELD_INTERRUPT_CUSTOM_TYPE = "${renamed(LEGACY_CUSTOM_TYPES.sessionsYieldInterrupt)}"`,
    );
  });

  it("stored markers, keys and manifest names", () => {
    expect(values(LEGACY_VAULT_CUTOVER_MARKERS)).toEqual([VAULT_CUTOVER_MARKER]);
    expect(readPackageManifestBlock({ openclaw: { x: 1 } })).toEqual(
      readPackageManifestBlock({ [MANIFEST_KEY]: { x: 1 } }),
    );
    expect(LEGACY_PLUGIN_MANIFEST_FILENAMES).not.toContain(PLAYER_ONE_PLUGIN_MANIFEST_FILENAME);
    expect(LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX.replace(/^easy:/, "player-one:")).toBe(
      DYNAMIC_TOOL_SECRET_ALIAS_PREFIX,
    );
  });

  it("chat platform ids, against the extensions that write them", () => {
    const blocks = source("extensions/slack/src/blocks-render.ts");
    expect(blocks).toContain(`SLACK_REPLY_BUTTON_ACTION_ID = "${normalizeLegacySlackActionId("easy:reply_button")}"`);
    expect(blocks).toContain(
      `SLACK_REPLY_SELECT_ACTION_ID = "${normalizeLegacySlackActionId("openclaw:reply_select")}"`,
    );
    expect(source("extensions/slack/src/monitor/events/interactions.ts")).toContain(
      `PLAYER_ONE_ACTION_PREFIX = "${values(LEGACY_SLACK_ACTION_ID_PREFIXES)[0]}"`,
    );
    expect(source("extensions/slack/src/monitor/slash.ts")).toContain(
      `SLACK_COMMAND_ARG_ACTION_ID = "${values(LEGACY_SLACK_COMMAND_ARG_ACTION_IDS)[0]}"`,
    );
    expect(source("extensions/mattermost/src/mattermost/interactions.ts")).toContain(
      'SIGNED_CHANNEL_ID_CONTEXT_KEY = "__player_one_channel_id"',
    );
    expect(LEGACY_MATTERMOST_SIGNED_CHANNEL_ID_CONTEXT_KEYS).not.toContain("__player_one_channel_id");
  });

  it("the meta table and session-version column the 1p.db migrator renames", () => {
    const schema = source("src/player-one-db/schema.ts");
    expect(LEGACY_META_TABLE).toBe("easy_meta");
    expect(LEGACY_SESSION_VERSION_KEY).toBe("easySessionVersion");
    expect(schema).toContain("CREATE TABLE IF NOT EXISTS player_one_meta");
    expect(schema).toContain("playerOneSessionVersion INTEGER");
  });
});

describe("the old spellings are exactly the ones older builds wrote", () => {
  it("pins the lists whose order is a precedence", () => {
    expect(LEGACY_REF_PROVIDERS).toEqual(["easy", "openclaw"]);
    expect(LEGACY_BROWSER_PROFILE_NAMES).toEqual(["easy", "openclaw"]);
    expect(LEGACY_BROWSER_DRIVERS).toEqual(["openclaw", "clawd"]);
    expect(LEGACY_FRONTMATTER_METADATA_KEYS).toEqual(["easy", "openclaw"]);
    expect(LEGACY_PLUGIN_MANIFEST_FILENAMES).toEqual(["easy.plugin.json", "openclaw.plugin.json"]);
    expect(LEGACY_PACKAGE_MANIFEST_KEYS).toEqual(["openclaw", "easy"]);
    expect(LEGACY_WIRE_HEADER_PREFIXES).toEqual(["x-easy-", "x-openclaw-"]);
    expect(LEGACY_INTERNAL_CONTEXT_MARKERS).toEqual([
      "Easy runtime context (internal):",
      "OpenClaw runtime context (internal):",
    ]);
    expect(LEGACY_TRANSCRIPT_ONLY_PROVIDER).toBe("openclaw");
    expect(LEGACY_MIGRATION_MARKER_PREFIX).toBe("easy_migration:");
    expect(Object.keys(LEGACY_SKILL_IDS)).toHaveLength(22);
    expect(LEGACY_TRANSCRIPT_KEYS).toEqual({
      system: "openclawSystem",
      turn: "openclawTurn",
      display: "openclawDisplay",
      abort: "openclawAbort",
      appendedWithoutRun: "openclawAppendedWithoutRun",
    });
    expect(LEGACY_CUSTOM_TYPES).toEqual({
      midTurnMessage: "openclaw.mid_turn_message",
      sessionsYieldInterrupt: "openclaw.sessions_yield_interrupt",
    });
    expect(LEGACY_CONNECTION_ADAPTERS).toEqual({ "easy-test-service": "player-one-test-service" });
    expect(LEGACY_DYNAMIC_TOOL_SECRET_ALIAS_PREFIX).toBe("easy:dynamic-tool-secret:");
    expect(LEGACY_MATTERMOST_SIGNED_CHANNEL_ID_CONTEXT_KEYS).toEqual(["__easy_channel_id", "__openclaw_channel_id"]);
  });

  it("no map sends an old spelling to itself or to another old spelling", () => {
    const maps = [
      LEGACY_PROVIDER_IDS,
      LEGACY_MODEL_IDS,
      LEGACY_SKILL_IDS,
      LEGACY_PLUGIN_IDS,
      LEGACY_SIDEKICK_SURFACES,
      LEGACY_SYSTEM_ENTRY_TYPES,
      LEGACY_GATEWAY_CLIENT_IDS,
      LEGACY_TOOL_GROUPS,
      LEGACY_VAULT_CUTOVER_MARKERS,
      LEGACY_NODE_EVENTS,
    ];
    for (const map of maps) {
      for (const [old, next] of Object.entries(map)) {
        expect(next, old).not.toBe(old);
        expect(Object.hasOwn(map, next), `${old} -> ${next}`).toBe(false);
      }
    }
  });
});

describe("references (D2)", () => {
  it("reads an old native vault or connection ref as ours", () => {
    expect(normalizeLegacySecretRef({ source: "vault", provider: "easy", id: "item-1" })).toEqual({
      source: "vault",
      provider: "player-one",
      id: "item-1",
    });
    expect(normalizeLegacySecretRef({ source: "vault", provider: "openclaw", id: "item-1" })).toEqual({
      source: "vault",
      provider: "player-one",
      id: "item-1",
    });
    expect(
      normalizeLegacySecretRef({ source: "connection", provider: "easy", adapter: "easy-test-service", id: "c1" }),
    ).toEqual({ source: "connection", provider: "player-one", adapter: "player-one-test-service", id: "c1" });
  });

  it("returns a new ref, an alias ref and a near miss as the same object", () => {
    const ours = { source: "vault", provider: "player-one", id: "item-1" };
    const alias = { source: "env", provider: "easy", id: "OPENAI_API_KEY" };
    const extraKey = { source: "vault", provider: "easy", id: "item-1", note: "x" };
    const emptyId = { source: "vault", provider: "easy", id: " " };
    const capital = { source: "vault", provider: "Easy", id: "item-1" };
    for (const value of [ours, alias, extraKey, emptyId, capital]) {
      expect(normalizeLegacySecretRef(value)).toBe(value);
    }
  });

  it("walks a whole structure, copying only the path to a change", () => {
    const untouched = { keep: [1, 2, 3] };
    const config = {
      untouched,
      channels: { slack: { botToken: { source: "vault", provider: "easy", id: "slack" } } },
      list: [{ apiKey: { source: "vault", provider: "openclaw", id: "a" } }, "text"],
    };
    const out = normalizeLegacyRefsDeep(config);
    expect(out).not.toBe(config);
    expect(out.untouched).toBe(untouched);
    expect(out.channels.slack.botToken.provider).toBe("player-one");
    expect((out.list[0] as { apiKey: { provider: string } }).apiKey.provider).toBe("player-one");
    expect(config.channels.slack.botToken.provider).toBe("easy");
    expect(normalizeLegacyRefsDeep(out)).toBe(out);
  });

  it("keeps a stored __proto__ key a key, and stops at a hostile depth", () => {
    const hostile = JSON.parse('{"__proto__": {"ref": {"source": "vault", "provider": "easy", "id": "x"}}}') as object;
    const out = normalizeLegacyRefsDeep(hostile) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).ref).toBeUndefined();

    let deep: Record<string, unknown> = { source: "vault", provider: "easy", id: "deep" };
    for (let i = 0; i < 200; i += 1) {
      deep = { next: deep };
    }
    expect(() => normalizeLegacyRefsDeep(deep)).not.toThrow();
  });
});

describe("providers, models and profile ids (D3)", () => {
  it("maps ids, refs and profile ids by their provider part", () => {
    expect(normalizeLegacyProviderId("easy-voice")).toBe("player-one-voice");
    expect(normalizeLegacyModelRef("easy-dev-fake/fast")).toBe("player-one-dev-fake/fast");
    expect(normalizeLegacyModelRef("easy-proxy/easy-proxy-model")).toBe("player-one-proxy/player-one-proxy-model");
    expect(normalizeLegacyAuthProfileId("easy-voice:platform")).toBe("player-one-voice:platform");
    expect(normalizeLegacyVaultPrincipalId("provider:easy-voice")).toBe("provider:player-one-voice");
  });

  it("leaves everything else alone", () => {
    for (const id of ["easy", "openclaw", "openai", "player-one-voice", "easy-voices", "my-easy-voice"]) {
      expect(normalizeLegacyProviderId(id)).toBe(id);
    }
    const ref = "openai/gpt-5";
    expect(normalizeLegacyModelRef(ref)).toBe(ref);
    expect(normalizeLegacyModelRef("openrouter/easy-voice/x")).toBe("openrouter/easy-voice/x");
    // The stored Groq id is found by its own spelling at boot, never renamed.
    expect(normalizeLegacyAuthProfileId("groq:easy-infrastructure")).toBe("groq:easy-infrastructure");
    expect(normalizeLegacyVaultPrincipalId("agent:easy-voice")).toBe("agent:easy-voice");
  });
});

describe("skills, plugins, tool groups", () => {
  it("maps old ids and drops the duplicates a rename makes", () => {
    expect(normalizeLegacySkillId("easy-system")).toBe("player-one-system");
    expect(normalizeLegacySkillId("rider-router")).toBe("sidekick-router");
    expect(normalizeLegacySkillIds(["easy-ui", "player-one-ui", "fold-api"])).toEqual(["player-one-ui", "fold-api"]);
    const fresh = ["player-one-ui", "fold-api"];
    expect(normalizeLegacySkillIds(fresh)).toBe(fresh);
    expect(normalizeLegacyPluginId("easy-models")).toBe("player-one-models");
    expect(normalizeLegacyToolGroup("group:openclaw")).toBe("group:player-one");
    expect(normalizeLegacyToolGroup("group:openclaws")).toBe("group:openclaws");
  });
});

describe("Sidekick and clients (D7)", () => {
  it("maps surfaces, entry types, keys, caps, events and client ids", () => {
    expect(normalizeLegacySidekickSurface("rider-browser")).toBe("sidekick-browser");
    expect(normalizeLegacySystemEntryType("rider-mode-changed")).toBe("sidekick-mode-changed");
    expect(normalizeLegacySidekickKey("rider-mode:node-1")).toBe("sidekick-mode:node-1");
    expect(normalizeLegacySidekickKey("rider-line:node-1:down")).toBe("sidekick-line:node-1:down");
    expect(normalizeLegacyNodeCaps(["rider.mode:observe", "sidekick.mode:observe", "vault.substitute"])).toEqual([
      "sidekick.mode:observe",
      "vault.substitute",
    ]);
    expect(normalizeLegacyNodeEvent("rider.mode.changed")).toBe("sidekick.mode.changed");
    expect(normalizeLegacyGatewayClientId("easy-control-ui")).toBe("player-one-control-ui");
    expect(normalizeLegacyGatewayClientId("openclaw-control-ui")).toBe("player-one-control-ui");
  });

  it("leaves near misses alone", () => {
    expect(normalizeLegacyNodeCap("riders.mode:x")).toBe("riders.mode:x");
    expect(normalizeLegacySidekickKey("rider-modes:x")).toBe("rider-modes:x");
    expect(normalizeLegacySidekickSurface("webchat")).toBe("webchat");
    expect(normalizeLegacyGatewayClientId("cli")).toBe("cli");
  });
});

describe("browser profiles (D8, C3 to C6)", () => {
  it("keeps easy over openclaw, as the old resolver did, and maps the driver", () => {
    const easy = { cdpPort: 18800, driver: "openclaw" };
    const openclaw = { cdpPort: 18801 };
    const work = { cdpPort: 18802 };
    expect(normalizeLegacyBrowserProfiles({ openclaw, easy, work })).toEqual({
      "player-one": { cdpPort: 18800, driver: "player-one" },
      work,
    });
    expect(normalizeLegacyBrowserProfiles({ openclaw, work })).toEqual({ "player-one": openclaw, work });
  });

  it("lets a profile already under the new name win", () => {
    const ours = { cdpPort: 1 };
    expect(normalizeLegacyBrowserProfiles({ "player-one": ours, easy: { cdpPort: 2 } })).toEqual({
      "player-one": ours,
    });
    const fresh = { "player-one": ours };
    expect(normalizeLegacyBrowserProfiles(fresh)).toBe(fresh);
  });

  it("maps names in a list and the driver on its own", () => {
    expect(normalizeLegacyBrowserProfileName(" Easy ")).toBe("player-one");
    expect(normalizeLegacyBrowserProfileName("easy-work")).toBe("easy-work");
    expect(normalizeLegacyBrowserDriver("clawd")).toBe("player-one");
    expect(normalizeLegacyBrowserDriver("existing-session")).toBe("existing-session");
  });
});

describe("session entries (S1 to S7)", () => {
  it("reads an older entry as this build's", () => {
    const entry = {
      sessionId: "s",
      easySessionVersion: 1,
      modelProvider: "openclaw",
      model: "gateway-injected",
      providerOverride: "easy-dev-fake",
      modelOverride: "easy-dev-fake/fast",
      authProfileOverride: "easy-voice:platform",
      loadedSkills: ["easy-system", "player-one-system", "fold-api"],
      skillsSnapshot: { prompt: "...", skills: [{ name: "easy-ui" }] },
      origin: { surface: "rider-browser", provider: "webchat" },
      spawnedWorkspaceDir: "/home/u/.easy/workspace",
      extra: { ref: { source: "vault", provider: "easy", id: "i" } },
    };
    expect(normalizeLegacySessionEntry(entry)).toEqual({
      sessionId: "s",
      playerOneSessionVersion: 1,
      modelProvider: "player-one",
      model: "gateway-injected",
      providerOverride: "player-one-dev-fake",
      modelOverride: "player-one-dev-fake/fast",
      authProfileOverride: "player-one-voice:platform",
      loadedSkills: ["player-one-system", "fold-api"],
      origin: { surface: "sidekick-browser", provider: "webchat" },
      spawnedWorkspaceDir: "/home/u/.easy/workspace",
      extra: { ref: { source: "vault", provider: "player-one", id: "i" } },
    });
  });

  it("reads openclaw as a provider only beside a transcript-only model", () => {
    const entry = { modelProvider: "openclaw", model: "gpt-5" };
    expect(normalizeLegacySessionEntry(entry)).toBe(entry);
  });

  it("keeps a current entry, and a current snapshot, as they are", () => {
    const entry = {
      sessionId: "s",
      playerOneSessionVersion: 1,
      loadedSkills: ["player-one-system"],
      skillsSnapshot: { skills: [{ name: "player-one-ui" }] },
    };
    expect(normalizeLegacySessionEntry(entry)).toBe(entry);
  });
});

describe("auth profiles (A1 to A3)", () => {
  it("reads ids, providers, the cut-over marker and refs", () => {
    const store = {
      version: 1,
      profiles: {
        "easy-voice:platform": {
          type: "api_key",
          provider: "easy-voice",
          keyRef: { source: "vault", provider: "easy", id: "groq" },
          metadata: { vaultCutover: "easy-vault-v1" },
        },
        "groq:easy-infrastructure": { type: "api_key", provider: "groq" },
      },
      order: { "easy-voice": ["easy-voice:platform"], groq: ["groq:easy-infrastructure"] },
      lastGood: { "easy-voice": "easy-voice:platform" },
      usageStats: { "easy-voice:platform": { lastUsed: 1 } },
    };
    expect(normalizeLegacyAuthProfileStore(store)).toEqual({
      version: 1,
      profiles: {
        "player-one-voice:platform": {
          type: "api_key",
          provider: "player-one-voice",
          keyRef: { source: "vault", provider: "player-one", id: "groq" },
          metadata: { vaultCutover: "player-one-vault-v1" },
        },
        "groq:easy-infrastructure": { type: "api_key", provider: "groq" },
      },
      order: { "player-one-voice": ["player-one-voice:platform"], groq: ["groq:easy-infrastructure"] },
      lastGood: { "player-one-voice": "player-one-voice:platform" },
      usageStats: { "player-one-voice:platform": { lastUsed: 1 } },
    });
    expect(normalizeLegacyVaultCutoverMarker("player-one-vault-v1")).toBe("player-one-vault-v1");
  });

  it("returns a current store as the same object", () => {
    const store = {
      version: 1,
      profiles: { "openai:default": { type: "api_key", provider: "openai" } },
      order: { openai: ["openai:default"] },
    };
    expect(normalizeLegacyAuthProfileStore(store)).toBe(store);
  });
});

describe("values outside systems send back", () => {
  it("Slack action and callback ids", () => {
    expect(normalizeLegacySlackActionId("easy:reply_button:1")).toBe("player-one:reply_button:1");
    expect(normalizeLegacySlackActionId("openclaw:modal")).toBe("player-one:modal");
    for (const kept of ["player-one:reply_button", "easyreply", "other_app:x", "easy_cmdarg"]) {
      expect(normalizeLegacySlackActionId(kept)).toBe(kept);
    }
  });

  it("header names, accepted on read and never produced for a send", () => {
    expect(legacyWireHeaderNames(AGENT_ID_HEADER)).toEqual(["x-easy-agent-id", "x-openclaw-agent-id"]);
    expect(legacyWireHeaderNames("authorization")).toEqual([]);
  });
});

describe("idempotence across the whole surface", () => {
  it("normalizing twice is normalizing once, and the second pass returns the same object", () => {
    const fixtures: Array<[(value: never) => unknown, unknown]> = [
      [normalizeLegacySessionEntry, { easySessionVersion: 1, loadedSkills: ["easy-ui"] }],
      [normalizeLegacyAuthProfileStore, { profiles: { "easy-voice:p": { provider: "easy-voice" } } }],
      [normalizeLegacyConfig, { browser: { defaultProfile: "easy" }, plugins: { allow: ["easy-models"] } }],
      [normalizeLegacyBrowserProfiles, { openclaw: { driver: "clawd" } }],
      [normalizeLegacyRefsDeep, [{ source: "vault", provider: "easy", id: "x" }]],
    ];
    for (const [normalize, fixture] of fixtures) {
      const once = normalize(fixture as never);
      expect(once).not.toBe(fixture);
      expect(normalize(once as never)).toBe(once);
    }
    const strings: Array<[(value: string) => string, string]> = [
      [normalizeLegacyProviderId, "easy-voice"],
      [normalizeLegacyModelRef, "easy-voice/whisper"],
      [normalizeLegacyAuthProfileId, "easy-voice:x"],
      [normalizeLegacySkillId, "easy-ui"],
      [normalizeLegacyPluginId, "easy-models"],
      [normalizeLegacyNodeCap, "rider.tool:shell"],
      [normalizeLegacySlackActionId, "easy:reply_select"],
    ];
    for (const [normalize, value] of strings) {
      const once = normalize(value);
      expect(once).not.toBe(value);
      expect(normalize(once)).toBe(once);
    }
  });
});
