import { describe, expect, it } from "vitest";
import { accountUsableInArc, routerPoolReachesAccountOffInArc } from "../auth-profiles/account-use-refusal.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { resolveOutboundTransport } from "./outbound-transport.js";

// The router connection's plain pool (Use in Arc 03 row 7): an unprefixed call to `cliproxy:default` lets the router
// choose among every account it holds. While one of them is off in Arc, the connection is off in Arc too and an
// unprefixed call is refused before it is sent. Claude router copies stand in.

const ROUTER_KEY = "fixture-router-client-key"; // secret-scan-ok: inert fixture
const AT = "2026-12-06T16:00:00.000Z";

const routerCopy = (prefix: string) => ({
  type: "api_key",
  provider: "anthropic",
  keyRef: { source: "vault", provider: "player-one", id: "k" },
  accountKind: "subscription",
  servedModels: ["claude-opus-5-5"],
  servedKinds: ["chat"],
  via: {
    adapter: "cliproxy",
    connectionProfileId: "cliproxy:default",
    prefix,
    ref: `ref-${prefix}`,
    label: "CLIProxyAPI",
  },
});

function store(arcUse?: Record<string, unknown>): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
      "anthropic:via:cliproxy:a1": routerCopy("a1"),
      "anthropic:via:cliproxy:a2": routerCopy("a2"),
      "openai:key": { type: "api_key", provider: "openai", key: "fixture-openai-key" }, // secret-scan-ok: inert fixture
    },
    ...(arcUse ? { arcUse } : {}),
  } as unknown as AuthProfileStore;
}

const a2Off = { "anthropic:via:cliproxy:a2": { allowed: false, by: "operator", at: AT } };

describe("the router's plain pool while an account behind it is off in Arc", () => {
  it("reaches an account off in Arc, while the connection itself keeps its own switch (its key still reads /v1/models)", () => {
    expect(routerPoolReachesAccountOffInArc(store(), "cliproxy:default")).toBe(false);
    const s = store(a2Off);
    expect(routerPoolReachesAccountOffInArc(s, "cliproxy:default")).toBe(true);
    expect(routerPoolReachesAccountOffInArc(s, "openai:key")).toBe(false);
    expect(accountUsableInArc(s, "cliproxy:default")).toBe(true);
    expect(accountUsableInArc(s, "anthropic:via:cliproxy:a1")).toBe(true);
    expect(accountUsableInArc(s, "anthropic:via:cliproxy:a2")).toBe(false);
  });

  it("refuses an unprefixed call to the connection, and sends the prefixed and direct ones as before", () => {
    const s = store(a2Off);
    expect(resolveOutboundTransport(s, "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toMatchObject({
      ok: false,
      reason: "not_used_in_arc",
      profileId: "cliproxy:default",
    });
    expect(resolveOutboundTransport(s, "openai:key", "openai/gpt-test-a", "chat")).toEqual({
      ok: true,
      mode: "direct",
    });
    expect(resolveOutboundTransport(store(), "cliproxy:default", "cliproxy/claude-opus-5-5", "chat")).toEqual({
      ok: true,
      mode: "direct",
    });
  });
});
