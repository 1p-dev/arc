import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyRouterModelMap,
  exportCliProxyModelAliasesYaml,
  loadOperatorRouterModelMap,
  resolveOperatorRouterModelMapPath,
} from "./router-model-map.js";
import type { DiscoveredRouterModelRaw, RouterModelMapConfig } from "./router-provider.types.js";

const tempDirs: string[] = [];

function makeTempStateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "arc-router-map-"));
  tempDirs.push(dir);
  return dir;
}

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
    const operatorOverride: RouterModelMapConfig = {
      version: 1,
      entries: [
        {
          routerId: "my-claude-alias",
          canonical: "anthropic/claude-opus-4-6",
          wire: "anthropic-messages",
          costMode: "override",
          costOverride: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 },
          billing: { mode: "per-token", label: "Custom Proxy" },
        },
      ],
    };
    fs.writeFileSync(path.join(overrideDir, "test-router.json"), JSON.stringify(operatorOverride), "utf8");

    const extensionMap: RouterModelMapConfig = {
      version: 1,
      entries: [
        {
          routerId: "my-claude-alias",
          canonical: "anthropic/claude-sonnet-4-6",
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

    const enriched = applyRouterModelMap({
      provider: "test-router",
      baseUrl: "http://127.0.0.1:8317/v1",
      defaultApi: "openai-completions",
      wireBaseUrls: {
        "anthropic-messages": "http://127.0.0.1:8317",
        "openai-responses": "http://127.0.0.1:8317/v1",
        "openai-completions": "http://127.0.0.1:8317/v1",
      },
      models: rawModels,
      extensionMap,
      stateDir,
    });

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
    expect(overrideHit.costUnknown).toBeUndefined();
    expect(overrideHit.cost).toEqual({ input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 });
    expect(overrideHit.billing).toEqual({ mode: "per-token", label: "Custom Proxy" });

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

  it("rejects path traversal in operator override provider ids and fails open on malformed JSON", () => {
    const stateDir = makeTempStateDir();
    expect(resolveOperatorRouterModelMapPath("../escape", stateDir)).toBeUndefined();
    expect(resolveOperatorRouterModelMapPath("a/b", stateDir)).toBeUndefined();
    expect(loadOperatorRouterModelMap("../escape", stateDir)).toBeUndefined();

    const dir = path.join(stateDir, "router-model-maps");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "broken.json"), "{not valid json", "utf8");
    expect(loadOperatorRouterModelMap("broken", stateDir)).toBeUndefined();
  });

  it("exports CLIProxyAPI oauth-model-alias YAML deterministically", () => {
    const yaml = exportCliProxyModelAliasesYaml([
      { channel: "claude", name: "claude-sonnet-5-5", alias: "arc-sonnet", fork: true },
      { channel: "codex", name: "gpt-5.4", alias: "arc:codex" },
    ]);
    expect(yaml).toContain("oauth-model-alias:");
    expect(yaml).toContain("  claude:");
    expect(yaml).toContain("    - name: claude-sonnet-5-5");
    expect(yaml).toContain("      alias: arc-sonnet");
    expect(yaml).toContain("      fork: true");
    expect(yaml).toContain("  codex:");
    expect(yaml).toContain('      alias: "arc:codex"');
  });
});
