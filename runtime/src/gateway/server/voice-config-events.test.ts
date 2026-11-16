/**
 * `voice.config.changed`: every write of an agent's voice reaches the operator's pages as the agent id, so a page open
 * while the voice changes elsewhere reads it again (mai, 2026-11-16).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAgentVoiceConfig } from "../../voice/config.js";
import { wireVoiceConfigChangedEvents } from "./voice-config-events.js";

let root: string;
const previous = { state: process.env.PLAYER_ONE_STATE_DIR, config: process.env.PLAYER_ONE_CONFIG_PATH };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "player-one-voice-events-"));
  process.env.PLAYER_ONE_STATE_DIR = root;
  delete process.env.PLAYER_ONE_CONFIG_PATH;
  writeFileSync(
    path.join(root, "1p.json"),
    JSON.stringify({ agents: { list: [{ id: "nova", workspace: path.join(root, "ws-nova") }] } }),
    "utf8",
  );
});

afterEach(() => {
  for (const [name, value] of [
    ["PLAYER_ONE_STATE_DIR", previous.state],
    ["PLAYER_ONE_CONFIG_PATH", previous.config],
  ] as const) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe("voice.config.changed", () => {
  it("is broadcast with the agent's id on every write of its voice, until unwired", () => {
    const broadcast = vi.fn();
    const unwire = wireVoiceConfigChangedEvents({ broadcast });
    setAgentVoiceConfig("nova", { ttsProvider: "xai", ttsVoiceId: "eve" });
    setAgentVoiceConfig("nova", {}, undefined, { remove: ["ttsVoiceId"] });
    expect(broadcast.mock.calls).toEqual([
      ["voice.config.changed", { agentId: "nova" }],
      ["voice.config.changed", { agentId: "nova" }],
    ]);
    unwire();
    setAgentVoiceConfig("nova", { ttsSpeed: 1.1 });
    expect(broadcast).toHaveBeenCalledTimes(2);
  });
});
