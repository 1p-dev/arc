import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Context, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
  resolveTurnAllowList,
  resolveTurnToolPlan,
  type ToolVisibilityTurnInputs,
  type TurnToolUniverseOptions,
} from "../tools/policy/turn-allow-list.js";
import { createAnthropicNativeCacheControlWrapper } from "./proxy-stream-wrappers.js";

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
