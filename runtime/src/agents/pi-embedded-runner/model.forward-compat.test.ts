import { describe, expect, it } from "vitest";
import {
  buildForwardCompatTemplate,
  expectResolvedForwardCompatFallbackWithRegistryResult,
} from "./model.forward-compat.test-support.js";
import { resolveModelWithRegistry } from "./model.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";

const ANTHROPIC_OPUS_TEMPLATE = buildForwardCompatTemplate({
  id: "claude-opus-4-5",
  name: "Claude Opus 4.5",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
});

const ANTHROPIC_SONNET_TEMPLATE = buildForwardCompatTemplate({
  id: "claude-sonnet-4-5",
  name: "Claude Sonnet 4.5",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
});

// The dynamic-hook control case. It used zai/glm-5 until GLM-5 left the
// catalogue on 2026-09-24, then github-copilot until Copilot joined the
// catalogue the same day: a curated provider's suppress hook drops every
// uncurated id before the hook runs, so the control is a fixture provider no
// catalogue names.
const DYNAMIC_FORWARD_COMPAT_CASE = {
  provider: "player-one-fixture-dynamic",
  id: "player-one-fixture-dynamic-next",
  expectedModel: {
    provider: "player-one-fixture-dynamic",
    id: "player-one-fixture-dynamic-next",
    api: "openai-responses",
  },
  registryEntries: [
    {
      provider: "player-one-fixture-dynamic",
      modelId: "player-one-fixture-dynamic-template",
      model: buildForwardCompatTemplate({
        id: "player-one-fixture-dynamic-template",
        name: "Fixture template",
        provider: "player-one-fixture-dynamic",
        api: "openai-responses",
        baseUrl: "https://fixture.example.com/v1",
        input: ["text", "image"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        maxTokens: 128000,
      }),
    },
  ],
} as const;

function createRuntimeHooks() {
  return createProviderRuntimeTestMock({
    handledDynamicProviders: ["anthropic", "player-one-fixture-dynamic", "openai-codex"],
  });
}

function createRegistry(entries: Array<{ provider: string; modelId: string; model: Record<string, unknown> }>) {
  return {
    find(provider: string, modelId: string) {
      const match = entries.find((entry) => entry.provider === provider && entry.modelId === modelId);
      return match?.model ?? null;
    },
  } as never;
}

// RATIFIED by operator ruling on 2026-09-01: a retired Anthropic id is NOT
// synthesised from a sibling template at resolve time. These two cases used to
// assert the opposite. The one dispatch path (a033b462b) resolves an explicit
// id or fails, and failing honestly beats silently swapping in a model the
// operator never chose -- the misreport class this round has been closing.
// claude-sonnet-4-6 is parked in DISABLED and claude-opus-4-7 is superseded
// (not curated; claude-opus-4-6 was restored as a manual-only row on
// 2026-11-29), so neither has a current row to resolve to.
//
// The forward-compat guarantee did not vanish, it MOVED: the boot scan in
// catalog/model-routing-check.ts rewrites a stale PERSISTED pin to the provider
// flagship. That is already pinned by "replaces a stale anthropic primary with
// the flagship" in model-routing-check.test.ts, so it is cited here rather than
// duplicated. What is lost, knowingly, is the request-time mapping for an API
// caller passing an old id: it now gets an honest miss.
function expectNoSiblingSynthesis(params: { modelId: string; templateId: string; template: Record<string, unknown> }) {
  const modelRegistry = createRegistry([
    {
      provider: "anthropic",
      modelId: params.templateId,
      model: params.template,
    },
  ]);
  const runtimeHooks = createRuntimeHooks();
  // Prove the test is non-vacuous: the mock dynamic hook would synthesise this
  // id from its sibling template if curated suppression did not block it first.
  expect(
    runtimeHooks.runProviderDynamicModel({
      provider: "anthropic",
      context: { modelId: params.modelId, modelRegistry },
    }),
    `mock dynamic hook should be able to synthesise anthropic/${params.modelId} from ${params.templateId}`,
  ).toMatchObject({ provider: "anthropic", id: params.modelId });
  expect(
    resolveModelWithRegistry({
      provider: "anthropic",
      modelId: params.modelId,
      agentDir: "/tmp/agent",
      modelRegistry,
      runtimeHooks,
    }),
    `anthropic/${params.modelId} must not be synthesised from ${params.templateId}`,
  ).toBeUndefined();
}

function runDynamicForwardCompatFallback() {
  const result = resolveModelWithRegistry({
    provider: DYNAMIC_FORWARD_COMPAT_CASE.provider,
    modelId: DYNAMIC_FORWARD_COMPAT_CASE.id,
    agentDir: "/tmp/agent",
    modelRegistry: createRegistry(
      DYNAMIC_FORWARD_COMPAT_CASE.registryEntries.map((entry) => ({
        provider: entry.provider,
        modelId: entry.modelId,
        model: entry.model,
      })),
    ),
    runtimeHooks: createRuntimeHooks(),
  });
  expectResolvedForwardCompatFallbackWithRegistryResult({
    result,
    expectedModel: DYNAMIC_FORWARD_COMPAT_CASE.expectedModel,
  });
}

describe("resolveModel forward-compat tail", () => {
  it("does not synthesise a retired claude-opus-4-7 from its 4-5 sibling", () => {
    expectNoSiblingSynthesis({
      modelId: "claude-opus-4-7",
      templateId: "claude-opus-4-5",
      template: ANTHROPIC_OPUS_TEMPLATE,
    });
  });

  it("does not synthesise a retired claude-sonnet-4-6 from its 4-5 sibling", () => {
    expectNoSiblingSynthesis({
      modelId: "claude-sonnet-4-6",
      templateId: "claude-sonnet-4-5",
      template: ANTHROPIC_SONNET_TEMPLATE,
    });
  });

  // The ratification is NOT a blanket removal, and this case is the control
  // that proves it: a provider whose dynamic-model hook handles the id still
  // resolves one. Without it, a future change could delete dynamic resolution
  // entirely and both assertions above would still pass.
  it("still resolves a forward-compat model through the provider hook", runDynamicForwardCompatFallback);
});
