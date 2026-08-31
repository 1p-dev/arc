import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPluginLoaderAliasMap, buildPluginLoaderJitiOptions } from "../plugins/sdk-alias.js";
import { getSpeakBackMode, setSpeakBackMode } from "./conversation-modes.js";
import {
  configureVoicePrimeRuntime,
  endVoiceSession,
  getVoiceSession,
  hasActiveVoiceCall,
  primeVoiceCall,
  startVoiceSession,
} from "./sessions.js";

/**
 * The call registry and the speak-back record are ONE per process across the
 * plugin loader's second graph.
 *
 * This is the hazard the whole module was built around and the one it must not
 * lose in the move. The loader aliases `easy/plugin-sdk/*` onto `src/**` and
 * compiles it with a jiti instance of its own, so outside a dist runtime these
 * modules are evaluated twice. `voice.session.start` registers a call in one
 * evaluation while `before_prompt_build` asks `hasActiveVoiceCall` in the
 * other: two module-scoped maps would mean a live call that the prompt builder
 * cannot see, so channel-voice is never force-loaded and the agent answers a
 * spoken call in writing. Nothing raises; nothing is logged.
 *
 * The prime-runtime case is the same defect with a recorded incident behind it
 * (2026-07-15, the class documented in
 * `engram/concepts/problems/openclaw-plugin-double-evaluation.md`): a
 * hook-only evaluation registering its runner LAST must not displace the
 * gateway-bound runner that can actually issue the invisible prime.
 */

type SpeakBackModule = typeof import("./conversation-modes.js");
type VoiceSessionsModule = typeof import("./sessions.js");

let pluginGraph: SpeakBackModule;
let pluginGraphSessions: VoiceSessionsModule;
let stateDir: string;
let previousStateDir: string | undefined;

beforeAll(async () => {
  // The speak-back cases reach the real session store through the canon. Point
  // it at a scratch directory so the proof cannot read or write this machine's
  // own state.
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  stateDir = mkdtempSync(join(tmpdir(), "voice-two-graph-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;

  const modulePath = fileURLToPath(import.meta.url);
  const aliasMap = buildPluginLoaderAliasMap(modulePath);
  // Guards the premise: outside a dist runtime the loader points the SDK at
  // source, which is what puts a second copy of these modules in its graph.
  // The premise guard names a LIVE subpath: easy-voice died with chunk 23's
  // cutover, and the aliasing fact it proved is per-loader, not per-seam.
  expect(aliasMap["easy/plugin-sdk/config-runtime"]?.replace(/\\/g, "/")).toMatch(
    /\/src\/plugin-sdk\/config-runtime\.ts$/,
  );

  const jiti = createJiti(import.meta.url, {
    ...buildPluginLoaderJitiOptions(aliasMap),
    tryNative: false,
  });
  pluginGraph = (await jiti.import(
    join(dirname(modulePath), "conversation-modes.ts"),
  )) as SpeakBackModule;
  // The easy-voice seam died with chunk 23's tool cutover; the speak-back
  // proof compiles the module by path -- the same second evaluation any
  // transitive plugin-graph import gets.
  // The call/session surface left the seam with chunk 23's series (the
  // configurator with the leaf series, the rest with the http move); the
  // cross-graph registry concern is unchanged, so the proof compiles the
  // sessions MODULE by path in the same jiti -- the second evaluation any
  // transitive plugin-graph import gets.
  pluginGraphSessions = (await jiti.import(
    join(dirname(modulePath), "sessions.ts"),
  )) as VoiceSessionsModule;
});

afterAll(() => {
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  rmSync(stateDir, { recursive: true, force: true });
});

/** Per-case keys: the registry is process-global and only the gateway copy is
 *  reachable from here, so shared fixtures let one case read another's state. */
let caseId = 0;
function keys(label: string): { sessionKey: string; callId: string } {
  caseId += 1;
  const callId = `two-graph-${label}-${caseId}`;
  return { sessionKey: `agent:main:chat:${callId}`, callId };
}

describe("voice state across plugin loader module graphs", () => {
  it("loads a genuinely separate copy of the voice modules", () => {
    // Without this the rest of the file would assert nothing: identical module
    // namespaces would make every convergence check trivially true.
    expect(pluginGraphSessions.startVoiceSession).not.toBe(startVoiceSession);
    expect(pluginGraphSessions.hasActiveVoiceCall).not.toBe(hasActiveVoiceCall);
    expect(pluginGraph.setSpeakBackMode).not.toBe(setSpeakBackMode);
  });

  it("shows the plugin graph a call the gateway registered", () => {
    const { sessionKey, callId } = keys("core-to-plugin");
    startVoiceSession({ sessionKey, callId });
    try {
      // This is the live arrangement: the RPC starts the call in one graph and
      // the prompt-building hook asks the question in the other.
      expect(pluginGraphSessions.hasActiveVoiceCall(sessionKey)).toBe(true);
      expect(pluginGraphSessions.getVoiceSession({ callId })?.sessionKey).toBe(sessionKey);
    } finally {
      endVoiceSession({ sessionKey });
    }
    expect(pluginGraphSessions.hasActiveVoiceCall(sessionKey)).toBe(false);
  });

  it("shows the gateway a call the plugin graph registered", () => {
    const { sessionKey, callId } = keys("plugin-to-core");
    pluginGraphSessions.startVoiceSession({ sessionKey, callId });
    try {
      expect(hasActiveVoiceCall(sessionKey)).toBe(true);
      expect(getVoiceSession({ callId })?.sessionKey).toBe(sessionKey);
    } finally {
      // And an end from either side is an end for both.
      endVoiceSession({ sessionKey });
    }
    expect(pluginGraphSessions.hasActiveVoiceCall(sessionKey)).toBe(false);
  });

  it("keeps the gateway-bound prime runner when a hook-only graph registers later", async () => {
    const { sessionKey, callId } = keys("prime");
    const gatewayRun = vi.fn().mockResolvedValue({ runId: "gateway-bound" });
    const hookOnlyRun = vi
      .fn()
      .mockRejectedValue(
        new Error("Plugin runtime subagent methods are only available during a gateway request."),
      );

    // The order that used to break it: the usable runner first, the hook-only
    // evaluation's second, and the prime issued from the hook-only side.
    configureVoicePrimeRuntime(gatewayRun);
    pluginGraphSessions.configureVoicePrimeRuntime(hookOnlyRun);

    const session = pluginGraphSessions.startVoiceSession({ sessionKey, callId });
    try {
      await expect(pluginGraphSessions.primeVoiceCall(session)).resolves.toEqual({
        runId: "gateway-bound",
      });
      expect(hookOnlyRun).toHaveBeenCalledOnce();
      expect(gatewayRun).toHaveBeenCalledOnce();
    } finally {
      endVoiceSession({ sessionKey });
    }
  });

  it("shares the pending speak-back record between the graphs", async () => {
    const { sessionKey } = keys("speak-back");
    // No session row exists for this key, so the record stays on the shared
    // slot -- the exact window the record was built for, and the one where two
    // maps would make the UI's freshly enabled mode invisible to the prompt.
    await setSpeakBackMode({
      agentId: "main",
      sessionKey,
      enabled: true,
      activationId: "two-graph-activation",
    });
    try {
      expect(pluginGraph.getSpeakBackMode("main", sessionKey)).toEqual({
        enabled: true,
        activationId: "two-graph-activation",
      });
      expect(pluginGraph.shouldUseSpeakBackMode("main", sessionKey)).toBe(true);
    } finally {
      await setSpeakBackMode({ agentId: "main", sessionKey, enabled: false });
    }
    expect(pluginGraph.getSpeakBackMode("main", sessionKey).enabled).toBe(false);
  });

  it("shares a speak-back record the plugin graph set", async () => {
    const { sessionKey } = keys("speak-back-reverse");
    await pluginGraph.setSpeakBackMode({
      agentId: "main",
      sessionKey,
      enabled: true,
      activationId: "reverse-activation",
    });
    try {
      expect(getSpeakBackMode("main", sessionKey)).toEqual({
        enabled: true,
        activationId: "reverse-activation",
      });
    } finally {
      await pluginGraph.setSpeakBackMode({ agentId: "main", sessionKey, enabled: false });
    }
  });
});
