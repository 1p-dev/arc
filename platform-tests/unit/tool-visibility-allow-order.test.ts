import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Chunk 07 stage one, step 0: the allow-list ORDER characterisation.
 *
 * The list the plugin hands the runtime on the tools phase is
 * `resolveToolVisibility(...).forceLoaded` in emission order, and the runtime
 * preserves that order on the wire (attempt.ts allow-order block, commit
 * aa2199f3a1) so the prompt-prefix cache stays warm across every session of an
 * agent. Any reshuffle is a cache miss on every session. This test pins the
 * exact sequence for every group x sandbox x speak-back combination before the
 * resolver is extracted to the runtime, and must pass byte-for-byte after.
 *
 * The combinations are generated from the group catalogue (`listGroups()` +
 * `resolveTools(group)`), never hand-written, so a new group joins the pin
 * automatically. Speak-back is the channel axis that reaches the resolver: a
 * voice-mode session appends the speak-back tool. The per-channel deny lists
 * live in the runtime AFTER this list and are order-preserving filters; they
 * are outside this boundary.
 *
 * The loaded-extras case pins the second half of the ordering contract: the
 * role-default base prefix stays at positions 0..N-1 and session-loaded extras
 * follow, sorted alphabetically.
 */

let speakBackEnabled = false;
// The gather (agents/tools/policy/turn-visibility.ts, chunk 22) reads the
// speak-back mode from the runtime module directly; the seam double it used
// to carry would be inert against it.
vi.mock("../../runtime/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/voice/conversation-modes.js")>()),
  // The real tool name, so the pinned order is the production order.
  shouldUseSpeakBackMode: () => speakBackEnabled,
  SPEAK_BACK_TOOL: "audio_say",
}));

let injectedLoadedTools: string[] = [];
vi.mock("../../runtime/src/agents/tools/policy/session-loaded-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/session-loaded-tools.js")>()),
  getLoadedTools: () => [...injectedLoadedTools],
}));

import { __clearAllowlistCache } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { listGroups, resolveTools, type ToolGroup } from "player-one/plugin-sdk/tool-policy";
import { getDefaultConfig, type AgentRoleHint } from "../../runtime/src/agents/prompt-config/config.js";
import { resolveToolVisibility } from "../../runtime/src/agents/tools/policy/turn-visibility.js";
import {
  resolveToolVisibilityFromInputs,
  type ToolVisibilityInputs,
} from "../../runtime/src/agents/tools/policy/visibility.js";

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
    previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    configPath = path.join(directory, "1p.json");
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    speakBackEnabled = false;
    injectedLoadedTools = [];
    __clearAllowlistCache();
  });

  afterEach(() => {
    __clearAllowlistCache();
    if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
    else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("emits the pinned order for every combination", () => {
    // RE-PINNED 2026-11-07 (Frank): every active, non-jailed group now starts
    // from the lean kernel `context_search tools_load skills_load` (config.ts
    // LEAN_TOOL_KERNEL), so the long role lists are gone from the force-loaded
    // tier and nothing universal (todo, timer, ui_show, ui_update, oc_vault) is
    // added. `support` shows only `tools_load skills_load` because its group
    // allow-list does not admit context_search. The jailed rows are unchanged.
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

/**
 * The deferred universe (the Anthropic deferred-tool-universe change, step 3).
 *
 * A fourth list beside the three tiers, and the only one that reaches the wire
 * without reaching the prompt. It exists so the `tools` array stops changing
 * mid-session: on Anthropic an edit to it re-caches `system` and `messages`
 * behind the tools breakpoint, measured at $0.355 a load on Opus 5.
 *
 * Driven through `resolveToolVisibilityFromInputs` rather than the gather,
 * because these are statements about the DERIVATION -- what the allowlist, the
 * registry, the hard exclusions and owner authority each subtract -- and a
 * hand-built input says which of them is under test. The gather's own output
 * is pinned by the parity suite next door.
 */
describe("the deferred universe derived beside the three tiers", () => {
  const registry = [
    { name: "web_search", description: "search the web" },
    { name: "read", description: "read a file" },
    { name: "tools_load", description: "load an allowed tool" },
    { name: "context_search", description: "search the context" },
    { name: "oc_cron", description: "schedule a job" },
    { name: "oc_vault_manage", description: "administer the vault" },
    { name: "unpermitted", description: "outside this agent's allowlist" },
  ];

  const inputs = (over: Partial<ToolVisibilityInputs> = {}): ToolVisibilityInputs => ({
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: ["tools_load", "context_search"], hinted: ["read"] },
    // Everything but `unpermitted`, so the allowlist is a real ceiling and not
    // a restatement of the registry.
    allowlist: new Set(["tools_load", "context_search", "web_search", "read", "oc_cron", "oc_vault_manage"]),
    toolPolicy: null,
    loadedTools: [],
    registryTools: registry,
    modeForcedTools: [],
    supportsDeferredToolUniverse: true,
    senderIsOwner: false,
    ...over,
  });

  const deferredNames = (over: Partial<ToolVisibilityInputs> = {}) =>
    resolveToolVisibilityFromInputs(inputs(over)).deferred.map((tool) => tool.name);

  it("is the allowlist intersect the registry, minus the kernel, the exclusions and owner-only", () => {
    // `unpermitted` fails the allowlist; tools_load and context_search are the
    // kernel; oc_vault_manage is hard-excluded for every agent; oc_cron
    // normalises to the owner-only `cron` and this session is not the owner's.
    expect(deferredNames()).toEqual(["read", "web_search"]);
  });

  it("keeps the owner-only names for an owner's session", () => {
    expect(deferredNames({ senderIsOwner: true })).toEqual(["oc_cron", "read", "web_search"]);
  });

  it("keeps owner-only names in deferred when declareOwnerOnlyDeferred is set, while excluding them from sessionLoaded", () => {
    const insideNonOwner = resolveToolVisibilityFromInputs(
      inputs({
        senderIsOwner: false,
        declareOwnerOnlyDeferred: true,
        loadedTools: ["oc_cron", "web_search"],
      }),
    );
    const owner = resolveToolVisibilityFromInputs(
      inputs({
        senderIsOwner: true,
        loadedTools: ["oc_cron", "web_search"],
      }),
    );

    expect(insideNonOwner.deferred).toEqual(owner.deferred);
    expect(insideNonOwner.sessionLoaded.map((tool) => tool.name)).toEqual(["web_search"]);
    expect(owner.sessionLoaded.map((tool) => tool.name)).toEqual(["oc_cron", "web_search"]);
    // Sandboxed agent still declares nothing even if the flag is passed.
    expect(deferredNames({ isSandbox: true, agentId: "jailed", declareOwnerOnlyDeferred: true })).toEqual([]);
  });

  it("takes the owner-only names from the caller when it supplies them", () => {
    // The name authority (owner-only.ts) learns names at dispatch and at the
    // boot probe, so a caller that needs the universe to depend on its inputs
    // alone passes its own snapshot. Here that snapshot withholds `read` and
    // admits `oc_cron`, which the module authority would not do either way.
    expect(deferredNames({ ownerOnlyToolNames: ["read"] })).toEqual(["oc_cron", "web_search"]);
  });

  it("sorts by name whatever order the registry was built in", () => {
    // Registry order is plugin registration order, which is boot order. It
    // must not reach the wire: two gateways that loaded their plugins in a
    // different sequence would otherwise send two different prefixes.
    const shuffled = [...registry].toReversed();
    expect(deferredNames({ registryTools: shuffled })).toEqual(deferredNames());
    expect(deferredNames({ registryTools: [...registry, ...registry] })).toEqual(deferredNames());
  });

  it("keeps a loaded tool in the universe and leaves both arrays untouched", () => {
    // The invariant the whole change rests on. A load reveals the schema
    // through its `tool_reference`; promoting the name into the kernel would
    // reorder the array and cost the entire prefix instead of nothing.
    const before = resolveToolVisibilityFromInputs(inputs());
    const after = resolveToolVisibilityFromInputs(inputs({ loadedTools: ["web_search"] }));
    expect(after.deferred).toEqual(before.deferred);
    expect(after.forceLoaded).toEqual(before.forceLoaded);
    expect(after.deferred.map((tool) => tool.name)).toContain("web_search");
  });

  it("leaves an unflagged model exactly where it was", () => {
    const unflagged = resolveToolVisibilityFromInputs(
      inputs({ supportsDeferredToolUniverse: false, loadedTools: ["web_search"] }),
    );
    const flagged = resolveToolVisibilityFromInputs(inputs({ loadedTools: ["web_search"] }));

    // No universe, and the session's load still joins the kernel as it always
    // has -- which is the behaviour, and the cost, the flag switches off.
    expect(unflagged.deferred).toEqual([]);
    expect(unflagged.forceLoaded.map((tool) => tool.name)).toEqual([
      "tools_load",
      "context_search",
      "web_search",
    ]);
    expect(flagged.forceLoaded.map((tool) => tool.name)).toEqual(["tools_load", "context_search"]);

    // The prompt-visible tier is the same object either way: the deferred list
    // must not leak into `## Available Tools`, nor take anything out of it.
    expect(flagged.hinted).toEqual(unflagged.hinted);
    expect(flagged.hinted.map((tool) => tool.name)).toEqual(["read"]);
  });

  it("declares nothing for a sandboxed agent, whose surface is the jail floor", () => {
    expect(deferredNames({ isSandbox: true, agentId: "jailed" })).toEqual([]);
  });

  it("carries the registry's descriptions, so a consumer needs no second lookup", () => {
    expect(resolveToolVisibilityFromInputs(inputs()).deferred).toEqual([
      { name: "read", description: "read a file" },
      { name: "web_search", description: "search the web" },
    ]);
  });
});
