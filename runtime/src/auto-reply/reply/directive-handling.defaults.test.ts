/**
 * The messaging path's default model comes from the same route context every
 * other reader builds: the session key's own scope (and task, job, flow, voice)
 * plus the caller's explicit fields. Before this pin a `scope=` rule matched
 * the fallback list, the simulator and the composer chip, but never the
 * primary of a webchat turn, which then ran the default chain's primary and
 * fell over to the rule's second entry (mai, 2026-09-04). Fake-provider ids
 * (router-testing: never a curated id).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { flushRouterCaches } from "../../agents/routing/router.js";
import { setModelSwitch, setRoutingDbPathForTests, writeRoutingTable } from "../../agents/routing/store.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveDefaultModel } from "./directive-handling.defaults.js";

const A = "player-one-dev-fake/echo-32k";
const B = "player-one-dev-fake/echo-64k";
const C = "player-one-dev-fake/echo-128k";

function freshStore(): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reply-default-model-"));
  setRoutingDbPathForTests(path.join(dir, "routing.db"));
  setProvidersDbPathForTests(path.join(dir, "providers.db"));
  // Connect the provider every route here names: the router keeps only connected providers' rows.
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

describe("resolveDefaultModel on the messaging path", () => {
  it("matches a scope rule from the session key's own scope segment", () => {
    freshStore();
    writeRoutingTable({
      rules: [
        {
          id: "probe",
          when: [{ provider: "scope", value: "tl-probe" }],
          use: { models: [`${A}[low]`, `${B}[medium]`] },
        },
      ],
      default: { models: [C] },
    });
    const resolved = resolveDefaultModel({
      cfg: {} as PlayerOneConfig,
      agentId: "main",
      sessionKey: "agent:main:tl-probe:1",
      messageChannel: "webchat",
      surface: "messaging",
    });
    expect(`${resolved.defaultProvider}/${resolved.defaultModel}`).toBe(A);
    expect(resolved.route.source).toBe("rule");
    expect(resolved.route.matchedRuleId).toBe("probe");
    expect(resolved.route.thinking).toEqual({ [A]: "low", [B]: "medium" });
  });

  it("keeps the caller's explicit surface over the key's segments and falls to the default without a scope", () => {
    freshStore();
    writeRoutingTable({
      rules: [
        { id: "probe", when: [{ provider: "scope", value: "tl-probe" }], use: { models: [A] } },
        { id: "fold", when: [{ provider: "surface", value: "fold" }], use: { models: [B] } },
      ],
      default: { models: [C] },
    });
    // A three-segment key carries no scope; the default answers.
    const plain = resolveDefaultModel({
      cfg: {} as PlayerOneConfig,
      agentId: "main",
      sessionKey: "agent:main:main",
      surface: "messaging",
    });
    expect(`${plain.defaultProvider}/${plain.defaultModel}`).toBe(C);
    expect(plain.route.source).toBe("default");
    // The explicit surface is the caller's fact and wins over anything derived.
    const fold = resolveDefaultModel({
      cfg: {} as PlayerOneConfig,
      agentId: "main",
      sessionKey: "agent:main:main",
      surface: "fold",
    });
    expect(`${fold.defaultProvider}/${fold.defaultModel}`).toBe(B);
  });
});
