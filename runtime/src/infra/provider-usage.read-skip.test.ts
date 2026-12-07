import { describe, expect, it } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { usageReadSkipOf } from "./provider-usage.auth.js";

// The one reader every usage path asks before it reads an account's meter (Use in Arc 03 row 5): an account off in
// Arc, turned off, or paused in its router is not read, since a read is a call about it to its vendor. Claude
// accounts stand in; nothing is read.

const NOW = Date.parse("2026-12-06T17:00:00Z");
const AT = "2026-12-06T16:00:00.000Z";

const routerCopy = (prefix: string, extra: Record<string, unknown> = {}) => ({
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
  ...extra,
});

function store(extra: Record<string, unknown> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "anthropic:work": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: NOW + 3_600_000 },
      "anthropic:via:cliproxy:a1": routerCopy("a1"),
      "anthropic:via:cliproxy:a2": routerCopy("a2", { display: { status: "disabled_upstream" } }),
      "google-antigravity:node-pc": {
        type: "machine",
        provider: "google-antigravity",
        nodeId: "node-pc",
        status: "signed-in",
      },
    },
    ...extra,
  } as unknown as AuthProfileStore;
}

describe("usageReadSkipOf", () => {
  it("reads an account Arc may use", () => {
    expect(usageReadSkipOf(store(), "anthropic:work", NOW)).toBeUndefined();
    expect(usageReadSkipOf(store(), "anthropic:via:cliproxy:a1", NOW)).toBeUndefined();
    // A computer's sign-in carries no Use in Arc switch, so it is never skipped for it.
    expect(usageReadSkipOf(store(), "google-antigravity:node-pc", NOW)).toBeUndefined();
  });

  it("skips an account off in Arc, direct or routed", () => {
    const s = store({
      arcUse: {
        "anthropic:work": { allowed: false, by: "operator", at: AT },
        "anthropic:via:cliproxy:a1": { allowed: false, by: "operator", at: AT },
      },
    });
    expect(usageReadSkipOf(s, "anthropic:work", NOW)).toBe("not_used_in_arc");
    expect(usageReadSkipOf(s, "anthropic:via:cliproxy:a1", NOW)).toBe("not_used_in_arc");
  });

  it("skips an account turned off while that holds", () => {
    const s = store({ operatorDisabled: { "anthropic:work": { setAt: NOW - 1, until: NOW + 60_000 } } });
    expect(usageReadSkipOf(s, "anthropic:work", NOW)).toBe("turned_off");
    expect(usageReadSkipOf(s, "anthropic:work", NOW + 120_000)).toBeUndefined();
  });

  it("skips an account paused in its router, and names the most decisive reason first", () => {
    expect(usageReadSkipOf(store(), "anthropic:via:cliproxy:a2", NOW)).toBe("paused_in_router");
    const s = store({
      arcUse: { "anthropic:via:cliproxy:a2": { allowed: false, by: "operator", at: AT } },
      operatorDisabled: { "anthropic:via:cliproxy:a2": { setAt: NOW - 1 } },
    });
    expect(usageReadSkipOf(s, "anthropic:via:cliproxy:a2", NOW)).toBe("not_used_in_arc");
  });
});
