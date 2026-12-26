/**
 * The one canonical session-key fold, and the entry points that must agree on it.
 *
 * The 0.3.196 shakedown (finding N7) patched
 * `agent:general:subagent:a2a-SHAKE196-RECEIVER-01` and the runtime stored
 * `...a2a-shake196-receiver-01`. The fold itself is correct and deliberate --
 * the gateway session store writes the lowercase form and migrates legacy
 * mixed-case entries onto it, and the transcript path comes from the session id
 * rather than the key -- but it was reimplemented per module, and the
 * `session_index.*` methods did not fold at all.
 *
 * These cases pin BOTH directions: that a session key IS case-folded (so a
 * mixed-case key is the same session), and that every fold in the runtime
 * produces the identical string, so no entry point can drift from the others.
 */
import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { normalizeStoreSessionKey } from "../config/sessions/store.js";
import { canonicalizeSessionKeyForAgent, resolveSessionStoreKey } from "../gateway/session-utils.lookup.js";
import { isA2aSessionKeyShape, normalizeSessionKey } from "./session-key-utils.js";

const MIXED = "agent:general:subagent:a2a-SHAKE196-RECEIVER-01";
const CANONICAL = "agent:general:subagent:a2a-shake196-receiver-01";

const cfg = { agents: { general: {} } } as unknown as PlayerOneConfig;

describe("normalizeSessionKey", () => {
  it("folds case and trims, so a mixed-case key names one session", () => {
    expect(normalizeSessionKey(MIXED)).toBe(CANONICAL);
    expect(normalizeSessionKey(`  ${MIXED}\t`)).toBe(CANONICAL);
  });

  it("is idempotent and leaves an already-canonical key byte-identical", () => {
    expect(normalizeSessionKey(CANONICAL)).toBe(CANONICAL);
    expect(normalizeSessionKey(normalizeSessionKey(MIXED))).toBe(CANONICAL);
  });

  it("answers an empty string for a missing key rather than throwing", () => {
    expect(normalizeSessionKey(undefined)).toBe("");
    expect(normalizeSessionKey(null)).toBe("");
    expect(normalizeSessionKey("   ")).toBe("");
  });

  it("folds only case: every other character survives", () => {
    // A control that the fold is not a sanitiser. If it ever starts stripping
    // or rewriting characters, a session key stops round-tripping and this
    // fails before anything reaches a store.
    expect(normalizeSessionKey("agent:main:webchat:dm:User_1-2.3+4")).toBe("agent:main:webchat:dm:user_1-2.3+4");
  });
});

describe("every session-key fold in the runtime is the same fold", () => {
  it("the store fold and the shared fold agree", () => {
    expect(normalizeStoreSessionKey(MIXED)).toBe(normalizeSessionKey(MIXED));
    expect(normalizeStoreSessionKey(MIXED)).toBe(CANONICAL);
  });

  it("the gateway store-key resolver folds an agent-scoped key the same way", () => {
    // This is the resolver `sessions.patch`, `sessions.create` and `chat.send`
    // all reach before they touch the session store, so agreement here is what
    // makes a patch and a delivery address one entry.
    expect(resolveSessionStoreKey({ cfg, sessionKey: MIXED })).toBe(CANONICAL);
    expect(resolveSessionStoreKey({ cfg, sessionKey: CANONICAL })).toBe(CANONICAL);
  });

  it("the per-agent canonicaliser folds an unscoped key the same way", () => {
    expect(canonicalizeSessionKeyForAgent("general", "Subagent:A2A-01")).toBe("agent:general:subagent:a2a-01");
    expect(canonicalizeSessionKeyForAgent("general", MIXED)).toBe(CANONICAL);
  });

  it("a patch key and a delivery key converge on one store entry", () => {
    // The shakedown's exact shape: the operator proxy patched the mixed-case
    // key and the driver then delivered to the canonical one. Both must resolve
    // to the same store key, or the delivery makes a second, uncaptured session
    // and the capture reads as lost.
    const patched = resolveSessionStoreKey({ cfg, sessionKey: MIXED });
    const delivered = resolveSessionStoreKey({ cfg, sessionKey: CANONICAL });
    expect(patched).toBe(delivered);
  });
});

describe("isA2aSessionKeyShape", () => {
  it("recognizes hosted chat keys regardless of case or surrounding whitespace", () => {
    expect(isA2aSessionKeyShape("agent:general:a2a:0123456789abcdef")).toBe(true);
    expect(isA2aSessionKeyShape("AGENT:general:a2a:0123456789abcdef")).toBe(true);
    expect(isA2aSessionKeyShape("agent:GENERAL:a2a:0123456789abcdef")).toBe(true);
    expect(isA2aSessionKeyShape("agent:general:A2A:0123456789abcdef")).toBe(true);
    expect(isA2aSessionKeyShape("  Agent:General:A2a:0123456789ABCDEF  ")).toBe(true);
  });

  it("returns false for empty segments and non-hosted keys", () => {
    expect(isA2aSessionKeyShape("agent::a2a:0123456789abcdef")).toBe(false);
    expect(isA2aSessionKeyShape("agent:general:a2a:")).toBe(false);
    expect(isA2aSessionKeyShape("agent:general:main")).toBe(false);
    expect(isA2aSessionKeyShape("agent:general:subagent:a2a-1")).toBe(false);
    expect(isA2aSessionKeyShape("")).toBe(false);
    expect(isA2aSessionKeyShape(undefined)).toBe(false);
  });
});
