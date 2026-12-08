/**
 * A chain entry's thinking level rides through the router: stripped before the
 * ref is parsed (so aliasing, dedupe and the drop reasons see the plain ref),
 * carried on the resolved route keyed by model, and never inside `fallbacks`,
 * which stays the clean list of keys the fallback runner reads.
 *
 * Fake-provider ids throughout (router-testing: never a curated id). The
 * catalogue is not primed here, so membership is not checked and the fake ids
 * compile like any parseable ref.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setProvidersDbPathForTests, upsertProvider } from "../providers/store.js";
import { flushRouterCaches, resolveRoute } from "./router.js";
import {
  activateRoute,
  setModelSwitch,
  setRoutingDbPathForTests,
  setSessionRoute,
  writeRoutingTable,
} from "./store.js";

const A = "player-one-dev-fake/echo-32k";
const B = "player-one-dev-fake/echo-64k";
const C = "player-one-dev-fake/echo-128k";

function freshStore(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-chain-entry-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  // The fake provider every chain here names is connected, as it is on an instance that serves these routes.
  upsertProvider(
    { id: "player-one-dev-fake", type: "player-one-dev-fake", enabled: true, discovery: false },
    "operator",
  );
  // A fixture provider is never used by itself (canon/fixture-providers.ts): the operator allows each fake model.
  for (const id of ["echo-32k", "echo-64k", "echo-128k"]) {
    setModelSwitch("chat", `player-one-dev-fake/${id}`, "always");
  }
  flushRouterCaches();
}

afterEach(() => {
  setRoutingDbPathForTests(null);
  setProvidersDbPathForTests(null);
  flushRouterCaches();
});

describe("thinking level on chain entries", () => {
  it("carries each entry's level keyed by model and keeps fallbacks clean", () => {
    freshStore();
    writeRoutingTable({
      rules: [
        {
          id: "tiers",
          when: [{ provider: "agent", value: "main" }],
          use: { models: [`${A}[high]`, `${B}[medium]`, C] },
        },
      ],
    });
    const route = resolveRoute({ cfg: {}, context: { agentId: "main" } });
    expect(route.source).toBe("rule");
    expect(route.matchedRuleId).toBe("tiers");
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(A);
    expect(route.fallbacks).toEqual([B, C]);
    expect(route.thinking).toEqual({ [A]: "high", [B]: "medium" });
  });

  it("leaves the map off a route whose entries carry no level", () => {
    freshStore();
    writeRoutingTable({ default: { models: [A, B] } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.source).toBe("default");
    expect(route.thinking).toBeUndefined();
  });

  it("drops an entry with a token outside the vocabulary as unparseable", () => {
    freshStore();
    writeRoutingTable({ default: { models: [`${A}[loud]`, `${B}[low]`] } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(`${route.primary?.provider}/${route.primary?.model}`).toBe(B);
    expect(route.dropped).toEqual([{ ref: `${A}[loud]`, reason: "unparseable", wasPrimary: true }]);
    expect(route.thinking).toEqual({ [B]: "low" });
  });

  it("keeps the first entry's level when a chain repeats a model", () => {
    freshStore();
    writeRoutingTable({ default: { models: [`${A}[high]`, `${A}[low]`, B] } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.fallbacks).toEqual([B]);
    expect(route.thinking).toEqual({ [A]: "high" });
  });

  it("treats [default] as no level and preserves an account suffix as part of the ref", () => {
    freshStore();
    writeRoutingTable({ default: { models: [`${A}[default]`, `${B}@work[off]`] } });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.fallbacks).toEqual([`${B}@work`]);
    expect(route.thinking).toEqual({ [B]: "off" });
  });

  it("carries levels on a named list, a per-chat route and an activation alike", async () => {
    freshStore();
    writeRoutingTable({
      lists: { fast: { models: [`${A}[minimal]`] } },
      rules: [{ id: "r", when: [{ provider: "agent", value: "main" }], use: { list: "fast" } }],
    });
    const ctx = { agentId: "main", sessionId: "agent:main:chat-1" };
    expect(resolveRoute({ cfg: {}, context: ctx }).thinking).toEqual({ [A]: "minimal" });

    await setSessionRoute(ctx.sessionId, { models: [`${B}[low]`] });
    const session = resolveRoute({ cfg: {}, context: ctx });
    expect(session.source).toBe("session");
    expect(session.thinking).toEqual({ [B]: "low" });

    activateRoute({ sessionKey: ctx.sessionId, use: { models: [`${C}[max]`] }, owner: "test" });
    const activation = resolveRoute({ cfg: {}, context: ctx });
    expect(activation.source).toBe("activation");
    expect(activation.thinking).toEqual({ [C]: "max" });
  });

  it("strips @profileId + [effort] consistently in resolveAttemptThinking and notRoutableChainDiagnostics", async () => {
    const { resolveAttemptThinking } = await import("../thinking-resolution.js");
    const { notRoutableChainDiagnostics } = await import("./diagnostics-not-routable.js");
    freshStore();
    const profileA8 = "player-one-dev-fake:a8";
    const profileA2 = "player-one-dev-fake:a2";
    writeRoutingTable({
      default: { models: [`${A}@${profileA8}[high]`, `${A}@${profileA2}[high]`, `${B}@${profileA8}[medium]`] },
    });
    const route = resolveRoute({ cfg: {}, context: {} });
    expect(route.primaryProfileId).toBe(profileA8);
    expect(route.fallbacks).toEqual([`${A}@${profileA2}`, `${B}@${profileA8}`]);
    expect(route.thinking).toEqual({ [A]: "high", [B]: "medium" });

    // Even if a caller passes `@profileId` on `model`, resolveAttemptThinking resolves the entry level cleanly.
    const resolved = resolveAttemptThinking({
      cfg: {},
      provider: "player-one-dev-fake",
      model: "echo-32k@player-one-dev-fake:via:cliproxy:a2",
      route,
    });
    expect(resolved.level).toBe("high");
    expect(resolved.source).toBe("entry");

    // Not-routable chain diagnostics must strip both `[effort]` and `@profileId` before matching.
    const diagnostics = notRoutableChainDiagnostics(
      {
        default: {
          models: [
            `${A}@player-one-dev-fake:via:cliproxy:a8[high]`,
            `${B}@player-one-dev-fake:via:cliproxy:a2[medium]`,
          ],
        },
      },
      new Set([B]),
    );
    expect(diagnostics).toEqual([
      expect.objectContaining({
        code: "model_not_routable_in_chain",
        severity: "error",
      }),
    ]);
  });
});
