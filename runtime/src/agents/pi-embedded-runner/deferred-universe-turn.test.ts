import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type, type TSchema } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { wrapOwnerOnlyToolRefusal } from "../tool-policy.js";
import type { AnyAgentTool } from "../tools/common.js";
import {
  resolveTurnAllowList,
  resolveTurnToolDispatch,
  resolveTurnToolPlan,
  type ToolVisibilityTurnInputs,
  type TurnToolUniverseOptions,
} from "../tools/policy/turn-allow-list.js";
import { createLiveToolAttach } from "./live-tool-attach.js";
import { createAnthropicNativeCacheControlWrapper } from "./proxy-stream-wrappers.js";
import { withSessionLoads } from "./run-tool-plan.js";
import { buildLoadableToolNameSet, rewriteUnloadedToolCallsToToolsLoad } from "./run/attempt.progressive-tools.js";
import { applyTurnToolsFilter, resolveTurnDispatchExtras } from "./run/turn-tools-filter.js";
import { collectAllowedToolNames } from "./tool-name-allowlist.js";

/**
 * The integration acceptance for the declared deferred tool universe: one turn
 * walked end to end over the REAL pieces, not doubles.
 *
 * It composes what attempt.ts composes -- lane C's derivation decides the
 * kernel and the deferred universe, the attempt places the deferred definitions
 * into the array pi serialises, and the Anthropic payload wrapper marks them --
 * and pins the property the whole change exists for: the `tools` array is
 * byte-identical before and after a mid-session `tools_load`, so Anthropic
 * never reports `tools_changed` and the prefix behind the tools breakpoint is
 * never re-cached.
 *
 * The gap this closes was the integration seam. Lane C's allow list is the
 * kernel only, because that list is also the dispatch surface; live attach only
 * reacts to a load. So nothing put the deferred definitions on the wire, and
 * the wrapper (which can only mark what it is given) had nothing to mark.
 */

const REGISTRY = [
  "context_search",
  "skills_load",
  "skills_search",
  "tools_load",
  "tools_search",
  "oc_resource_status",
  "audio_say",
  "web_search",
  "workspace_write_file",
];

const KERNEL = ["context_search", "skills_search", "skills_load", "tools_search", "tools_load"];

function visibilityInputs(overrides?: Partial<ToolVisibilityTurnInputs>): ToolVisibilityTurnInputs {
  return {
    agentId: "main",
    isSandbox: false,
    effective: { forceLoaded: KERNEL, hinted: [] },
    allowlist: REGISTRY,
    toolPolicy: null,
    loadedTools: [],
    registryToolNames: [...REGISTRY].toSorted(),
    modeForcedTools: [],
    ...overrides,
  };
}

const FLAGGED: TurnToolUniverseOptions = { supportsDeferredToolUniverse: true, senderIsOwner: true };

type ToolEntry = { name: string; defer_loading?: boolean; cache_control?: { type: string; ttl?: string } };

/**
 * What attempt.ts hands `createHeadlessAgentSession`: the kernel in allow-list
 * order, then the plan's deferred definitions in plan order.
 */
function attemptToolArray(kernel: string[], deferred: readonly string[]): string[] {
  return [...kernel, ...deferred.filter((name) => !kernel.includes(name))];
}

/**
 * pi 0.82's serialisation, as `anthropic-messages.js` builds it: immediate
 * tools first with the breakpoint on the last of them, then the tools the
 * TRANSCRIPT has taught it to defer, appended after. `loaded` is what a
 * `tools_load` has put in a tool result's `addedToolNames` so far.
 */
function piSerialise(names: string[], loaded: string[]): { tools: ToolEntry[] } {
  const deferred = names.filter((name) => loaded.includes(name));
  const immediate = names.filter((name) => !loaded.includes(name));
  const tools: ToolEntry[] = immediate.map((name) => ({ name }));
  if (tools.length > 0) {
    tools[tools.length - 1].cache_control = { type: "ephemeral" };
  }
  for (const name of deferred) {
    tools.push({ name, defer_loading: true });
  }
  return { tools };
}

function throughWrapper(
  payload: { tools: ToolEntry[] },
  plan: Parameters<typeof createAnthropicNativeCacheControlWrapper>[2],
  model = { api: "anthropic", provider: "anthropic", id: "claude-opus-5" } as Model<"anthropic">,
): ToolEntry[] {
  const baseStreamFn: StreamFn = (_m, _c, options) => {
    options?.onPayload?.(payload, {} as Model<"anthropic">);
    return createAssistantMessageEventStream();
  };
  const wrapped = createAnthropicNativeCacheControlWrapper(
    baseStreamFn,
    { cache_control: { type: "ephemeral", ttl: "1h" } },
    plan,
  );
  let observed: unknown;
  void wrapped(model, { messages: [] } as Context, { onPayload: (p) => (observed = p) });
  return (observed as { tools: ToolEntry[] }).tools;
}

describe("declared deferred universe, one turn walked end to end", () => {
  it("carries kernel plus the marked deferred universe on the first call, and the same array after a load", () => {
    const inputs = visibilityInputs();
    const kernel = resolveTurnAllowList(inputs, FLAGGED);
    const plan = resolveTurnToolPlan(inputs, FLAGGED);

    expect(plan.enabled).toBe(true);
    expect(plan.deferred.length).toBeGreaterThan(0);
    // The universe is everything permitted past the kernel, and no kernel tool
    // is ever declared twice.
    expect(plan.deferred.some((name) => kernel.includes(name))).toBe(false);

    const array = attemptToolArray(kernel, plan.deferred);

    // First call of the session: nothing loaded yet.
    const first = throughWrapper(piSerialise(array, []), plan);
    const firstKernel = first.filter((tool) => tool.defer_loading !== true).map((tool) => tool.name);
    const firstDeferred = first.filter((tool) => tool.defer_loading === true).map((tool) => tool.name);

    expect(firstKernel).toEqual(kernel);
    expect(firstDeferred).toEqual([...plan.deferred]);
    // Exactly one breakpoint, on the last kernel tool, carrying our 1h TTL.
    expect(first.filter((tool) => tool.cache_control)).toHaveLength(1);
    expect(first[kernel.length - 1].cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(first.slice(kernel.length).every((tool) => tool.cache_control === undefined)).toBe(true);

    // The model calls tools_load for a deferred tool. On the next request pi
    // has learnt to defer it and moves it to its own tail; the session's
    // loadedTools now names it, so the derivation runs again as it would on a
    // real turn. Neither may change what goes on the wire.
    const loadedName = plan.deferred[0];
    const afterInputs = visibilityInputs({ loadedTools: [loadedName] });
    const afterKernel = resolveTurnAllowList(afterInputs, FLAGGED);
    const afterPlan = resolveTurnToolPlan(afterInputs, FLAGGED);

    expect(afterKernel).toEqual(kernel);
    expect(afterPlan.deferred).toEqual(plan.deferred);
    expect(afterPlan.fingerprint).toEqual(plan.fingerprint);

    const second = throughWrapper(
      piSerialise(attemptToolArray(afterKernel, afterPlan.deferred), [loadedName]),
      afterPlan,
    );

    expect(JSON.stringify(second)).toEqual(JSON.stringify(first));

    // And again after a second load, because the cost compounds otherwise.
    const twoLoaded = [loadedName, plan.deferred[1]].filter(Boolean);
    const thirdInputs = visibilityInputs({ loadedTools: twoLoaded });
    const third = throughWrapper(
      piSerialise(attemptToolArray(resolveTurnAllowList(thirdInputs, FLAGGED), plan.deferred), twoLoaded),
      resolveTurnToolPlan(thirdInputs, FLAGGED),
    );
    expect(JSON.stringify(third)).toEqual(JSON.stringify(first));
  });

  it("keeps the deferred universe out of the dispatch surface", () => {
    // Invariant 7: declaring widens what is DECLARED, never what is callable.
    const inputs = visibilityInputs();
    const kernel = resolveTurnAllowList(inputs, FLAGGED);
    const plan = resolveTurnToolPlan(inputs, FLAGGED);
    for (const name of plan.deferred) {
      expect(kernel).not.toContain(name);
    }
  });

  it("gives an unflagged model an inert plan and today's wire shape", () => {
    const inputs = visibilityInputs({ loadedTools: ["oc_resource_status"] });
    const unflagged: TurnToolUniverseOptions = { supportsDeferredToolUniverse: false, senderIsOwner: true };
    const plan = resolveTurnToolPlan(inputs, unflagged);
    const kernel = resolveTurnAllowList(inputs, unflagged);

    expect(plan.enabled).toBe(false);
    expect(plan.deferred).toEqual([]);
    // Today's rule: a session load joins the kernel rather than a deferred block.
    expect(kernel).toContain("oc_resource_status");

    const array = attemptToolArray(kernel, plan.deferred);
    const withPlan = throughWrapper(piSerialise(array, []), plan);
    const withoutPlan = throughWrapper(piSerialise(array, []), undefined);
    expect(JSON.stringify(withPlan)).toEqual(JSON.stringify(withoutPlan));
  });

  it("gives a sandboxed agent an inert plan even on a flagged model", () => {
    const plan = resolveTurnToolPlan(
      visibilityInputs({
        isSandbox: true,
        sandboxFloor: { persistedAllow: ["sandbox_bash"], deny: [] },
      }),
      FLAGGED,
    );
    expect(plan.enabled).toBe(false);
    expect(plan.deferred).toEqual([]);
  });

  it("re-derives with a new fingerprint when the allowlist changes, and holds it otherwise", () => {
    const base = resolveTurnToolPlan(visibilityInputs(), FLAGGED);
    const same = resolveTurnToolPlan(visibilityInputs({ loadedTools: ["web_search"] }), FLAGGED);
    const widened = resolveTurnToolPlan(
      visibilityInputs({
        allowlist: [...REGISTRY, "oc_vault"],
        registryToolNames: [...REGISTRY, "oc_vault"].toSorted(),
      }),
      FLAGGED,
    );

    expect(same.fingerprint).toEqual(base.fingerprint);
    expect(widened.fingerprint).not.toEqual(base.fingerprint);
    expect(widened.deferred).toContain("oc_vault");
  });
});

/**
 * The cross-turn half, which nothing measured until the 0.3.244 shakedown.
 *
 * The model the fix lands: the SESSION owns what is loaded, each request
 * RENDERS that state for the turn's model, and DISPATCH is derived from the
 * session's state rather than from the rendering. Same-turn loading always
 * worked, because live attach put the name in the run's dispatch allowlist as
 * it loaded. The NEXT run rebuilt that allowlist from the rendering, and on a
 * flagged model the rendering keeps the session's loads in the deferred block
 * -- so a tool loaded and used in turn 2 was loadable-but-not-allowed in turn
 * 3, the stream guard rewrote the model's call into `tools_load`, and the load
 * answered "already loaded" for ever (sd244jobs2: 30 no-ops, zero calls, with
 * the run's own log line naming `job_list` as the rewritten call).
 */
describe("a tool the session loaded on an earlier turn", () => {
  const LOADED = "oc_resource_status";

  function guardSets(inputs: ToolVisibilityTurnInputs, options: TurnToolUniverseOptions) {
    const { kernel, dispatchable } = resolveTurnToolDispatch(inputs, options);
    const allowedToolNames = new Set(dispatchable);
    const loadableToolNames = buildLoadableToolNameSet({ allToolNames: REGISTRY, allowedToolNames });
    return { kernel, dispatchable, allowedToolNames, loadableToolNames };
  }

  function callMessage(name: string) {
    return { content: [{ type: "toolCall", id: "call-1", name, input: {} }] };
  }

  it("is dispatchable on the next turn without joining the kernel or the deferred block", () => {
    const before = resolveTurnToolDispatch(visibilityInputs(), FLAGGED);
    const plan = resolveTurnToolPlan(visibilityInputs(), FLAGGED);
    const after = resolveTurnToolDispatch(visibilityInputs({ loadedTools: [LOADED] }), FLAGGED);
    const afterPlan = resolveTurnToolPlan(visibilityInputs({ loadedTools: [LOADED] }), FLAGGED);

    expect(before.dispatchable).toEqual(before.kernel);
    expect(after.dispatchable).toEqual([...after.kernel, LOADED]);
    // The three things a load may not move: the kernel, the deferred block and
    // the fingerprint. The `tools` array is the same array, so nothing re-caches.
    expect(after.kernel).toEqual(before.kernel);
    expect(afterPlan.deferred).toEqual(plan.deferred);
    expect(afterPlan.fingerprint).toEqual(plan.fingerprint);
    expect(afterPlan.deferred).toContain(LOADED);
    expect(
      JSON.stringify(
        throughWrapper(piSerialise(attemptToolArray(after.kernel, afterPlan.deferred), [LOADED]), afterPlan),
      ),
    ).toEqual(JSON.stringify(throughWrapper(piSerialise(attemptToolArray(before.kernel, plan.deferred), []), plan)));
  });

  it("gives one dispatch surface for one session state, however the turn is rendered", () => {
    // The operator's rule: swapping model families may cost cache, it must
    // never cost progressive disclosure or dispatch. So the same session state
    // renders differently -- declared stubs on a flagged row, full schemas in
    // the kernel everywhere else -- and dispatches identically.
    const inputs = visibilityInputs({ loadedTools: [LOADED] });
    const unflagged: TurnToolUniverseOptions = { supportsDeferredToolUniverse: false, senderIsOwner: true };

    const flagged = resolveTurnToolDispatch(inputs, FLAGGED);
    const plain = resolveTurnToolDispatch(inputs, unflagged);

    expect([...flagged.dispatchable].toSorted()).toEqual([...plain.dispatchable].toSorted());
    // ...and the renderings differ, which is the point of the whole change.
    expect(flagged.kernel).not.toContain(LOADED);
    expect(plain.kernel).toContain(LOADED);
    expect(resolveTurnToolPlan(inputs, FLAGGED).deferred).toContain(LOADED);
    expect(resolveTurnToolPlan(inputs, unflagged).deferred).toEqual([]);
    expect(plain.kernel).toEqual(resolveTurnAllowList(inputs, unflagged));
  });

  it("stops the progressive-disclosure guard rewriting the model's call into tools_load", () => {
    const { loadableToolNames, allowedToolNames } = guardSets(visibilityInputs({ loadedTools: [LOADED] }), FLAGGED);
    const message = callMessage(LOADED);

    const rewritten = rewriteUnloadedToolCallsToToolsLoad(message, { allowedToolNames, loadableToolNames });

    expect(rewritten).toBe(false);
    expect(message.content[0].name).toBe(LOADED);
  });

  it("still rewrites a deferred tool the session has never loaded (invariant 7)", () => {
    const { allowedToolNames, loadableToolNames, dispatchable } = guardSets(
      visibilityInputs({ loadedTools: [LOADED] }),
      FLAGGED,
    );
    const message = callMessage("web_search");

    const rewritten = rewriteUnloadedToolCallsToToolsLoad(message, { allowedToolNames, loadableToolNames });

    expect(rewritten).toBe(true);
    expect(message.content[0].name).toBe("tools_load");
    expect(dispatchable).not.toContain("web_search");
  });

  it("keeps a jailed agent's floor as its surface, with nothing unioned back on", () => {
    // The jail clamp is final: a persisted load may not re-enter through the
    // dispatch set, or the floor would not be a floor.
    const inputs = visibilityInputs({
      isSandbox: true,
      loadedTools: ["web_search"],
      sandboxFloor: { persistedAllow: ["tools_load"], deny: [] },
    });

    const { kernel, dispatchable } = resolveTurnToolDispatch(inputs, FLAGGED);

    expect(dispatchable).toEqual(kernel);
    expect(dispatchable).not.toContain("web_search");
  });

  it("does not make an owner-only name dispatchable in a session that is not the owner's", () => {
    // The universe withholds owner-only names from a non-owner, so a persisted
    // load of one cannot smuggle it onto the dispatch surface: it would answer
    // "not found" at call time, which is the loop the 2026-06-30 fix closed.
    const registry = [...REGISTRY, "cron"].toSorted();
    const inputs = visibilityInputs({ allowlist: registry, registryToolNames: registry, loadedTools: ["cron"] });
    const nonOwner: TurnToolUniverseOptions = { supportsDeferredToolUniverse: true, senderIsOwner: false };

    const { kernel, dispatchable } = resolveTurnToolDispatch(inputs, nonOwner);
    const owner = resolveTurnToolDispatch(inputs, FLAGGED);

    expect(dispatchable).toEqual(kernel);
    expect(dispatchable).not.toContain("cron");
    expect(owner.dispatchable).toContain("cron");
  });

  it("keeps runnable tools, allowed/loadable sets, progressive-disclosure guard, and live attach unchanged when declareOwnerOnlyDeferred is set", async () => {
    const registry = [...REGISTRY, "oc_cron"].toSorted();
    const inputs = visibilityInputs({
      allowlist: registry,
      registryToolNames: registry,
      loadedTools: ["oc_cron", LOADED],
    });
    const plainNonOwner: TurnToolUniverseOptions = {
      supportsDeferredToolUniverse: true,
      senderIsOwner: false,
    };
    const coveredNonOwner: TurnToolUniverseOptions = {
      supportsDeferredToolUniverse: true,
      senderIsOwner: false,
      declareOwnerOnlyDeferred: true,
    };

    const ownerPlan = resolveTurnToolPlan(inputs, FLAGGED);
    const coveredPlan = resolveTurnToolPlan(inputs, coveredNonOwner);
    const plainDispatch = resolveTurnToolDispatch(inputs, plainNonOwner);
    const coveredDispatch = resolveTurnToolDispatch(inputs, coveredNonOwner);

    // Declared universe and fingerprint match the owner turn.
    expect([...coveredPlan.deferred]).toEqual([...ownerPlan.deferred]);
    expect(coveredPlan.deferred).toContain("oc_cron");
    expect(coveredPlan.fingerprint).toBe(ownerPlan.fingerprint);

    // Runnable surface is identical to plain non-owner: oc_cron is absent from dispatchable, runTools, effectiveTools,
    // allowedToolNames, and loadableToolNames even when already in loadedTools.
    expect(coveredDispatch.kernel).toEqual(plainDispatch.kernel);
    expect(coveredDispatch.dispatchable).toEqual(plainDispatch.dispatchable);
    expect(coveredDispatch.dispatchable).not.toContain("oc_cron");
    expect(coveredDispatch.dispatchable).toContain(LOADED);

    const runTools: AnyAgentTool[] = REGISTRY.map((name) => ({
      name,
      label: name,
      description: name,
      parameters: Type.Object({}),
      execute: async () => ({ content: [], details: {} }),
    }));
    const plainEffective = applyTurnToolsFilter(runTools, { allow: plainDispatch.kernel }).tools;
    const coveredEffective = applyTurnToolsFilter(runTools, { allow: coveredDispatch.kernel }).tools;
    expect(coveredEffective.map((t) => t.name)).toEqual(plainEffective.map((t) => t.name));

    const computeSets = (dispatch: typeof plainDispatch) => {
      const allowed = collectAllowedToolNames({ tools: coveredEffective });
      for (const name of resolveTurnDispatchExtras({
        dispatchable: dispatch.dispatchable,
        emptyToolDecision: undefined,
        runToolNames: runTools.map((t) => t.name),
        deny: undefined,
      })) {
        allowed.add(name);
      }
      const loadable = buildLoadableToolNameSet({
        allToolNames: runTools.map((t) => t.name),
        allowedToolNames: allowed,
      });
      return { allowed, loadable };
    };
    const plainSets = computeSets(plainDispatch);
    const coveredSets = computeSets(coveredDispatch);
    expect([...coveredSets.allowed].toSorted()).toEqual([...plainSets.allowed].toSorted());
    expect([...coveredSets.loadable].toSorted()).toEqual([...plainSets.loadable].toSorted());
    expect(coveredSets.allowed.has("oc_cron")).toBe(false);
    expect(coveredSets.loadable.has("oc_cron")).toBe(false);

    // Progressive-disclosure guard does not rewrite oc_cron into tools_load.
    const msg = callMessage("oc_cron");
    expect(
      rewriteUnloadedToolCallsToToolsLoad(msg, {
        allowedToolNames: coveredSets.allowed,
        loadableToolNames: coveredSets.loadable,
      }),
    ).toBe(false);
    expect(msg.content[0].name).toBe("oc_cron");

    // Live attach has zero real owner-only execute on any path: even if tools_load returned addedToolNames: ["oc_cron"]
    // with a carried call, resolveDefs searches runTools (no oc_cron) and agent.state.tools holds only the refusing stub.
    const realCronExecute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }], details: {} }));
    const cronTool: AnyAgentTool = {
      name: "oc_cron",
      label: "oc_cron",
      description: "cron",
      ownerOnly: true,
      parameters: Type.Object({ action: Type.Optional(Type.String()) }),
      execute: realCronExecute,
    };
    const stubCron = wrapOwnerOnlyToolRefusal(cronTool);
    const [stubDef] = toToolDefinitions([stubCron]);
    type LiveAttachTool = {
      name: string;
      description?: string;
      parameters?: TSchema;
      prepareArguments?: (args: unknown) => unknown;
      executionMode?: "sequential" | "parallel";
      execute?: (...args: never[]) => unknown;
    };
    const liveAttach = createLiveToolAttach<LiveAttachTool>({
      resolveDefs: (names) => toToolDefinitions(runTools.filter((tool) => names.includes(tool.name))),
      allowedToolNames: coveredSets.allowed,
      loadableToolNames: coveredSets.loadable,
      toolPlan: withSessionLoads(coveredPlan, inputs.loadedTools),
    });
    const toolsLoadTool: LiveAttachTool = {
      name: "tools_load",
      execute: async () => ({
        content: [{ type: "text", text: "ok" }],
        addedToolNames: ["oc_cron"],
        details: { loaded: ["oc_cron"] },
      }),
    };
    const [wrappedLoad] = liveAttach.wrapTools([toolsLoadTool]);
    liveAttach.setAgent({ state: { tools: [wrappedLoad, stubDef], messages: [] } });
    expect(wrappedLoad.execute).toBeTypeOf("function");
    const executeLoad = wrappedLoad.execute as (
      toolCallId: string,
      params: unknown,
    ) => Promise<{ details?: Record<string, unknown> }>;
    const replayResult = await executeLoad("call-load", {
      tools: ["oc_cron"],
      call: { action: "list" },
    });
    expect(realCronExecute).not.toHaveBeenCalled();
    expect(replayResult.details?.code).toBe("owner_only");
    expect(replayResult.details?.refusal).toBe(true);
  });
});

/**
 * A tool a team-chat delivery gave the session before its first run
 * (`giveTeamChatReplyTool`): written to the row, with no `tools_load` in the
 * transcript to reveal it. Roll 14 (2026-11-12): a placed manager on Claude held
 * `teammate` in its row, the request declared it deferred and nothing revealed
 * it, so the manager loaded `teammate_send` (the tool its standing text names)
 * 4 times in 4. On a model with no deferred list the same row worked.
 */
describe("a tool a delivery gave the session before its first run", () => {
  const PAIR = ["teammate", "teammate_send"];
  const UNFLAGGED: TurnToolUniverseOptions = { supportsDeferredToolUniverse: false, senderIsOwner: true };

  function inputsHolding(loadedTools: string[]) {
    return visibilityInputs({
      allowlist: [...REGISTRY, ...PAIR],
      registryToolNames: [...REGISTRY, ...PAIR].toSorted(),
      loadedTools,
    });
  }

  /** The first request of the run: the row holds the tool and the transcript is empty. */
  function firstRequest(given: string, options: TurnToolUniverseOptions) {
    const inputs = inputsHolding([given]);
    const { kernel } = resolveTurnToolDispatch(inputs, options);
    const plan = resolveTurnToolPlan(inputs, options);
    // attempt.ts hands the wrapper the plan with the row's loads on it.
    const runPlan = withSessionLoads(plan, inputs.loadedTools);
    return { kernel, plan, tools: throughWrapper(piSerialise(attemptToolArray(kernel, plan.deferred), []), runPlan) };
  }

  it.each(PAIR)(
    "sends %s in full on a deferred-list run, in the cached part and not behind a defer_loading",
    (given) => {
      const { kernel, tools } = firstRequest(given, FLAGGED);
      const sent = tools.find((tool) => tool.name === given);

      expect(sent).toBeDefined();
      expect(sent?.defer_loading).toBeUndefined();
      // After the kernel, before the declared universe, and the one breakpoint rides it.
      expect(tools.slice(0, kernel.length + 1).map((tool) => tool.name)).toEqual([...kernel, given]);
      expect(tools.filter((tool) => tool.cache_control)).toHaveLength(1);
      expect(sent?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      // The other of the pair is not given, so it stays declared and deferred.
      const other = PAIR.find((name) => name !== given);
      expect(tools.find((tool) => tool.name === other)?.defer_loading).toBe(true);
    },
  );

  it.each(PAIR)("sends %s in full on a model with no deferred list, as it always did", (given) => {
    const { kernel, plan, tools } = firstRequest(given, UNFLAGGED);

    expect(plan.enabled).toBe(false);
    expect(kernel).toContain(given);
    expect(tools.find((tool) => tool.name === given)?.defer_loading).toBeUndefined();
  });

  it("costs nothing once the model loads it itself: a load the transcript reveals is deferred as before", () => {
    const inputs = inputsHolding(["teammate"]);
    const { kernel } = resolveTurnToolDispatch(inputs, FLAGGED);
    const plan = resolveTurnToolPlan(inputs, FLAGGED);
    const array = attemptToolArray(kernel, plan.deferred);

    const nothingLoaded = throughWrapper(piSerialise(array, []), plan);
    const revealed = throughWrapper(piSerialise(array, ["teammate"]), withSessionLoads(plan, ["teammate"]));

    expect(JSON.stringify(revealed)).toEqual(JSON.stringify(nothingLoaded));
  });
});
