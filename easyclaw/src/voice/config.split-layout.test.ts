/**
 * The two legs of the voice-config path defect, pinned on the layout that
 * exposed it: a state directory and a config home that are not the same place.
 *
 * That is not an exotic layout, it is every tenant. On k8s the state directory
 * is a mounted volume (`OPENCLAW_STATE_DIR=/data/state`) and the live config is
 * addressed by `OPENCLAW_CONFIG_PATH` elsewhere. The old code did neither of
 * these things through the right authority:
 *
 * 1. It read `path.join(stateDir, "openclaw.json")` instead of the canon's
 *    `resolveEasyConfigPath()`, so on such a host it read a file that is not
 *    the live config -- usually absent, so the read threw.
 * 2. It then fell back to `path.join(workspacesDir, agentId)`, a directory the
 *    rest of the platform does not consider that agent's workspace. The
 *    authority (`resolveAgentWorkspaceDir`) answers `<stateDir>/workspace-<id>`
 *    for a non-default agent.
 *
 * Together they mean `voice-config.json` was read and written somewhere nothing
 * else looks: a voice preference saved from the settings page and then not
 * found by the call that should use it.
 *
 * Every expectation here is computed from the authority itself, never restated,
 * so the pin cannot drift away from the module it is guarding.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAgentWorkspaceDir } from "../agents/agent-scope.js";
import { resolveEasyWorkspacesDir } from "../canon/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getAgentVoiceConfig, setAgentVoiceConfig } from "./config.js";

let stateDir: string;
let configHome: string;
const saved: Record<string, string | undefined> = {};

function setEnv(name: string, value: string | undefined): void {
  if (!(name in saved)) saved[name] = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function writeConfigAt(file: string, config: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(config), "utf8");
}

const AGENT = "support";

beforeEach(() => {
  stateDir = mkdtempSync(path.join(tmpdir(), "easy-voice-state-"));
  configHome = mkdtempSync(path.join(tmpdir(), "easy-voice-confighome-"));
  // The k8s shape: state on a mounted volume, config addressed elsewhere.
  setEnv("OPENCLAW_STATE_DIR", stateDir);
  setEnv("OPENCLAW_CONFIG_PATH", path.join(configHome, "openclaw.json"));
});

afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(configHome, { recursive: true, force: true });
});

describe("the config file is the canon's, not <stateDir>/openclaw.json", () => {
  it("reads the agent's workspace from the config the canon names", () => {
    const live = path.join(configHome, "ws-from-live-config");
    const decoy = path.join(stateDir, "ws-from-decoy");
    // The live config, where OPENCLAW_CONFIG_PATH says it is.
    writeConfigAt(path.join(configHome, "openclaw.json"), {
      agents: { list: [{ id: AGENT, workspace: live }] },
    });
    // A decoy at the path the old code built by hand. If it is ever read, the
    // assertions below land on the wrong directory and say so.
    writeConfigAt(path.join(stateDir, "openclaw.json"), {
      agents: { list: [{ id: AGENT, workspace: decoy }] },
    });

    mkdirSync(live, { recursive: true });
    writeFileSync(
      path.join(live, "voice-config.json"),
      JSON.stringify({ ttsProvider: "openai" }),
      "utf8",
    );
    mkdirSync(decoy, { recursive: true });
    writeFileSync(
      path.join(decoy, "voice-config.json"),
      JSON.stringify({ ttsProvider: "decoy" }),
      "utf8",
    );

    expect(getAgentVoiceConfig(AGENT)?.ttsProvider).toBe("openai");
  });

  it("writes into the live config's workspace, so the settings page and the call agree", () => {
    const live = path.join(configHome, "ws-write");
    writeConfigAt(path.join(configHome, "openclaw.json"), {
      agents: { list: [{ id: AGENT, workspace: live }] },
    });
    setAgentVoiceConfig(AGENT, { ttsVoiceId: "alloy" });
    // A round trip alone proves nothing: the old code wrote and read the same
    // wrong directory. Assert the BYTES landed under the live config's
    // workspace, on disk, where the settings page and the call both look.
    expect(existsSync(path.join(live, "voice-config.json"))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(live, "voice-config.json"), "utf8"))).toMatchObject({
      ttsVoiceId: "alloy",
    });
    expect(getAgentVoiceConfig(AGENT)?.ttsVoiceId).toBe("alloy");
  });
});

describe("the workspace is the authority's, never workspaces/<agentId>", () => {
  it("uses resolveAgentWorkspaceDir when the agent has no configured workspace", () => {
    const config = { agents: { list: [{ id: AGENT }] } } as OpenClawConfig;
    writeConfigAt(path.join(configHome, "openclaw.json"), config);

    const authority = resolveAgentWorkspaceDir(config, AGENT);
    const localInvention = path.join(resolveEasyWorkspacesDir(), AGENT);
    // The premise of the whole case: the two answers really do differ here, so
    // a pass cannot be an accident of them coinciding.
    expect(authority).not.toBe(localInvention);

    setAgentVoiceConfig(AGENT, { ttsProvider: "elevenlabs" });
    expect(getAgentVoiceConfig(AGENT)?.ttsProvider).toBe("elevenlabs");
    // Written where the authority says, and NOT where the old fallback said.
    expect(getAgentVoiceConfig(AGENT)).not.toBeNull();
    expect(() => rmSync(path.join(authority, "voice-config.json"))).not.toThrow();
    expect(getAgentVoiceConfig(AGENT)).toBeNull();
  });

  it("falls back to the authority's answer even when no config can be read", () => {
    // No config file anywhere: the old code fell through to
    // `workspaces/<agentId>`; the authority's default decides now.
    const authority = resolveAgentWorkspaceDir({} as OpenClawConfig, AGENT);
    expect(authority).not.toBe(path.join(resolveEasyWorkspacesDir(), AGENT));

    setAgentVoiceConfig(AGENT, { sttLanguage: "en" });
    expect(getAgentVoiceConfig(AGENT)?.sttLanguage).toBe("en");
    rmSync(path.join(authority, "voice-config.json"));
    expect(getAgentVoiceConfig(AGENT)).toBeNull();
  });
});

describe("the unsplit layout is unchanged", () => {
  it("answers exactly as before when the config sits under the state dir", () => {
    // This is mai, and it is why the fix is invisible there: with no
    // OPENCLAW_CONFIG_PATH the canon resolves to <stateDir>/openclaw.json,
    // which is the path the old code built by hand.
    setEnv("OPENCLAW_CONFIG_PATH", undefined);
    const ws = path.join(stateDir, "ws-plain");
    writeConfigAt(path.join(stateDir, "openclaw.json"), {
      agents: { list: [{ id: AGENT, workspace: ws }] },
    });
    setAgentVoiceConfig(AGENT, { ttsModel: "gpt-4o-mini-tts" });
    expect(getAgentVoiceConfig(AGENT)?.ttsModel).toBe("gpt-4o-mini-tts");
    expect(
      getAgentVoiceConfig(AGENT, stateDir)?.ttsModel,
    ).toBe("gpt-4o-mini-tts");
  });
});
