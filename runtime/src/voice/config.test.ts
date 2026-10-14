/**
 * The coverage the voice-config move owes: `plugin/src/voice-config.ts` had
 * none at all, and every one of its behaviours is reachable from an operator
 * action -- the Voice settings page writes through `setAgentVoiceConfig`, the
 * call runtime reads its defaults through `getAgentVoiceConfig`, and
 * `hasVoiceBotUrl` is what `voice.config.get` reports to the UI as
 * `voiceEnabled`.
 *
 * The URL memo is deliberate ("restart the runtime to pick up edits"), so it is
 * pinned as a memo rather than treated as a bug: the second call must NOT read
 * the file again.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getAgentVoiceConfig,
  getVoiceBotPublicUrl,
  getVoiceBotUrl,
  hasVoiceBotUrl,
  resetVoiceBotUrlCacheForTests,
  setAgentVoiceConfig,
} from "./config.js";

let root: string;
const saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in saved)) {
    saved[name] = process.env[name];
  }
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

function writeConfig(value: unknown): void {
  writeFileSync(path.join(root, "1p.json"), JSON.stringify(value), "utf8");
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "player-one-voice-config-"));
  setEnv("PLAYER_ONE_STATE_DIR", root);
  setEnv("PLAYER_ONE_CONFIG_PATH", undefined);
  setEnv("VOICE_BOT_URL", undefined);
  setEnv("VOICE_BOT_PUBLIC_URL", undefined);
  resetVoiceBotUrlCacheForTests();
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  resetVoiceBotUrlCacheForTests();
  rmSync(root, { recursive: true, force: true });
});

describe("voice-bot URLs", () => {
  it("prefers the environment over the config file", () => {
    writeConfig({ voice: { botUrl: "https://from-config", publicBotUrl: "https://public-config" } });
    setEnv("VOICE_BOT_URL", "  https://from-env  ");
    setEnv("VOICE_BOT_PUBLIC_URL", "https://public-env");
    expect(getVoiceBotUrl()).toBe("https://from-env");
    expect(getVoiceBotPublicUrl()).toBe("https://public-env");
  });

  it("falls back to the config file, trimming the value", () => {
    writeConfig({ voice: { botUrl: "  https://bot  ", publicBotUrl: "  https://public  " } });
    expect(getVoiceBotUrl()).toBe("https://bot");
    expect(getVoiceBotPublicUrl()).toBe("https://public");
  });

  it("answers undefined when neither the environment nor the config has one", () => {
    writeConfig({ voice: {} });
    expect(getVoiceBotUrl()).toBeUndefined();
    expect(hasVoiceBotUrl()).toBe(false);
    // Control: the same reader on the same file answers once the key is there.
    resetVoiceBotUrlCacheForTests();
    writeConfig({ voice: { botUrl: "https://bot" } });
    expect(getVoiceBotUrl()).toBe("https://bot");
    expect(hasVoiceBotUrl()).toBe(true);
  });

  it("survives a missing or unparseable config file", () => {
    expect(getVoiceBotUrl()).toBeUndefined();
    resetVoiceBotUrlCacheForTests();
    writeFileSync(path.join(root, "1p.json"), "{not json", "utf8");
    expect(getVoiceBotUrl()).toBeUndefined();
    expect(getVoiceBotPublicUrl()).toBeUndefined();
  });

  it("memoises the file read, which is why a config edit needs a restart", () => {
    writeConfig({ voice: { botUrl: "https://first" } });
    expect(getVoiceBotUrl()).toBe("https://first");
    writeConfig({ voice: { botUrl: "https://second" } });
    // Pinned as it is, not as it might be: the doc comment says a restart is
    // what picks an edit up, and the tunnel is built once from this answer.
    expect(getVoiceBotUrl()).toBe("https://first");
    resetVoiceBotUrlCacheForTests();
    expect(getVoiceBotUrl()).toBe("https://second");
  });

  it("memoises an absent value too, so a missing key is not re-read every turn", () => {
    writeConfig({ voice: {} });
    expect(getVoiceBotUrl()).toBeUndefined();
    writeConfig({ voice: { botUrl: "https://late" } });
    expect(getVoiceBotUrl()).toBeUndefined();
  });
});

describe("per-agent voice config", () => {
  const workspace = () => path.join(root, "ws-support");

  beforeEach(() => {
    writeConfig({ agents: { list: [{ id: "support", workspace: workspace() }] } });
  });

  it("reads voice-config.json out of the agent's configured workspace", () => {
    mkdirSync(workspace(), { recursive: true });
    writeFileSync(
      path.join(workspace(), "voice-config.json"),
      JSON.stringify({ ttsProvider: "openai", ttsVoiceId: "alloy" }),
      "utf8",
    );
    expect(getAgentVoiceConfig("support")).toEqual({
      ttsProvider: "openai",
      ttsVoiceId: "alloy",
    });
  });

  it("answers null when the file is absent or unreadable, never throws", () => {
    expect(getAgentVoiceConfig("support")).toBeNull();
    mkdirSync(workspace(), { recursive: true });
    writeFileSync(path.join(workspace(), "voice-config.json"), "{not json", "utf8");
    expect(getAgentVoiceConfig("support")).toBeNull();
  });

  it("creates the workspace and stamps updatedAt on the first write", () => {
    const before = Date.now();
    const saved = setAgentVoiceConfig("support", { ttsProvider: "elevenlabs" });
    expect(saved.ttsProvider).toBe("elevenlabs");
    expect(Date.parse(saved.updatedAt!)).toBeGreaterThanOrEqual(before - 1000);
    // On disk, pretty-printed with a trailing newline, and readable back.
    const raw = readFileSync(path.join(workspace(), "voice-config.json"), "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(getAgentVoiceConfig("support")).toEqual(saved);
  });

  it("merges a patch over the stored config and skips empty values", () => {
    setAgentVoiceConfig("support", {
      ttsProvider: "openai",
      ttsVoiceId: "alloy",
      ttsSpeed: 1.2,
    });
    const merged = setAgentVoiceConfig("support", {
      ttsVoiceId: "verse",
      // Each of these three must be IGNORED rather than stored or cleared: the
      // settings form sends the whole shape and leaves untouched fields empty.
      ttsProvider: undefined,
      ttsModel: "",
      sttProvider: null as unknown as string,
    });
    expect(merged).toMatchObject({
      ttsProvider: "openai",
      ttsVoiceId: "verse",
      ttsSpeed: 1.2,
    });
    expect(merged.ttsModel).toBeUndefined();
    expect(merged.sttProvider).toBeUndefined();
  });

  it("removes only the fields a write names for removal", () => {
    setAgentVoiceConfig("support", { ttsProvider: "elevenlabs", ttsModel: "stored-speech", ttsVoiceId: "voice-1" });
    const next = setAgentVoiceConfig("support", { ttsProvider: "openai" }, undefined, { remove: ["ttsModel"] });
    expect(next).toMatchObject({ ttsProvider: "openai", ttsVoiceId: "voice-1" });
    expect(next.ttsModel).toBeUndefined();
    expect(getAgentVoiceConfig("support")?.ttsModel).toBeUndefined();
  });

  it("refuses to configure the Engram agent, by name and by message", () => {
    expect(() => setAgentVoiceConfig("engram", { ttsProvider: "openai" })).toThrow(
      "protected_system_agent: Engram voice configuration is fixed",
    );
    // Control: the identical call on an ordinary agent writes.
    expect(setAgentVoiceConfig("support", { ttsProvider: "openai" }).ttsProvider).toBe("openai");
  });

  it("honours an explicit stateDir over the ambient one", () => {
    const other = mkdtempSync(path.join(tmpdir(), "player-one-voice-other-"));
    try {
      writeFileSync(
        path.join(other, "1p.json"),
        JSON.stringify({ agents: { list: [{ id: "support", workspace: path.join(other, "ws") }] } }),
        "utf8",
      );
      setAgentVoiceConfig("support", { ttsProvider: "elevenlabs" }, other);
      expect(getAgentVoiceConfig("support", other)?.ttsProvider).toBe("elevenlabs");
      // The ambient state dir's agent is untouched, which is what makes the
      // argument meaningful rather than decorative.
      expect(getAgentVoiceConfig("support")).toBeNull();
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});
