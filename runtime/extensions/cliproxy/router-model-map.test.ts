import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DiscoveredRouterModelRaw,
  RouterModelMapConfig,
} from "../../src/agents/providers/router-provider.types.js";
import {
  exportCliProxyModelAliases,
  operatorRouterModelMapPath,
  parseRouterModelMapConfig,
  readOperatorRouterModelMap,
  resolveRouterModelMapping,
  type RouterCanonicalModelRow,
  type RouterCatalogueLookup,
} from "./src/router-model-map.js";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-router-map-"));
  tempDirs.push(dir);
  return dir;
}

const CANONICAL_ROWS: readonly RouterCanonicalModelRow[] = [
  {
    provider: "anthropic",
    id: "claude-opus-4-6",
    name: "Claude Opus 4.6",
    api: "anthropic-messages",
    reasoning: true,
    input: ["text", "image", "document"],
    contextWindow: 1_000_000,
    maxTokens: 64_000, // secret-scan-ok: model output token limit field
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    capabilities: { agentic: "native", chat: "native", coding: "native" },
  },
  {
    provider: "anthropic",
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    api: "anthropic-messages",
    reasoning: true,
    input: ["text", "image", "document"],
    contextWindow: 1_000_000,
    maxTokens: 64_000, // secret-scan-ok: model output token limit field
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    capabilities: { agentic: "native", chat: "native", coding: "native" },
  },
  {
    provider: "openai",
    id: "gpt-5.4",
    name: "GPT-5.4",
    api: "openai-responses",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 400_000,
    maxTokens: 128_000, // secret-scan-ok: model output token limit field
    cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
    capabilities: { agentic: "native", chat: "native" },
  },
];

const catalogLookup: RouterCatalogueLookup = {
  findRow: (provider, id) =>
    CANONICAL_ROWS.find(
      (r) => r.provider.toLowerCase() === provider.toLowerCase() && r.id.toLowerCase() === id.toLowerCase(),
    ),
  findByBareId: (id) => CANONICAL_ROWS.filter((r) => r.id.toLowerCase() === id.toLowerCase()),
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("router-model-map", () => {
  it("enforces inbound precedence: operator override > extension map > deterministic catalogue > unmapped", () => {
    const stateDir = makeTempStateDir();
    const overrideDir = path.join(stateDir, "router-model-maps");
    fs.mkdirSync(overrideDir, { recursive: true });
    const operatorOverrideOnDisk: RouterModelMapConfig = {
      version: 1,
      entries: [
        {
          routerId: "my-claude-alias",
          canonical: "anthropic/claude-opus-4-6",
          wire: "anthropic-messages",
          costMode: "override",
          costOverride: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
        },
      ],
    };
    fs.writeFileSync(path.join(overrideDir, "test-router.json"), JSON.stringify(operatorOverrideOnDisk), "utf8");
    const operatorOverride = readOperatorRouterModelMap("test-router", stateDir);
    expect(operatorOverride).toBeDefined();

    const defaultMap: RouterModelMapConfig = {
      version: 1,
      entries: [
        {
          routerId: "my-claude-alias",
          canonical: "anthropic/claude-sonnet-5-5",
          wire: "anthropic-messages",
        },
        {
          routerId: "ext-mapped-gpt",
          canonical: "openai/gpt-5.4",
          wire: "openai-responses",
        },
      ],
    };

    const rawModels: DiscoveredRouterModelRaw[] = [
      { id: "my-claude-alias", ownedBy: "anthropic" },
      { id: "ext-mapped-gpt", ownedBy: "openai" },
      { id: "claude-sonnet-5.5(high)", ownedBy: "anthropic" },
      {
        id: "local-finetune-70b",
        displayName: "Local Finetune 70B",
        ownedBy: "local",
        contextWindow: 65_536,
        input: ["text", "image"],
        billing: { mode: "free", label: "Self-hosted" },
      },
      { id: "mystery-model-x" },
    ];

    const wireBaseUrls = {
      "anthropic-messages": "http://127.0.0.1:8317",
      "openai-responses": "http://127.0.0.1:8317/v1",
      "openai-completions": "http://127.0.0.1:8317/v1",
    } as const;

    const enriched = rawModels.map((rawModel) =>
      resolveRouterModelMapping({
        rawModel,
        defaultApi: "openai-completions",
        wireBaseUrls,
        defaultMap,
        operatorOverride,
        catalogLookup,
      }),
    );

    // Every single router-listed model is emitted.
    expect(enriched.map((m) => m.id)).toEqual([
      "my-claude-alias",
      "ext-mapped-gpt",
      "claude-sonnet-5.5(high)",
      "local-finetune-70b",
      "mystery-model-x",
    ]);

    // 1. Operator override beats extension map.
    const overrideHit = enriched[0];
    expect(overrideHit.mappingStatus).toBe("override");
    expect(overrideHit.canonicalRef).toBe("anthropic/claude-opus-4-6");
    expect(overrideHit.api).toBe("anthropic-messages");
    expect(overrideHit.baseUrl).toBe("http://127.0.0.1:8317");
    expect(overrideHit.costUnknown).toBe(false);
    expect(overrideHit.cost).toEqual({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 });

    // 2. Extension default map applies when no operator override matches.
    const extHit = enriched[1];
    expect(extHit.mappingStatus).toBe("extension-map");
    expect(extHit.canonicalRef).toBe("openai/gpt-5.4");
    expect(extHit.api).toBe("openai-responses");
    expect(extHit.costUnknown).toBe(true);

    // 3. Deterministic catalogue match: strips thinking suffix + normalizes Claude dots.
    const catHit = enriched[2];
    expect(catHit.mappingStatus).toBe("catalogue-match");
    expect(catHit.canonicalRef).toBe("anthropic/claude-sonnet-5-5");
    expect(catHit.pinnedEffort).toBe("high");
    expect(catHit.api).toBe("anthropic-messages");
    expect(catHit.baseUrl).toBe("http://127.0.0.1:8317");
    expect(catHit.contextWindowKnown).toBe(true);
    expect(catHit.costUnknown).toBe(true);
    expect(catHit.billing).toBeUndefined();

    // 4. Unmapped local model preserves real reported metadata without inventing grades or prices.
    const localHit = enriched[3];
    expect(localHit.mappingStatus).toBe("unmapped");
    expect(localHit.canonicalRef).toBeUndefined();
    expect(localHit.name).toBe("Local Finetune 70B");
    expect(localHit.contextWindow).toBe(65_536);
    expect(localHit.contextWindowKnown).toBe(true);
    expect(localHit.maxTokensKnown).toBe(false);
    expect(localHit.input).toEqual(["text", "image"]);
    expect(localHit.costUnknown).toBe(true);
    expect(localHit.billing).toEqual({ mode: "free", label: "Self-hosted" });
    expect(localHit.capabilities).toBeUndefined();

    // 5. Completely sparse unmapped model marks contextWindowKnown=false, maxTokensKnown=false, costUnknown=true.
    const mystery = enriched[4];
    expect(mystery.mappingStatus).toBe("unmapped");
    expect(mystery.canonicalRef).toBeUndefined();
    expect(mystery.contextWindowKnown).toBe(false);
    expect(mystery.maxTokensKnown).toBe(false);
    expect(mystery.costUnknown).toBe(true);
    expect(mystery.billing).toBeUndefined();
  });

  it("never takes a superseded successor's identity, whatever the map or its flag says", () => {
    // A lookup that follows `superseded` whenever it is allowed to, as the curated one does.
    const supersessionLookup: RouterCatalogueLookup = {
      findRow: (provider, id, opts) => {
        const direct = catalogLookup.findRow(provider, id);
        if (direct || opts?.followSupersession === false) {
          return direct;
        }
        return id === "claude-opus-4-7" ? catalogLookup.findRow("anthropic", "claude-sonnet-5-5") : undefined;
      },
      findByBareId: (id, opts) => {
        const direct = catalogLookup.findByBareId(id);
        if (direct.length > 0 || opts?.followSupersession === false) {
          return direct;
        }
        return id === "claude-opus-4-7" ? CANONICAL_ROWS.filter((r) => r.id === "claude-sonnet-5-5") : [];
      },
    };
    const optedIn: RouterModelMapConfig = {
      version: 1,
      matchers: { followCatalogueSupersession: true },
      entries: [{ routerId: "pinned-old", canonical: "anthropic/claude-opus-4-7", wire: "anthropic-messages" }],
    };

    for (const rawModel of [
      { id: "claude-opus-4-7", ownedBy: "anthropic" },
      { id: "anthropic/claude-opus-4-7" },
      { id: "pinned-old", ownedBy: "anthropic" },
    ] satisfies DiscoveredRouterModelRaw[]) {
      const row = resolveRouterModelMapping({
        rawModel,
        defaultApi: "openai-completions",
        operatorOverride: optedIn,
        catalogLookup: supersessionLookup,
      });
      expect(row.canonicalRef === "anthropic/claude-sonnet-5-5").toBe(false);
      expect(row.name).toBe(rawModel.id);
      expect(row.contextWindowKnown).toBe(false);
      expect(row.capabilities).toBeUndefined();
    }
  });

  it("maps a router id through an identity hint to the maker's own row, and only to an exact row", () => {
    const hinted = resolveRouterModelMapping({
      rawModel: { id: "claude-opus-4-6-high", ownedBy: "antigravity" },
      defaultApi: "openai-completions",
      catalogLookup,
      identityHint: { baseId: "claude-opus-4-6", makerProvider: "anthropic" },
    });
    expect(hinted.id).toBe("claude-opus-4-6-high");
    expect(hinted.canonicalRef).toBe("anthropic/claude-opus-4-6");
    expect(hinted.mappingStatus).toBe("catalogue-match");
    expect(hinted.name).toBe("Claude Opus 4.6");

    const unknownBase = resolveRouterModelMapping({
      rawModel: { id: "claude-opus-9-high", ownedBy: "antigravity" },
      defaultApi: "openai-completions",
      catalogLookup,
      identityHint: { baseId: "claude-opus-9", makerProvider: "anthropic" },
    });
    expect(unknownBase.mappingStatus).toBe("unmapped");
    expect(unknownBase.name).toBe("claude-opus-9-high");
  });

  it("rejects path traversal in operator override provider ids and fails open on malformed JSON", () => {
    const stateDir = makeTempStateDir();
    expect(operatorRouterModelMapPath("../escape", stateDir)).toBeUndefined();
    expect(operatorRouterModelMapPath("a/b", stateDir)).toBeUndefined();
    expect(readOperatorRouterModelMap("../escape", stateDir)).toBeUndefined();

    const dir = path.join(stateDir, "router-model-maps");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "broken.json"), "{not valid json", "utf8");
    expect(readOperatorRouterModelMap("broken", stateDir)).toBeUndefined();
  });

  it("exports CLIProxyAPI oauth-model-alias YAML deterministically", () => {
    const yaml = exportCliProxyModelAliases([
      { routerId: "arc-sonnet", canonical: "anthropic/claude-sonnet-5-5" },
      { routerId: "arc:codex", canonical: "openai/gpt-5.4" },
    ]);
    expect(yaml).toContain("oauth-model-alias:");
    expect(yaml).toContain("  anthropic:");
    expect(yaml).toContain('    - name: "arc-sonnet"');
    expect(yaml).toContain('      alias: "claude-sonnet-5-5"');
    expect(yaml).toContain("  openai:");
    expect(yaml).toContain('    - name: "arc:codex"');
    expect(yaml).toContain('      alias: "gpt-5.4"');
  });

  it("drops unsupported wire values in parseRouterModelMapConfig and ignores prototype ownedBy", () => {
    const parsedMap = parseRouterModelMapConfig({
      version: 1,
      entries: [
        { routerId: "m-bad", canonical: "openai/gpt-6.2-astra", wire: "unsupported-wire" },
        { routerId: "m-proto", canonical: "openai/gpt-6.2-astra", wire: "constructor" },
        { routerId: "m-good", canonical: "openai/gpt-6.2-astra", wire: "openai-responses" },
      ],
    });
    expect(parsedMap?.entries.find((e) => e.routerId === "m-bad")?.wire).toBeUndefined();
    expect(parsedMap?.entries.find((e) => e.routerId === "m-proto")?.wire).toBeUndefined();
    expect(parsedMap?.entries.find((e) => e.routerId === "m-good")?.wire).toBe("openai-responses");

    const mapped = resolveRouterModelMapping({
      rawModel: { id: "mystery", ownedBy: "toString", api: "unsupported-wire" as never },
      defaultApi: "openai-completions",
      wireBaseUrls: { "openai-completions": "http://127.0.0.1:8317/v1" },
      catalogLookup: {
        findRow: () => undefined,
        findByBareId: () => [],
      },
    });
    expect(mapped.api).toBe("openai-completions");
    expect(mapped.baseUrl).toBe("http://127.0.0.1:8317/v1");
    expect(mapped.maker).toBeUndefined();
  });

  it("carries display-only maker from ownedBy on unmapped rows while keeping canonicalRef strict", () => {
    const emptyLookup = { findRow: () => undefined, findByBareId: () => [] };
    const unmappedAnthropic = resolveRouterModelMapping({
      rawModel: { id: "claude-opus-4-8", ownedBy: "anthropic" },
      defaultApi: "openai-completions",
      catalogLookup: emptyLookup,
    });
    expect(unmappedAnthropic.canonicalRef).toBeUndefined();
    expect(unmappedAnthropic.mappingStatus).toBe("unmapped");
    expect(unmappedAnthropic.capabilities).toBeUndefined();
    expect(unmappedAnthropic.costUnknown).toBe(true);
    expect(unmappedAnthropic.contextWindowKnown).toBe(false);
    expect(unmappedAnthropic.maker).toBe("anthropic");

    const unmappedAlias = resolveRouterModelMapping({
      rawModel: { id: "grok-4.6", ownedBy: "x-ai" },
      defaultApi: "openai-completions",
      catalogLookup: emptyLookup,
    });
    expect(unmappedAlias.canonicalRef).toBeUndefined();
    expect(unmappedAlias.maker).toBe("xai");

    const unmappedUnknown = resolveRouterModelMapping({
      rawModel: { id: "local-qwen-32b", ownedBy: "local" },
      defaultApi: "openai-completions",
      catalogLookup: emptyLookup,
    });
    expect(unmappedUnknown.maker).toBeUndefined();

    // Unmapped Antigravity channel rows stay ungrouped (no identityHint fallback).
    const unmappedAntigravity = resolveRouterModelMapping({
      rawModel: { id: "claude-opus-9-high", ownedBy: "antigravity" },
      defaultApi: "openai-completions",
      catalogLookup: emptyLookup,
      identityHint: { baseId: "claude-opus-9", makerProvider: "anthropic" },
    });
    expect(unmappedAntigravity.canonicalRef).toBeUndefined();
    expect(unmappedAntigravity.maker).toBeUndefined();

    // Mapped rows use canonicalRef and do not emit a redundant display-only maker.
    const mapped = resolveRouterModelMapping({
      rawModel: { id: "claude-opus-4-6", ownedBy: "anthropic" },
      defaultApi: "openai-completions",
      catalogLookup,
    });
    expect(mapped.canonicalRef).toBe("anthropic/claude-opus-4-6");
    expect(mapped.maker).toBeUndefined();
  });
});
