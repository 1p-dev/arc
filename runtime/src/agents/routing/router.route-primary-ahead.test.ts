/**
 * A turn whose chosen first model (a chat's pin, a model named by the caller) runs as a program here and is refused
 * for that turn walks the owner's list from its start (`withRoutePrimaryAhead`); the walk of every other turn is
 * unchanged (`resolveRunModelFallbacksOverride` without the flag).
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  makeConnectedModelFallbackCfg,
  resetModelFallbackFixture,
} from "../test-helpers/model-fallback-config-fixture.js";
import type { ResolvedRoute } from "./router.js";
import { withRoutePrimaryAhead } from "./router.js";

const route = (primary: string, fallbacks: string[], primaryProfileId?: string) => {
  const [provider, model] = primary.split("/");
  return {
    source: "default",
    primary: { provider, model },
    fallbacks,
    ...(primaryProfileId ? { primaryProfileId } : {}),
  } as unknown as ResolvedRoute;
};

describe("withRoutePrimaryAhead", () => {
  it("puts the route's own first model ahead when a pinned command-line model was chosen instead", () => {
    expect(withRoutePrimaryAhead([], route("anthropic/claude-opus", []), "claude-cli", "opus")).toEqual([
      "anthropic/claude-opus",
    ]);
    expect(
      withRoutePrimaryAhead(["openai/gpt"], route("anthropic/claude-opus", ["openai/gpt"]), "claude-cli", "opus"),
    ).toEqual(["anthropic/claude-opus", "openai/gpt"]);
  });

  it("keeps the first model's account", () => {
    expect(withRoutePrimaryAhead([], route("anthropic/claude-opus", [], "a8"), "claude-cli", "opus")).toEqual([
      "anthropic/claude-opus@a8",
    ]);
  });

  it("leaves the fallbacks as they are when the route's first model is the chosen one, or already listed", () => {
    expect(withRoutePrimaryAhead(["p2/m2"], route("claude-cli/opus", ["p2/m2"]), "claude-cli", "opus")).toEqual([
      "p2/m2",
    ]);
    expect(
      withRoutePrimaryAhead(["anthropic/claude-opus"], route("anthropic/claude-opus", []), "claude-cli", "opus"),
    ).toEqual(["anthropic/claude-opus"]);
  });

  it("leaves them when the route has no first model of its own", () => {
    expect(
      withRoutePrimaryAhead(["p2/m2"], { source: "none" } as unknown as ResolvedRoute, "claude-cli", "opus"),
    ).toEqual(["p2/m2"]);
  });
});

describe("resolveRunModelFallbacksOverride", () => {
  afterEach(() => {
    resetModelFallbackFixture();
  });

  it("walks exactly as before unless the chosen first model was refused for the turn", async () => {
    const { resolveRunModelFallbacksOverride } = await import("../agent-scope.js");
    const cfg = makeConnectedModelFallbackCfg({
      agents: { defaults: { model: { primary: "anthropic/claude-haiku-3-5", fallbacks: ["openai/gpt-4.1-mini"] } } },
    } as never);
    const base = { cfg, agentId: "main", sessionKey: "agent:main:main", provider: "claude-cli", model: "opus" };
    const unchanged = resolveRunModelFallbacksOverride(base);
    expect(resolveRunModelFallbacksOverride({ ...base, primaryRefusedForTurn: false })).toEqual(unchanged);
    const refused = resolveRunModelFallbacksOverride({ ...base, primaryRefusedForTurn: true });
    expect(refused?.slice(1)).toEqual(unchanged);
    expect(refused?.[0]).toMatch(/^anthropic\/claude-haiku-3-5/);
  });
});
