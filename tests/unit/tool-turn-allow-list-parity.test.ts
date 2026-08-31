import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Chunk 07 stage one, step 2: the gateway decider reproduces the plugin's
 * former tools-phase decision byte for byte.
 *
 * The plugin's before_prompt_build "tools" phase no longer computes the
 * per-turn allow list; it gathers `ToolVisibilityTurnInputs`
 * (gatherToolVisibilityTurnInputs) and the gateway decides
 * (resolveTurnAllowList, called at the attempt-site intersection). This test
 * proves decider-over-gathered-inputs equals the resolver output the old
 * hook emitted, for every group x sandbox x speak-back combination and for
 * session-loaded extras -- generated from the group catalogue, never
 * hand-written. The absolute order is pinned separately by
 * tool-visibility-allow-order.test.ts and by the live capture in the chunk
 * 07 LOG; this file pins the EQUALITY of the two paths.
 *
 * The jail-floor cases pin the sandbox branch the decider absorbed from the
 * hook: the persisted allowlist is the authority, clamped to keep `sandbox_`
 * dynamics, unioned back on, deny always winning, kernel order first.
 */

let speakBackEnabled = false;
// The gather (agents/tools/policy/turn-visibility.ts, chunk 22) reads the
// speak-back mode from the gateway module directly; the seam double it used
// to carry would be inert against it.
vi.mock("../../easyclaw/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/voice/conversation-modes.js")>()),
  shouldUseSpeakBackMode: () => speakBackEnabled,
  SPEAK_BACK_TOOL: "audio_say",
}));

let injectedLoadedTools: string[] = [];
vi.mock("../../easyclaw/src/agents/tools/policy/session-loaded-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/tools/policy/session-loaded-tools.js")>()),
  getLoadedTools: () => [...injectedLoadedTools],
}));

import {
  resolveTurnAllowList,
  type ToolVisibilityTurnInputs,
} from "easy/plugin-sdk/tool-policy";
import { __clearAllowlistCache } from "../../easyclaw/src/agents/tools/policy/allowlist.js";
import { listGroups, resolveTools, type ToolGroup } from "easy/plugin-sdk/tool-policy";
import { getDefaultConfig, type AgentRoleHint } from "../../easyclaw/src/agents/prompt-config/config.js";
import {
  gatherToolVisibilityTurnInputs,
  resolveToolVisibility,
} from "../../easyclaw/src/agents/tools/policy/turn-visibility.js";

function roleFor(group: ToolGroup, isSandbox: boolean): AgentRoleHint {
  if (isSandbox) return "sandbox";
  if (group === "main" || group === "coordinator" || group === "engram" || group === "passthrough") {
    return group;
  }
  return "worker";
}

describe("the turn allow-list decider equals the resolver the hook used to call", () => {
  let directory: string;
  let previousConfigPath: string | undefined;
  let configPath: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "turn-allow-list-parity-"));
    previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
    configPath = path.join(directory, "openclaw.json");
    process.env.OPENCLAW_CONFIG_PATH = configPath;
    speakBackEnabled = false;
    injectedLoadedTools = [];
    __clearAllowlistCache();
  });

  afterEach(() => {
    __clearAllowlistCache();
    if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
    else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function writeAgentConfig(group: ToolGroup, isSandbox: boolean): void {
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        agents: {
          list: [
            {
              id: group,
              tools: resolveTools(group),
              ...(isSandbox ? { sandbox: { mode: "all" } } : {}),
            },
          ],
        },
      }),
    );
    __clearAllowlistCache();
  }

  it("agrees for every group x sandbox x speak-back combination", () => {
    for (const group of listGroups()) {
      for (const isSandbox of [false, true]) {
        for (const speakBack of [false, true]) {
          writeAgentConfig(group.id, isSandbox);
          speakBackEnabled = speakBack;
          const sessionKey = `agent:${group.id}:parity:${isSandbox}:${speakBack}`;
          const config = getDefaultConfig(roleFor(group.id, isSandbox));
          const expected = resolveToolVisibility(
            config,
            group.id,
            sessionKey,
            isSandbox,
          ).forceLoaded.map((tool) => tool.name);
          const decided = resolveTurnAllowList(
            gatherToolVisibilityTurnInputs(config, group.id, sessionKey, isSandbox),
          );
          expect(decided, `${group.id} sandbox=${isSandbox} speakBack=${speakBack}`).toEqual(
            expected,
          );
        }
      }
    }
  });

  it("agrees when session-loaded extras are present", () => {
    writeAgentConfig("worker", false);
    const sessionKey = "agent:worker:parity:loaded";
    const config = getDefaultConfig("worker");
    const base = resolveToolVisibility(config, "worker", sessionKey).forceLoaded.map(
      (tool) => tool.name,
    );
    const extras = (resolveTools("worker").alsoAllow ?? [])
      .filter((name) => !base.includes(name))
      .slice(0, 3);
    expect(extras.length).toBe(3);
    injectedLoadedTools = [...extras].reverse();

    const expected = resolveToolVisibility(config, "worker", sessionKey).forceLoaded.map(
      (tool) => tool.name,
    );
    const decided = resolveTurnAllowList(
      gatherToolVisibilityTurnInputs(config, "worker", sessionKey),
    );
    expect(decided).toEqual(expected);
    expect(decided).toEqual([...base, ...[...extras].sort()]);
  });
});

describe("the jail-floor branch the decider absorbed from the hook", () => {
  const jailInputs = (over: Partial<ToolVisibilityTurnInputs>): ToolVisibilityTurnInputs => ({
    agentId: "jailed",
    isSandbox: true,
    effective: { forceLoaded: ["read", "summarise_file", "sandbox_probe", "timer"], hinted: [] },
    allowlist: null,
    toolPolicy: null,
    loadedTools: [],
    registryToolNames: [],
    modeForcedTools: [],
    ...over,
  });

  it("keeps the whole kernel when no persisted allowlist exists", () => {
    expect(
      resolveTurnAllowList(jailInputs({ sandboxFloor: { persistedAllow: [], deny: [] } })),
    ).toEqual(["read", "summarise_file", "sandbox_probe", "timer"]);
  });

  it("clamps the kernel to the persisted allowlist, keeping sandbox_ dynamics, kernel order first", () => {
    expect(
      resolveTurnAllowList(
        jailInputs({
          sandboxFloor: { persistedAllow: ["read", "timer", "suggestion_record"], deny: [] },
        }),
      ),
    ).toEqual(["read", "sandbox_probe", "timer", "suggestion_record"]);
  });

  it("deny always wins, even over the persisted allowlist and the kernel", () => {
    expect(
      resolveTurnAllowList(
        jailInputs({
          sandboxFloor: { persistedAllow: ["read", "timer"], deny: ["timer", "sandbox_probe"] },
        }),
      ),
    ).toEqual(["read"]);
  });

  it("falls back to the plain resolver names when no floor was gathered", () => {
    expect(resolveTurnAllowList(jailInputs({}))).toEqual([
      "read",
      "summarise_file",
      "sandbox_probe",
      "timer",
    ]);
  });
});
