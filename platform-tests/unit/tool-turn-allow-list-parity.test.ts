import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Chunk 07 stage one, step 2: the runtime decider reproduces the plugin's
 * former tools-phase decision byte for byte.
 *
 * The plugin's before_prompt_build "tools" phase no longer computes the
 * per-turn allow list; it gathers `ToolVisibilityTurnInputs`
 * (gatherToolVisibilityTurnInputs) and the runtime decides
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
// speak-back mode from the runtime module directly; the seam double it used
// to carry would be inert against it.
vi.mock("../../runtime/src/voice/conversation-modes.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/voice/conversation-modes.js")>()),
  shouldUseSpeakBackMode: () => speakBackEnabled,
  SPEAK_BACK_TOOL: "audio_say",
}));

let injectedLoadedTools: string[] = [];
vi.mock("../../runtime/src/agents/tools/policy/session-loaded-tools.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/agents/tools/policy/session-loaded-tools.js")>()),
  getLoadedTools: () => [...injectedLoadedTools],
}));

import {
  resolveTurnAllowList,
  resolveTurnToolDispatch,
  resolveTurnToolPlan,
  type ToolVisibilityTurnInputs,
} from "player-one/plugin-sdk/tool-policy";
import { JAILED_TURN_NOTHING_ALLOWED } from "../../runtime/src/agents/tools/policy/turn-allow-list.js";
import {
  INERT_RUN_TOOL_PLAN,
  isRunToolPlanActive,
} from "../../runtime/src/agents/pi-embedded-runner/run-tool-plan.js";
import { isWithinJailCeiling } from "../../runtime/src/agents/sandbox/jail-floor.js";
import { setCatalogue } from "../../runtime/src/agents/tools/dynamic/catalogue.js";
import { __clearAllowlistCache } from "../../runtime/src/agents/tools/policy/allowlist.js";
import { listGroups, resolveTools, type ToolGroup } from "player-one/plugin-sdk/tool-policy";
import { getDefaultConfig, type AgentRoleHint } from "../../runtime/src/agents/prompt-config/config.js";
import {
  gatherToolVisibilityTurnInputs,
  resolveToolVisibility,
} from "../../runtime/src/agents/tools/policy/turn-visibility.js";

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
          const resolved = resolveToolVisibility(
            config,
            group.id,
            sessionKey,
            isSandbox,
          ).forceLoaded.map((tool) => tool.name);
          // The one difference from the hook's resolver, and a deliberate one
          // (2026-10-20): a jailed turn is cut to the jail's ceiling, so a
          // name the floor does not hold -- the speak-back tool here -- is no
          // longer offered on a turn whose dispatch would refuse it, and a
          // jailed turn left with nothing gets a name no tool has rather than
          // the empty list that means "no filter".
          const clamped = resolved.filter((name) => isWithinJailCeiling(group.id, name));
          const expected = !isSandbox
            ? resolved
            : clamped.length > 0
              ? clamped
              : [...JAILED_TURN_NOTHING_ALLOWED];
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

// `sandbox_probe` stands for an owner-authored tool granted to the jailed
// agent: inside its ceiling only because the dynamic catalogue says so.
beforeAll(() => {
  setCatalogue([{ name: "sandbox_probe", availableToAgents: ["jailed"] }] as never);
});
afterAll(() => {
  setCatalogue([]);
});

describe("the jail-floor branch the decider absorbed from the hook", () => {
  const jailInputs = (over: Partial<ToolVisibilityTurnInputs>): ToolVisibilityTurnInputs => ({
    agentId: "jailed",
    isSandbox: true,
    effective: { forceLoaded: ["read", "summarise_file", "sandbox_probe", "todo"], hinted: [] },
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
    ).toEqual(["read", "summarise_file", "sandbox_probe", "todo"]);
  });

  it("clamps the kernel to the persisted allowlist, keeping sandbox_ dynamics, kernel order first", () => {
    expect(
      resolveTurnAllowList(
        jailInputs({
          sandboxFloor: { persistedAllow: ["read", "todo", "suggestion_record"], deny: [] },
        }),
      ),
    ).toEqual(["read", "sandbox_probe", "todo", "suggestion_record"]);
  });

  it("deny always wins, even over the persisted allowlist and the kernel", () => {
    expect(
      resolveTurnAllowList(
        jailInputs({
          sandboxFloor: { persistedAllow: ["read", "todo"], deny: ["todo", "sandbox_probe"] },
        }),
      ),
    ).toEqual(["read"]);
  });

  it("cuts the kernel to the jail's ceiling, and an emptied kernel is a name no tool has, never an empty list", () => {
    // A stale persisted list and a stale prompt config both naming a tool the
    // floor does not hold: the union above would put it back on the turn.
    const stale = jailInputs({
      effective: { forceLoaded: ["read", "exec", "sandbox_probe"], hinted: [] },
      sandboxFloor: { persistedAllow: ["read", "exec", "web_fetch"], deny: [] },
    });
    expect(resolveTurnAllowList(stale)).toEqual(["read", "sandbox_probe"]);
    // The owner's built-in sandbox_ tools carry the dynamic prefix and are
    // still outside: the catalogue grants them to nobody.
    const owners = jailInputs({
      effective: { forceLoaded: ["read", "sandbox_agent_edit", "sandbox_probe"], hinted: [] },
      sandboxFloor: { persistedAllow: ["read", "sandbox_workspace_list", "sandbox_workspace_share"], deny: [] },
    });
    expect(resolveTurnAllowList(owners)).toEqual(["read", "sandbox_probe"]);
    // Nothing within the ceiling at all. An EMPTY allow list is "no filter" at
    // the attempt site, which for a jailed agent is every tool it was built with.
    const nothing = jailInputs({
      effective: { forceLoaded: ["exec"], hinted: [] },
      sandboxFloor: { persistedAllow: ["exec", "web_fetch"], deny: [] },
    });
    expect(resolveTurnAllowList(nothing)).toEqual([...JAILED_TURN_NOTHING_ALLOWED]);
    expect(resolveTurnAllowList(nothing)).not.toEqual([]);
  });

  it("falls back to the plain resolver names when no floor was gathered", () => {
    expect(resolveTurnAllowList(jailInputs({}))).toEqual([
      "read",
      "summarise_file",
      "sandbox_probe",
      "todo",
    ]);
  });
});

/**
 * The run tool plan (the Anthropic deferred-tool-universe change, step 3).
 *
 * The decider now produces two things from one decision: the ordered allow
 * list it always produced, and the `RunToolPlan` the payload wrapper and live
 * attach consume. This suite pins the second and, more importantly, pins that
 * the first did not move for any model the catalogue has not flagged.
 */
describe("the run tool plan the decider produces", () => {
  const registryToolNames = [
    "web_search",
    "read",
    "tools_load",
    "context_search",
    "oc_cron",
    "oc_vault_manage",
    "unpermitted",
  ];

  const planInputs = (over: Partial<ToolVisibilityTurnInputs> = {}): ToolVisibilityTurnInputs => ({
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: ["tools_load", "context_search"], hinted: [] },
    allowlist: ["tools_load", "context_search", "web_search", "read", "oc_cron", "oc_vault_manage"],
    toolPolicy: null,
    loadedTools: [],
    registryToolNames,
    modeForcedTools: [],
    ...over,
  });

  const flagged = { supportsDeferredToolUniverse: true, senderIsOwner: false } as const;

  it("puts the kernel first and the universe after it, in that one order", () => {
    const plan = resolveTurnToolPlan(planInputs(), flagged);
    expect(plan.enabled).toBe(true);
    expect(plan.origin).toBe("derived");
    expect([...plan.kernel]).toEqual(["tools_load", "context_search"]);
    expect([...plan.deferred]).toEqual(["read", "web_search"]);
    // The allow list stays the kernel. It decides what the attempt constructs
    // and so what dispatch accepts, and declaring the universe widens what is
    // DECLARED, never what is dispatchable (design invariant 7). The deferred
    // definitions ride to the request through live attach, which takes the plan.
    expect(resolveTurnAllowList(planInputs(), flagged)).toEqual(["tools_load", "context_search"]);
  });

  it("is inert for an unflagged model, and the allow list is byte-for-byte today's", () => {
    const inputs = planInputs({ loadedTools: ["web_search"] });
    const today = resolveTurnAllowList(inputs);

    expect(resolveTurnToolPlan(inputs)).toBe(INERT_RUN_TOOL_PLAN);
    expect(isRunToolPlanActive(resolveTurnToolPlan(inputs))).toBe(false);
    // The pre-change decider: kernel, then the session's loads sorted.
    expect(today).toEqual(["tools_load", "context_search", "web_search"]);
    // Passing the options object with the flag OFF must be the same path, not
    // a third one -- the catalogue is the switch and it has two positions.
    expect(resolveTurnAllowList(inputs, { supportsDeferredToolUniverse: false })).toEqual(today);
    expect(resolveTurnAllowList(inputs, { senderIsOwner: true })).toEqual(today);
  });

  it("does not move when a tool is loaded", () => {
    const before = resolveTurnToolPlan(planInputs(), flagged);
    const after = resolveTurnToolPlan(planInputs({ loadedTools: ["web_search", "read"] }), flagged);

    expect([...after.kernel]).toEqual([...before.kernel]);
    expect([...after.deferred]).toEqual([...before.deferred]);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(resolveTurnAllowList(planInputs({ loadedTools: ["web_search", "read"] }), flagged)).toEqual(
      resolveTurnAllowList(planInputs(), flagged),
    );
  });

  it("changes its fingerprint when the allowlist or the registry changes, and not otherwise", () => {
    const base = resolveTurnToolPlan(planInputs(), flagged).fingerprint;

    // Same inputs in a different registry order: the same universe, so the
    // same fingerprint, so no re-derivation and no re-cache.
    expect(
      resolveTurnToolPlan(planInputs({ registryToolNames: [...registryToolNames].toReversed() }), flagged)
        .fingerprint,
    ).toBe(base);
    expect(resolveTurnToolPlan(planInputs({ loadedTools: ["read"] }), flagged).fingerprint).toBe(base);

    // A name leaving the allowlist, a name joining the registry, and the
    // session's owner authority each change what is declared.
    const narrower = planInputs({ allowlist: ["tools_load", "context_search", "read"] });
    expect(resolveTurnToolPlan(narrower, flagged).fingerprint).not.toBe(base);
    expect([...resolveTurnToolPlan(narrower, flagged).deferred]).toEqual(["read"]);

    const wider = planInputs({
      allowlist: [...planInputs().allowlist!, "summarise_file"],
      registryToolNames: [...registryToolNames, "summarise_file"],
    });
    expect(resolveTurnToolPlan(wider, flagged).fingerprint).not.toBe(base);
    expect([...resolveTurnToolPlan(wider, flagged).deferred]).toEqual([
      "read",
      "summarise_file",
      "web_search",
    ]);

    expect(
      resolveTurnToolPlan(planInputs(), { ...flagged, senderIsOwner: true }).fingerprint,
    ).not.toBe(base);

    // An inside non-owner turn with declareOwnerOnlyDeferred shares the owner plan and fingerprint,
    // while keeping owner-only names off its dispatchable surface even when persisted in loadedTools.
    const ownerInputs = planInputs({
      allowlist: [...planInputs().allowlist!, "oc_cron"],
      registryToolNames: [...registryToolNames, "oc_cron"],
      loadedTools: ["oc_cron", "read"],
    });
    const ownerPlan = resolveTurnToolPlan(ownerInputs, { ...flagged, senderIsOwner: true });
    const insideNonOwnerOpts = { ...flagged, senderIsOwner: false, declareOwnerOnlyDeferred: true };
    const insideNonOwnerPlan = resolveTurnToolPlan(ownerInputs, insideNonOwnerOpts);
    const insideNonOwnerDispatch = resolveTurnToolDispatch(ownerInputs, insideNonOwnerOpts);

    expect([...insideNonOwnerPlan.kernel]).toEqual([...ownerPlan.kernel]);
    expect([...insideNonOwnerPlan.deferred]).toEqual([...ownerPlan.deferred]);
    expect(insideNonOwnerPlan.fingerprint).toBe(ownerPlan.fingerprint);
    expect(insideNonOwnerDispatch.dispatchable).not.toContain("oc_cron");
    expect(insideNonOwnerDispatch.dispatchable).toContain("read");
  });

  it("stays inert for a jailed agent and leaves the jail branch alone", () => {
    const jailed = planInputs({
      agentId: "jailed",
      isSandbox: true,
      effective: { forceLoaded: ["read", "sandbox_probe", "todo"], hinted: [] },
      allowlist: null,
      sandboxFloor: { persistedAllow: ["read", "todo"], deny: [] },
    });
    expect(resolveTurnToolPlan(jailed, flagged)).toBe(INERT_RUN_TOOL_PLAN);
    expect(resolveTurnAllowList(jailed, flagged)).toEqual(resolveTurnAllowList(jailed));
    expect(resolveTurnAllowList(jailed, flagged)).toEqual(["read", "sandbox_probe", "todo"]);
  });
});
