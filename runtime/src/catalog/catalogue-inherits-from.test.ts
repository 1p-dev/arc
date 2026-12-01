import { describe, expect, it } from "vitest";
import {
  buildPublishedCatalogue,
  INHERITS_FROM_MIN_RUNTIME,
  readProviderFile,
  resolveCatalogueInheritance,
  type ProviderFile,
} from "./catalogue-format.js";
import {
  buildCatalogueSnapshot,
  catalogueSourceDir,
  loadCatalogueSources,
  readCatalogueSources,
} from "./catalogue-holder.js";

function makeCanonicalAnthropicFile(): ProviderFile {
  return {
    provider: "anthropic",
    superseded: {},
    removed: [],
    disabled: [],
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
          tokensPerSecond: 80,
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
    const rawRouter = {
      provider: "sample-router",
      superseded: {},
      removed: [],
      disabled: [],
      models: [
        {
          id: "router-anchor",
          name: "Router Anchor",
          recommended: true,
          api: "openai-completions",
          contextWindow: 128_000,
          maxTokens: 8_192, // secret-scan-ok: model output token limit field
          reasoning: false,
          input: ["text"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          tokenizerFamily: "openai",
          capabilities: { agentic: "native", chat: "native" },
          effort: { native: "off", levels: ["off"], default: "off" },
        },
        {
          id: "sonnet-5-5-via-router",
          name: "Sonnet 5.5 (Router)",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          api: "anthropic-messages",
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
      ],
    };

    const parsed = readProviderFile(rawRouter, {
      provider: "sample-router",
      runtimeVersion: INHERITS_FROM_MIN_RUNTIME,
    });
    expect(parsed.ok, parsed.ok ? "" : parsed.errors.join("; ")).toBe(true);
    if (!parsed.ok) {
      return;
    }

    const resolved = resolveCatalogueInheritance([anthropic, parsed.value]);
    expect(resolved.ok, resolved.ok ? "" : resolved.errors.join("; ")).toBe(true);
    if (!resolved.ok) {
      return;
    }

    const child = resolved.value[1].models[1];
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

  it("gates inheritsFrom on minRuntimeVersion >= 4.0.45 and drops the row cleanly on older runtimes", () => {
    expect(INHERITS_FROM_MIN_RUNTIME).toBe("4.0.45");

    const missingVersion = {
      provider: "sample-router",
      superseded: {},
      removed: [],
      disabled: [],
      models: [
        {
          id: "sonnet-missing-min",
          name: "Sonnet Missing Min",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        },
      ],
    };
    const missingRes = readProviderFile(missingVersion, {
      provider: "sample-router",
      runtimeVersion: INHERITS_FROM_MIN_RUNTIME,
    });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.errors.some((e) => e.includes(`minRuntimeVersion ${INHERITS_FROM_MIN_RUNTIME}`))).toBe(true);
    }

    for (const tooOld of ["4.0.40", "4.0.41", "4.0.42", "4.0.43", "4.0.44"]) {
      const oldVersion = {
        provider: "sample-router",
        superseded: {},
        removed: [],
        disabled: [],
        models: [
          {
            id: "sonnet-old-min",
            name: "Sonnet Old Min",
            inheritsFrom: "anthropic/claude-sonnet-5-5",
            minRuntimeVersion: tooOld,
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
          },
        ],
      };
      const oldRes = readProviderFile(oldVersion, {
        provider: "sample-router",
        runtimeVersion: INHERITS_FROM_MIN_RUNTIME,
      });
      expect(oldRes.ok, `minRuntimeVersion ${tooOld} must fail`).toBe(false);
      if (!oldRes.ok) {
        expect(oldRes.errors.some((e) => e.includes(`minRuntimeVersion ${INHERITS_FROM_MIN_RUNTIME}`))).toBe(true);
      }
    }

    const gated = {
      provider: "sample-router",
      superseded: {},
      removed: [],
      disabled: [],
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
    // Older shipped runtimes (including v4.0.44 Beta hotfix) drop the row cleanly before validation.
    for (const olderRuntime of ["4.0.41", "4.0.42", "4.0.43", "4.0.44", "4.0.44-dev"]) {
      const strictRead = readProviderFile(gated, {
        provider: "sample-router",
        runtimeVersion: olderRuntime,
      });
      expect(strictRead.ok, `strict read on ${olderRuntime}`).toBe(true);
      if (strictRead.ok) {
        expect(strictRead.value.models).toEqual([]);
      }
      const lenientRead = readProviderFile(gated, {
        provider: "sample-router",
        runtimeVersion: olderRuntime,
        lenient: true,
      });
      expect(lenientRead.ok, `lenient read on ${olderRuntime}`).toBe(true);
      if (lenientRead.ok) {
        expect(lenientRead.value.models).toEqual([]);
      }
    }

    const malformedLenient = readProviderFile(
      {
        provider: "sample-router",
        superseded: {},
        removed: [],
        disabled: [],
        models: [
          {
            id: "bad-ref",
            name: "Bad Ref",
            inheritsFrom: "not-a-canonical-ref",
            minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
            cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
          },
        ],
      },
      {
        provider: "sample-router",
        runtimeVersion: INHERITS_FROM_MIN_RUNTIME,
        lenient: true,
      },
    );
    expect(malformedLenient.ok).toBe(true);
    if (malformedLenient.ok) {
      expect(malformedLenient.value.models).toEqual([]);
    }
  });

  it("requires child.minRuntimeVersion >= target.minRuntimeVersion during resolution", () => {
    const anthropic = makeCanonicalAnthropicFile();
    anthropic.models[0].minRuntimeVersion = "4.0.46";

    const tooEarlyChild: ProviderFile = {
      provider: "r-early",
      superseded: {},
      removed: [],
      disabled: [],
      models: [
        {
          id: "early-child",
          name: "Early Child",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: "4.0.45",
          cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        } as unknown as ProviderFile["models"][number],
      ],
    };
    const earlyRes = resolveCatalogueInheritance([anthropic, tooEarlyChild]);
    expect(earlyRes.ok).toBe(false);
    if (!earlyRes.ok) {
      expect(earlyRes.errors.some((e) => e.includes("must be at or above target"))).toBe(true);
    }

    const matchingChild: ProviderFile = {
      ...tooEarlyChild,
      models: [
        {
          ...tooEarlyChild.models[0],
          minRuntimeVersion: "4.0.46",
        },
      ],
    };
    const okRes = resolveCatalogueInheritance([anthropic, matchingChild]);
    expect(okRes.ok, okRes.ok ? "" : okRes.errors.join("; ")).toBe(true);
  });

  it("rejects dangling target, self-reference, and chained inheritance", () => {
    const anthropic = makeCanonicalAnthropicFile();

    const dangling: ProviderFile = {
      provider: "r1",
      superseded: {},
      removed: [],
      disabled: [],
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
    const danglingRes = resolveCatalogueInheritance([anthropic, dangling]);
    expect(danglingRes.ok).toBe(false);
    if (!danglingRes.ok) {
      expect(danglingRes.errors.some((e) => e.includes("not a current row"))).toBe(true);
    }

    const selfRef: ProviderFile = {
      provider: "r2",
      superseded: {},
      removed: [],
      disabled: [],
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
    const selfRes = resolveCatalogueInheritance([anthropic, selfRef]);
    expect(selfRes.ok).toBe(false);
    if (!selfRes.ok) {
      expect(selfRes.errors.some((e) => e.includes("cannot reference itself"))).toBe(true);
    }

    const middle: ProviderFile = {
      provider: "r3",
      superseded: {},
      removed: [],
      disabled: [],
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
      superseded: {},
      removed: [],
      disabled: [],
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
    const chainedRes = resolveCatalogueInheritance([anthropic, middle, chained]);
    expect(chainedRes.ok).toBe(false);
    if (!chainedRes.ok) {
      expect(chainedRes.errors.some((e) => e.includes("chained inheritance is not allowed"))).toBe(true);
    }
  });

  it("allows recommended with minRuntimeVersion when every chat row is gated at or above it (4.0.44 / 4.0.44-dev vs 4.0.45 / 4.0.45-dev)", () => {
    const anthropic = makeCanonicalAnthropicFile();
    const allGatedRouter = {
      provider: "player-one-sample",
      account: {
        billingNote: "Billed through Player One.",
        accountPlan: true,
      },
      billing: { perToken: true, plan: true },
      speedSource: { basis: "borrowed", note: "test" },
      superseded: {},
      removed: [],
      disabled: [],
      models: [
        {
          id: "claude-sonnet-5-5",
          name: "Claude Sonnet 5.5",
          recommended: true,
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
        },
        {
          id: "claude-sonnet-later",
          name: "Claude Sonnet Later",
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: "4.0.46",
        },
      ],
    };

    // Pre-4.0.45 runtimes (including v4.0.44 Beta hotfix and 4.0.43-dev / 4.0.44-dev) drop every chat row cleanly -> 0 rows, no errors.
    for (const older of ["4.0.42", "4.0.43", "4.0.43-dev", "4.0.44", "4.0.44-dev"]) {
      const read = readProviderFile(allGatedRouter, {
        provider: "player-one-sample",
        runtimeVersion: older,
      });
      expect(read.ok, `read on ${older}`).toBe(true);
      if (read.ok) {
        expect(read.value.models).toEqual([]);
      }
    }

    // 4.0.45-dev, 4.0.45, and unstamped 0.0.0 / 0.0.0-dev.* builds keep the recommended row and resolve inheritsFrom cleanly.
    for (const current of ["4.0.45-dev", "4.0.45", "0.0.0", "0.0.0-dev.202611291915+38647b1"]) {
      const read = readProviderFile(allGatedRouter, {
        provider: "player-one-sample",
        runtimeVersion: current,
      });
      expect(read.ok, `read on ${current}: ${read.ok ? "" : read.errors.join("; ")}`).toBe(true);
      if (!read.ok) {
        continue;
      }
      const resolved = resolveCatalogueInheritance([anthropic, read.value]);
      expect(resolved.ok, `resolve on ${current}: ${resolved.ok ? "" : resolved.errors.join("; ")}`).toBe(true);
      if (resolved.ok) {
        const expectedCount = current.startsWith("0.0.0") ? 2 : 1;
        expect(resolved.value[1].models).toHaveLength(expectedCount);
        expect(resolved.value[1].models[0]?.recommended).toBe(true);
        expect(resolved.value[1].models[0]?.inheritsFrom).toBe("anthropic/claude-sonnet-5-5");
      }
    }
  });

  it("shipped player-one-provider catalogue drops all rows on 4.0.44 and loads all 14 rows on 4.0.45 and main dev builds", () => {
    const dir = catalogueSourceDir();
    const { index, files } = readCatalogueSources(dir);
    const published = buildPublishedCatalogue(index, files);
    const publishedFiles = new Map(published.providers.map((provider) => [provider.id, provider.bytes]));

    // v4.0.44 Beta hotfix (and 4.0.43-dev / 4.0.44-dev) lacks inheritsFrom: every player-one-provider row must be dropped cleanly.
    for (const older of ["4.0.43-dev", "4.0.44", "4.0.44-dev"]) {
      for (const lenient of [false, true]) {
        const snapshot = buildCatalogueSnapshot({
          index: published.index,
          indexBytes: published.indexBytes,
          files: publishedFiles,
          origin: lenient ? "cache" : "bundled",
          runtimeVersion: older,
          lenient,
        });
        expect(snapshot.ok, `${older} (lenient=${lenient}): ${snapshot.ok ? "" : snapshot.errors.join("; ")}`).toBe(
          true,
        );
        if (snapshot.ok) {
          const p1p = snapshot.value.providers.find((provider) => provider.id === "player-one-provider");
          expect(p1p, `${older} includes player-one-provider`).toBeDefined();
          expect(p1p?.models, `${older} (lenient=${lenient}) drops player-one-provider rows`).toEqual([]);
        }
      }
    }

    // 4.0.45, 4.0.45-dev, and unstamped 0.0.0 / 0.0.0-dev.* builds load and resolve all 14 rows cleanly.
    for (const current of ["4.0.45", "4.0.45-dev", "0.0.0", "0.0.0-dev.202611291915+38647b1"]) {
      const snapshot = loadCatalogueSources(dir, { runtimeVersion: current });
      const p1p = snapshot.providers.find((provider) => provider.id === "player-one-provider");
      expect(p1p, `${current} includes player-one-provider`).toBeDefined();
      expect(p1p?.models, `${current} loads all 14 player-one-provider rows`).toHaveLength(14);
      expect(p1p?.models.find((row) => row.recommended)?.id).toBe("claude-opus-5-5");
    }
  });

  it("still rejects recommended with minRuntimeVersion when any chat row is ungated or gated lower", () => {
    const withUngatedSibling = {
      provider: "mixed-router",
      superseded: {},
      removed: [],
      disabled: [],
      models: [
        {
          id: "ungated-sibling",
          name: "Ungated Sibling",
          api: "openai-completions",
          contextWindow: 128_000,
          maxTokens: 8_192, // secret-scan-ok: model output token limit field
          reasoning: false,
          input: ["text"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          tokenizerFamily: "openai",
          capabilities: { agentic: "native", chat: "native" },
          effort: { native: "off", levels: ["off"], default: "off" },
        },
        {
          id: "gated-rec",
          name: "Gated Rec",
          recommended: true,
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
        },
      ],
    };
    const ungatedRes = readProviderFile(withUngatedSibling, { provider: "mixed-router" });
    expect(ungatedRes.ok).toBe(false);
    if (!ungatedRes.ok) {
      expect(ungatedRes.errors.some((e) => e.includes("is recommended, so it cannot carry minRuntimeVersion"))).toBe(
        true,
      );
    }

    const withLowerGatedSibling = {
      provider: "lower-gated-router",
      superseded: {},
      removed: [],
      disabled: [],
      models: [
        {
          id: "earlier-gated-sibling",
          name: "Earlier Gated Sibling",
          minRuntimeVersion: "4.0.40",
          api: "openai-completions",
          contextWindow: 128_000,
          maxTokens: 8_192, // secret-scan-ok: model output token limit field
          reasoning: false,
          input: ["text"],
          cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          tokenizerFamily: "openai",
          capabilities: { agentic: "native", chat: "native" },
          effort: { native: "off", levels: ["off"], default: "off" },
        },
        {
          id: "later-gated-rec",
          name: "Later Gated Rec",
          recommended: true,
          inheritsFrom: "anthropic/claude-sonnet-5-5",
          minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
        },
      ],
    };
    const lowerRes = readProviderFile(withLowerGatedSibling, { provider: "lower-gated-router" });
    expect(lowerRes.ok).toBe(false);
    if (!lowerRes.ok) {
      expect(lowerRes.errors.some((e) => e.includes("is recommended, so it cannot carry minRuntimeVersion"))).toBe(
        true,
      );
    }
  });

  it("strips capabilities.judgement and judgementLimits when the inheriting provider has no judgementApi", () => {
    const maker: ProviderFile = {
      provider: "openai",
      judgementApi: "openai-decisions",
      superseded: {},
      removed: [],
      disabled: [],
      models: [
        {
          id: "gpt-6-luna",
          name: "GPT-6 Luna",
          recommended: true,
          api: "openai-responses",
          contextWindow: 1_050_000,
          maxTokens: 128_000, // secret-scan-ok: model output token limit field
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0.4, output: 2, cacheRead: 0.04, cacheWrite: 0.5 },
          capabilities: { agentic: "native", coding: "native", judgement: "limited" },
          judgementLimits: { maxQuestionInputTokens: 64_000, maxRequestInputTokens: 128_000 },
          grades: { power: 6, speed: 7, speedBasis: "measured" },
          effort: { native: "medium", levels: ["off", "low", "medium", "high"], default: "medium" },
          tokenizerFamily: "openai-o200k",
        },
      ],
    };

    const chatOnlyRouter = readProviderFile(
      {
        provider: "chat-router",
        superseded: {},
        removed: [],
        disabled: [],
        models: [
          {
            id: "gpt-6-luna",
            name: "GPT-6 Luna",
            recommended: true,
            inheritsFrom: "openai/gpt-6-luna",
            minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          },
        ],
      },
      { provider: "chat-router", runtimeVersion: INHERITS_FROM_MIN_RUNTIME },
    );
    expect(chatOnlyRouter.ok).toBe(true);
    if (!chatOnlyRouter.ok) {
      return;
    }

    const resolvedChatOnly = resolveCatalogueInheritance([maker, chatOnlyRouter.value]);
    expect(resolvedChatOnly.ok, resolvedChatOnly.ok ? "" : resolvedChatOnly.errors.join("; ")).toBe(true);
    if (resolvedChatOnly.ok) {
      const row = resolvedChatOnly.value[1].models[0];
      expect(row?.capabilities?.judgement).toBeUndefined();
      expect(row?.capabilities?.agentic).toBe("native");
      expect(row?.judgementLimits).toBeUndefined();
    }

    const routerWithJudgement = readProviderFile(
      {
        provider: "judging-router",
        judgementApi: "openai-decisions",
        superseded: {},
        removed: [],
        disabled: [],
        models: [
          {
            id: "gpt-6-luna",
            name: "GPT-6 Luna",
            recommended: true,
            inheritsFrom: "openai/gpt-6-luna",
            minRuntimeVersion: INHERITS_FROM_MIN_RUNTIME,
          },
        ],
      },
      { provider: "judging-router", runtimeVersion: INHERITS_FROM_MIN_RUNTIME },
    );
    expect(routerWithJudgement.ok).toBe(true);
    if (!routerWithJudgement.ok) {
      return;
    }

    const resolvedJudging = resolveCatalogueInheritance([maker, routerWithJudgement.value]);
    expect(resolvedJudging.ok, resolvedJudging.ok ? "" : resolvedJudging.errors.join("; ")).toBe(true);
    if (resolvedJudging.ok) {
      const row = resolvedJudging.value[1].models[0];
      expect(row?.capabilities?.judgement).toBe("limited");
      expect(row?.judgementLimits).toEqual({ maxQuestionInputTokens: 64_000, maxRequestInputTokens: 128_000 });
    }
  });
});
