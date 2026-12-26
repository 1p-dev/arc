/**
 * One voice explanation judges five lists, each row against the accounts store. Every one of those loaded the store
 * again, a copy each time, and the Voice page asks per agent, so on an installation with about a hundred agents the
 * gateway spent seconds on it. One explanation now loads it once and says exactly what it said before.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { placeKindRows } from "../../test-utils/kind-lists.js";
import type { AgentVoiceConfig } from "../config.js";

const scope = vi.hoisted(() => ({ shared: true }));
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles/store.js")>();
  return {
    ...actual,
    // `shared` false runs the same work with no scope, as it ran before: every reader loads its own copy.
    withAuthProfileStoreReadScope: (fn: () => unknown) =>
      scope.shared ? actual.withAuthProfileStoreReadScope(fn) : fn(),
  };
});

const { clearRuntimeAuthProfileStoreSnapshots, ensuredAuthProfileStoreLoadCount, saveAuthProfileStore } =
  await import("../../agents/auth-profiles/store.js");
const { explainAgentVoice } = await import("./explain.js");

const OPERATOR = { turnContext: { outside: false, unattended: false } };

let dir: string;
let previousStateDir: string | undefined;

/** Two services that can speak, one kept out of automatic use, and one whose rest has just ended. */
function accounts(): AuthProfileStore {
  const key = (provider: string) => ({ type: "api_key" as const, provider, key: "test-only-key" }); // secret-scan-ok: fixture
  return {
    version: 1,
    profiles: {
      "elevenlabs:default": key("elevenlabs"),
      "openai:default": key("openai"),
      "openai:second": key("openai"),
      "xai:default": key("xai"),
    },
    accountPlace: { "xai:default": "not_routable" },
    usageStats: { "openai:default": { cooldownUntil: Date.now() - 1_000, errorCount: 2 } },
  };
}

beforeEach(async () => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-explain-"));
  process.env.PLAYER_ONE_STATE_DIR = dir;
  clearRuntimeAuthProfileStoreSnapshots();
  saveAuthProfileStore(accounts());
  await placeKindRows({});
});

afterEach(() => {
  scope.shared = true;
  clearRuntimeAuthProfileStoreSnapshots();
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

function explained(agentVoice: AgentVoiceConfig | null, shared: boolean) {
  scope.shared = shared;
  const before = ensuredAuthProfileStoreLoadCount();
  const answer = explainAgentVoice("desk", { cfg: {}, agentVoice, supports: () => true, ...OPERATOR });
  return { answer: JSON.stringify(answer), loads: ensuredAuthProfileStoreLoadCount() - before };
}

describe("one accounts store per voice explanation", () => {
  it.each<[string, AgentVoiceConfig | null]>([
    ["an agent that follows the lists", null],
    ["a voice of its own", { ttsProvider: "elevenlabs", ttsVoiceId: "willow" }],
    ["fast calls", { callMode: "realtime" }],
    ["fast calls on a service it names", { callMode: "realtime", realtimeProvider: "xai", realtimeVoice: "eve" }],
  ])("loads it once, with the same answer to the letter: %s", (_name, agentVoice) => {
    const alone = explained(agentVoice, false);
    const once = explained(agentVoice, true);
    expect(once.answer).toBe(alone.answer);
    expect(once.answer).toContain('"provider":"elevenlabs"');
    expect(alone.loads).toBeGreaterThan(5);
    expect(once.loads).toBe(1);
  });
});
