import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Chunk 07 stage one, step 0: the allow-list ORDER characterisation.
 *
 * The list the plugin hands the gateway on the tools phase is
 * `resolveToolVisibility(...).forceLoaded` in emission order, and the gateway
 * preserves that order on the wire (attempt.ts allow-order block, commit
 * aa2199f3a1) so the prompt-prefix cache stays warm across every session of an
 * agent. Any reshuffle is a cache miss on every session. This test pins the
 * exact sequence for every group x sandbox x speak-back combination before the
 * resolver is extracted to the gateway, and must pass byte-for-byte after.
 *
 * The combinations are generated from the group catalogue (`listGroups()` +
 * `resolveTools(group)`), never hand-written, so a new group joins the pin
 * automatically. Speak-back is the channel axis that reaches the resolver: a
 * voice-mode session appends the speak-back tool. The per-channel deny lists
 * live in the gateway AFTER this list and are order-preserving filters; they
 * are outside this boundary.
 *
 * The loaded-extras case pins the second half of the ordering contract: the
 * role-default base prefix stays at positions 0..N-1 and session-loaded extras
 * follow, sorted alphabetically.
 */

let speakBackEnabled = false;
// The gather (agents/tools/policy/turn-visibility.ts, chunk 22) reads the
// speak-back mode from the gateway module directly; the seam double it used
// to carry would be inert against it.
vi.mock("../../easyclaw/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/voice/conversation-modes.js")>()),
  // The real tool name, so the pinned order is the production order.
  shouldUseSpeakBackMode: () => speakBackEnabled,
  SPEAK_BACK_TOOL: "audio_say",
}));

let injectedLoadedTools: string[] = [];
vi.mock("../../easyclaw/src/agents/tools/policy/session-loaded-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../easyclaw/src/agents/tools/policy/session-loaded-tools.js")>()),
  getLoadedTools: () => [...injectedLoadedTools],
}));

import { __clearAllowlistCache } from "../../easyclaw/src/agents/tools/policy/allowlist.js";
import { listGroups, resolveTools, type ToolGroup } from "easy/plugin-sdk/tool-policy";
import { getDefaultConfig, type AgentRoleHint } from "../../easyclaw/src/agents/prompt-config/config.js";
import { resolveToolVisibility } from "../../easyclaw/src/agents/tools/policy/turn-visibility.js";

/** Prompt-config role hint for a group, as the tools-phase hook would resolve it. */
function roleFor(group: ToolGroup, isSandbox: boolean): AgentRoleHint {
  if (isSandbox) return "sandbox";
  if (group === "main" || group === "coordinator" || group === "engram" || group === "passthrough") {
    return group;
  }
  return "worker";
}

function writeAgentConfig(configPath: string, group: ToolGroup, isSandbox: boolean): void {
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

describe("allow-list order stays byte-identical for every group x sandbox x speak-back", () => {
  let directory: string;
  let previousConfigPath: string | undefined;
  let configPath: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "tool-visibility-allow-order-"));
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

  it("emits the pinned order for every combination", () => {
    const rows: string[] = [];
    for (const group of listGroups()) {
      for (const isSandbox of [false, true]) {
        for (const speakBack of [false, true]) {
          writeAgentConfig(configPath, group.id, isSandbox);
          speakBackEnabled = speakBack;
          const visibility = resolveToolVisibility(
            getDefaultConfig(roleFor(group.id, isSandbox)),
            group.id,
            `agent:${group.id}:allow-order:${isSandbox}:${speakBack}`,
            isSandbox,
          );
          const names = visibility.forceLoaded.map((tool) => tool.name);
          rows.push(
            `${group.id} sandbox=${isSandbox} speakBack=${speakBack} :: ${names.join(" ")}`,
          );
        }
      }
    }
    expect(rows).toMatchSnapshot();
  });

  it("keeps the base prefix stable and appends session-loaded extras sorted", () => {
    writeAgentConfig(configPath, "worker", false);
    const sessionKey = "agent:worker:allow-order:loaded-extras";
    const base = resolveToolVisibility(
      getDefaultConfig("worker"),
      "worker",
      sessionKey,
    ).forceLoaded.map((tool) => tool.name);

    // Extras chosen from the group's own template so the allowlist admits
    // them; injected in reverse to prove the resolver sorts, not the fixture.
    const workerTemplate = resolveTools("worker");
    const extras = (workerTemplate.alsoAllow ?? [])
      .filter((name) => !base.includes(name))
      .slice(0, 3);
    expect(extras.length).toBe(3);
    injectedLoadedTools = [...extras].reverse();

    const withExtras = resolveToolVisibility(
      getDefaultConfig("worker"),
      "worker",
      sessionKey,
    ).forceLoaded.map((tool) => tool.name);

    expect(withExtras).toEqual([...base, ...[...extras].sort()]);
  });
});
