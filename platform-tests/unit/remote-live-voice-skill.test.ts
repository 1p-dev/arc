/**
 * A remote live voice call (Fast voice) activates its channel skill through the
 * session's `loadedSkills`, the mechanism the speech skill used when it was
 * pinned per call (7e3498f): the call's started and ended entries carry
 * `channel-remote-live-voice`, the lifecycle pins what they carry, and the
 * prompt builder force-loads it on every later turn of the chat, where the
 * agent reads the call it was not on. A chained call carries and loads none.
 *
 * Real: the call registry, the session store (in a temp state dir), the
 * loaded-skill state and the visibility caller. Doubled: the transcript
 * writers and presence the lifecycle calls, and the skill precedence chain,
 * which here reads the skill files straight from the repo.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../..");

const { appendSystemEntryInSessionLane } = vi.hoisted(() => ({
  appendSystemEntryInSessionLane: vi.fn(async () => ({ ok: true, messageId: "m1" })),
}));

vi.mock("../../runtime/src/gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  appendSystemEntryInSessionLane,
}));

vi.mock("../../runtime/src/sessions/surface-presence.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  attachSurface: vi.fn(),
  detachSurface: vi.fn(),
}));

vi.mock("../../runtime/src/agents/routing/voice-session.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  beginVoiceRoutingSession: vi.fn(),
  endVoiceRoutingSession: vi.fn(),
}));

vi.mock("../../runtime/src/agents/skills/resolution-context.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveActiveProjectId: () => undefined,
}));

vi.mock("../../runtime/src/agents/skills/resolution.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveSkillWithContext: async (name: string) => {
    const skillFile = join(repoRoot, "runtime", "assets", "skills", name, "SKILL.md");
    return existsSync(skillFile)
      ? { dir: "", skillFile, content: readFileSync(skillFile, "utf8"), source: "global" }
      : null;
  },
  catalogSkillMeta: async () => null,
}));

vi.mock("../../runtime/src/agents/skills/sync.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getSearchIndex: () => [],
  discoverWorkspaceSkills: async () => [],
  discoverProjectSkills: async () => [],
}));

vi.mock("../../runtime/src/projects/skills-store.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  readProjectSkillsConfig: async () => ({ version: 1, forceLoaded: [], hinted: [] }),
}));

vi.mock("../../runtime/src/agents/policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAgentJailed: () => false,
}));

import { resolveStorePath, SessionStore } from "player-one/plugin-sdk/config-runtime";
import type { PromptConfig } from "../../runtime/src/agents/prompt-config/config.js";
import { resolveSkillVisibility } from "../../runtime/src/agents/skills/visibility-resolve.js";
import { getLoadedSkills } from "../../runtime/src/sessions/session-skill-state.js";
import { REMOTE_LIVE_VOICE_SKILL } from "../../runtime/src/voice/remote-live-voice.js";
import {
  buildVoiceCallStartedEntry,
  configureVoicePrimeRuntime,
  endVoiceSession,
  primeVoiceCall,
  recordVoiceCallEnded,
  startVoiceSession,
  VOICE_SKILL,
  type VoiceSessionRecord,
} from "../../runtime/src/voice/sessions.js";

/** Role defaults empty on both tiers, so the force-loaded list shows the call's skills and nothing else. */
const AGENT_ID = "engram";

let stateDir: string;
let home: string;
let previousStateDir: string | undefined;
let previousHome: string | undefined;
let workspace: string;
let sequence = 0;
let sessionKey: string;

function config(): PromptConfig {
  return {
    version: 2,
    basePrompt: { mode: "custom" },
    bootstrap: { standard: {}, custom: [] },
    plugin: { jobContext: false, skillPreload: true },
    skills: { forceLoaded: [], hinted: [] },
    tools: { forceLoaded: [], hinted: [] },
  } as PromptConfig;
}

async function seedChat(key: string): Promise<void> {
  await SessionStore.upsert(resolveStorePath(undefined, { agentId: AGENT_ID }), key, {
    sessionId: `sid-${sequence}`,
    updatedAt: Date.now(),
  } as never);
}

function fastVoiceCall(key: string): VoiceSessionRecord {
  return startVoiceSession({
    agentId: AGENT_ID,
    sessionKey: key,
    callId: `call-${sequence}`,
    sttProvider: "openai",
    ttsProvider: "openai",
    realtimeMode: true,
    realtimeProvider: "openai",
    realtimeModel: "gpt-realtime",
    realtimeVoice: "marin",
  });
}

function chainedCall(key: string): VoiceSessionRecord {
  return startVoiceSession({
    agentId: AGENT_ID,
    sessionKey: key,
    callId: `call-${sequence}`,
    sttProvider: "openai",
    ttsProvider: "openai",
    // A Realtime model alone says the call could run speech to speech; it does not.
    realtimeModel: "gpt-realtime",
  });
}

async function forceLoadedNames(): Promise<string[]> {
  const result = await resolveSkillVisibility(config(), AGENT_ID, sessionKey, workspace);
  return result.forceLoaded.map((skill) => skill.name);
}

beforeAll(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousHome = process.env.PLAYER_ONE_HOME;
  stateDir = mkdtempSync(join(tmpdir(), "remote-live-voice-state-"));
  home = mkdtempSync(join(tmpdir(), "remote-live-voice-home-"));
  mkdirSync(join(home, ".1p"), { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_HOME = home;
  workspace = join(home, "workspace");
  mkdirSync(join(workspace, "skills"), { recursive: true });
});

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  if (previousHome === undefined) delete process.env.PLAYER_ONE_HOME;
  else process.env.PLAYER_ONE_HOME = previousHome;
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  sequence += 1;
  sessionKey = `agent:${AGENT_ID}:voice:remote-${sequence}-${Math.random().toString(36).slice(2, 8)}`;
  appendSystemEntryInSessionLane.mockClear();
});

describe("the call's entries carry the channel skill", () => {
  it("a Fast voice call's started entry is one line naming the provider's voice model, and carries the skill", () => {
    const session = fastVoiceCall(sessionKey);
    try {
      const entry = buildVoiceCallStartedEntry(session);
      expect(entry.text).toBe(
        "Remote live voice call started: the OpenAI voice model (gpt-realtime) is talking with the operator, not the agent.",
      );
      expect(entry.data).toMatchObject({
        mode: "live-voice",
        event: "call-started",
        remoteLiveVoice: { provider: "openai", model: "gpt-realtime" },
        loadedSkills: [REMOTE_LIVE_VOICE_SKILL],
      });
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("a Fast voice call's ended entry is one line and carries the skill", async () => {
    const session = fastVoiceCall(sessionKey);
    endVoiceSession({ sessionKey });
    recordVoiceCallEnded(session);
    await vi.waitFor(() => expect(appendSystemEntryInSessionLane).toHaveBeenCalled());
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Remote live voice call ended: what the OpenAI voice model and the operator said is saved above, for the agent to act on.",
        data: expect.objectContaining({ event: "call-ended", loadedSkills: [REMOTE_LIVE_VOICE_SKILL] }),
      }),
    );
  });

  it("a chained call's entries carry no skill and keep their wording", async () => {
    const session = chainedCall(sessionKey);
    const started = buildVoiceCallStartedEntry(session);
    endVoiceSession({ sessionKey });
    recordVoiceCallEnded(session);
    await vi.waitFor(() => expect(appendSystemEntryInSessionLane).toHaveBeenCalled());
    expect(started.text.startsWith("Voice call started: replies on this session are now spoken aloud.")).toBe(true);
    expect(started.data).not.toHaveProperty("loadedSkills");
    const [ended] = appendSystemEntryInSessionLane.mock.calls[0] as unknown as [{ text: string; data: object }];
    expect(ended.text).toBe(
      "Voice call ended: replies are written text again. The channel-voice speech rules no longer apply.",
    );
    expect(ended.data).not.toHaveProperty("loadedSkills");
  });
});

describe("the skill on the agent's turns", () => {
  it("loads on the agent's next turn after a Fast voice call, from the chat's loadedSkills", async () => {
    await seedChat(sessionKey);
    const session = fastVoiceCall(sessionKey);
    endVoiceSession({ sessionKey });
    recordVoiceCallEnded(session);
    await vi.waitFor(() => expect(getLoadedSkills(AGENT_ID, sessionKey)).toEqual([REMOTE_LIVE_VOICE_SKILL]));

    const result = await resolveSkillVisibility(config(), AGENT_ID, sessionKey, workspace);
    expect(result.forceLoaded.map((skill) => skill.name)).toEqual([REMOTE_LIVE_VOICE_SKILL]);
    expect(result.forceLoaded[0]?.content).toContain("# Remote Live Voice");
  });

  it("is pinned when a Fast voice call starts, and the speech skill stays out while it is live", async () => {
    await seedChat(sessionKey);
    configureVoicePrimeRuntime(async () => ({ runId: "prime-1" }));
    const session = fastVoiceCall(sessionKey);
    try {
      await primeVoiceCall(session);
      await vi.waitFor(() => expect(getLoadedSkills(AGENT_ID, sessionKey)).toEqual([REMOTE_LIVE_VOICE_SKILL]));
      // Nothing the agent writes is spoken on this call, so no speech rules.
      expect(await forceLoadedNames()).toEqual([REMOTE_LIVE_VOICE_SKILL]);
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("does not load for a chained call, before, during or after it", async () => {
    await seedChat(sessionKey);
    configureVoicePrimeRuntime(async () => ({ runId: "prime-2" }));
    const session = chainedCall(sessionKey);
    await primeVoiceCall(session);
    // The chained call keeps its speech skill while it is live, as before.
    expect(await forceLoadedNames()).toEqual([VOICE_SKILL]);
    endVoiceSession({ sessionKey });
    recordVoiceCallEnded(session);
    await vi.waitFor(() => expect(appendSystemEntryInSessionLane).toHaveBeenCalled());
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    expect(getLoadedSkills(AGENT_ID, sessionKey)).toEqual([]);
    expect(await forceLoadedNames()).toEqual([]);
  });
});
