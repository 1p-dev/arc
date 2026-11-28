import { describe, expect, it } from "vitest";
import {
  checkProviderFile,
  INHERITS_FROM_MIN_RUNTIME,
  readProviderFile,
  resolveCatalogueInheritance,
  type ProviderFile,
} from "./catalogue-format.js";

function makeCanonicalAnthropicFile(): ProviderFile {
  return {
    provider: "anthropic",
    models: [
      {
        id: "claude-sonnet-5-5",
        name: "Claude Sonnet 5.5",
        api: "anthropic-messages",
        contextWindow: 1_000_000,
        maxTokens: 64_000, // secret-scan-ok: model output token limit field
        reasoning: true,
        input: ["text", "image", "document"],
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        capabilities: { agentic: "native", chat: "native", coding: "native" },
        grades: {
          power: 9,
          speed: 7,
          speedBasis: "measured",
          speedSource: "artificial-analysis",
          outputTokensPerSecond: 80,
        },
        effort: {
          native: "adaptive",
          levels: ["off", "low", "medium", "high", "max", "adaptive"],
          default: "adaptive",
        },
        compat: { anthropicAdaptiveThinking: true },
        tokenizerFamily: "anthropic",
        tagline: "Fast frontier Claude",
        description: "Canonical Claude Sonnet 5.5",
        releasedAt: "2026-09-01",
      },
    ],
  };
}

describe("catalogue inheritsFrom row pointer", () => {
  it("resolves valid inheritsFrom rows, stamps borrowed speedBasis, and keeps child cost/id/name", () => {
    const anthropic = makeCanonicalAnthropicFile();
    const routerFile: ProviderFile = {
      provider: "sample-router",
      models: [
        {
          id: "sonnet-5-5-via-router",
          name: "Sonnet 5.5 (Router)",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          api: "anthropic-messages",
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        } as unknown as ProviderFile["models"][number],
      ],
    };

    expect(checkProviderFile(routerFile)).toEqual([]);
    const resolved = resolveCatalogueInheritance([anthropic, routerFile]);
    expect(resolved.errors).toEqual([]);

    const child = resolved.files[1].models[0];
    expect(child.id).toBe("sonnet-5-5-via-router");
    expect(child.name).toBe("Sonnet 5.5 (Router)");
    expect(child.inheritsFrom).toBe("anthropic/claude-sonnet-5-5");
    expect(child.contextWindow).toBe(1_000_000);
    expect(child.maxTokens).toBe(64_000);
    expect(child.reasoning).toBe(true);
    expect(child.input).toEqual(["text", "image", "document"]);
    expect(child.capabilities).toEqual({ agentic: "native", chat: "native", coding: "native" });
    expect(child.grades?.speedBasis).toBe("borrowed");
    expect(child.effort?.native).toBe("adaptive");
    expect(child.compat?.anthropicAdaptiveThinking).toBe(true);
    expect(child.tokenizerFamily).toBe("anthropic");
  });

  it("gates inheritsFrom on minRuntimeVersion >= 4.0.41 and drops the row cleanly on older runtimes", () => {
    const missingVersion = {
      provider: "sample-router",
      models: [
        {
          id: "sonnet-missing-min",
          name: "Sonnet Missing Min",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
      ],
    };
    const errorsMissing = checkProviderFile(missingVersion);
    expect(errorsMissing.some((e) => e.includes(`minRuntimeVersion ${INHERITS_FROM_MIN_RUNTIME}`))).toBe(true);

    const oldVersion = {
      provider: "sample-router",
      models: [
        {
          id: "sonnet-old-min",
          name: "Sonnet Old Min",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: "4.0.40",
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
      ],
    };
    const errorsOld = checkProviderFile(oldVersion);
    expect(errorsOld.some((e) => e.includes(`minRuntimeVersion ${INHERITS_FROM_MIN_RUNTIME}`))).toBe(true);

    const gated = {
      provider: "sample-router",
      models: [
        {
          id: "sonnet-gated",
          name: "Sonnet Gated",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
      ],
    };
    const oldRuntimeRead = readProviderFile(gated, { runtimeVersion: "4.0.40" });
    expect(oldRuntimeRead.file?.models).toEqual([]);
    expect(oldRuntimeRead.dropped).toHaveLength(1);
  });

  it("rejects dangling target, self-reference, and chained inheritance", () => {
    const anthropic = makeCanonicalAnthropicFile();

    const dangling: ProviderFile = {
      provider: "r1",
      models: [
        {
          id: "m1",
          name: "M1",
          inheritsFrom: "anthropic/does-not-exist",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        } as unknown as ProviderFile["models"][number],
      ],
    };
    expect(resolveCatalogueInheritance([anthropic, dangling]).errors.some((e) => e.includes("not a current row"))).toBe(
      true,
    );

    const selfRef: ProviderFile = {
      provider: "r2",
      models: [
        {
          id: "m1",
          name: "M1",
          inheritsFrom: "r2/m1",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
        } as unknown as ProviderFile["models"][number],
      ],
    };
    expect(
      resolveCatalogueInheritance([anthropic, selfRef]).errors.some((e) => e.includes("cannot reference itself")),
    ).toBe(true);

    const middle: ProviderFile = {
      provider: "r3",
      models: [
        {
          id: "mid",
          name: "Mid",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        } as unknown as ProviderFile["models"][number],
      ],
    };
    const chained: ProviderFile = {
      provider: "r4",
      models: [
        {
          id: "leaf",
          name: "Leaf",
          inheritsFrom: "r3/mid",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        } as unknown as ProviderFile["models"][number],
      ],
    };
    expect(
      resolveCatalogueInheritance([anthropic, middle, chained]).errors.some((e) =>
        e.includes("chained inheritance is not allowed"),
      ),
    ).toBe(true);
  });
});
