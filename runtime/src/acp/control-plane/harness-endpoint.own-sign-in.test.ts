import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import {
  type HarnessEndpointModels,
  harnessSessionGoesThroughEndpoint,
  heldHarnessSessionKey,
  holdHarnessSessionKey,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntime } from "../runtime/types.js";
import { type HarnessEndpointDeps, routeHarnessSession } from "./harness-endpoint.js";

/**
 * The one waiver of "every harness talks only to Arc's endpoint" (Frank, 26 Nov 2026): Antigravity CLI runs on the
 * person's own Google sign-in, only on the paired computer its agent's row names, never routed and never given an
 * endpoint key. Without a computer it is refused; every other harness keeps the endpoint rule, a computer or not.
 */

const cfg = {} as PlayerOneConfig;
const SESSION = "agent:agy-code:acp:33333333-3333-4333-8333-333333333333";
const MACHINE = "studio-mac";

const SERVED: HarnessEndpointModels = {
  main: "gemini-3-pro",
  provider: "google",
  served: [{ id: "gemini-3-pro", names: {} }],
};

function deps() {
  return {
    routingAccount: vi.fn(async (): Promise<"routes" | "no-model" | "no-account"> => "routes"),
    wasRouted: vi.fn(async () => true),
    servedModels: vi.fn(async (): Promise<HarnessEndpointModels> => SERVED),
    ensureKey: vi.fn(async () => true),
    endKey: vi.fn(async () => {}),
  } satisfies HarnessEndpointDeps;
}

/** A backend that routes nothing (Arc's client routes no harness without an endpoint), or every harness. */
const noRoute = { routesThroughEndpoint: () => false } as unknown as AcpRuntime;
const routesAll = { routesThroughEndpoint: () => true } as unknown as AcpRuntime;

const route = (
  d: HarnessEndpointDeps,
  over: { agent: string; machine?: string; starting?: boolean; runtime?: AcpRuntime },
) =>
  routeHarnessSession({
    cfg,
    sessionKey: SESSION,
    agent: over.agent,
    runtime: over.runtime ?? noRoute,
    deps: d,
    starting: over.starting ?? true,
    ...(over.machine !== undefined ? { machine: over.machine } : {}),
  });

afterEach(() => {
  resetHarnessSessionKeysForTests();
});

describe("Antigravity CLI on its own sign-in", () => {
  it.each([true, false])(
    "is refused with no paired computer, at a start and at a turn (starting %s)",
    async (starting) => {
      const d = deps();
      const error: unknown = await route(d, { agent: "antigravity", starting }).catch((thrown: unknown) => thrown);
      const message = error instanceof Error ? error.message : "";
      expect(message).toMatch(/^Antigravity CLI runs only on the paired computer where its own sign-in was made/u);
      expect(message).not.toMatch(/Arc's endpoint/u);
      expect(d.ensureKey).not.toHaveBeenCalled();
      expect(d.routingAccount).not.toHaveBeenCalled();
      expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
    },
  );

  it("is refused for a blank computer name, as for none", async () => {
    await expect(route(deps(), { agent: " Antigravity ", machine: "   " })).rejects.toThrow(/paired computer/u);
  });

  it("starts unrouted on the computer its agent names, even where the backend routes nothing", async () => {
    const d = deps();
    expect(await route(d, { agent: "antigravity", machine: MACHINE })).toBe(false);
    expect(await route(d, { agent: "antigravity", machine: MACHINE, starting: false })).toBe(false);
  });

  it("is never routed, never asks for an account or models, and never makes an endpoint key", async () => {
    const d = deps();
    // A backend that would route it, and a gateway that remembers routing this session: neither routes it.
    expect(await route(d, { agent: "antigravity", machine: MACHINE, runtime: routesAll, starting: false })).toBe(false);
    expect(d.ensureKey).not.toHaveBeenCalled();
    expect(d.routingAccount).not.toHaveBeenCalled();
    expect(d.servedModels).not.toHaveBeenCalled();
    expect(d.wasRouted).not.toHaveBeenCalled();
    expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
    expect(heldHarnessSessionKey(SESSION)).toBeUndefined();
  });

  it("ends any endpoint key left on its session, so none reaches its process", async () => {
    holdHarnessSessionKey({
      keyId: "ak_stray",
      sessionKey: SESSION,
      harness: "antigravity",
      access: { token: "ek_stray", endpoints: { google: "http://127.0.0.1:1/proxy/google" } }, // secret-scan-ok: a test fixture
    });
    const d = deps();
    await route(d, { agent: "antigravity", machine: MACHINE });
    expect(d.endKey).toHaveBeenCalledWith(SESSION, "released");
  });
});

describe("every other harness keeps the endpoint rule", () => {
  it.each(["gemini", "claude", "codex", "kimi", "opencode", "copilot"])(
    "%s with a paired computer set is still refused when it cannot go through Arc's endpoint",
    async (agent) => {
      const d = deps();
      await expect(route(d, { agent, machine: MACHINE })).rejects.toThrow(/runs only through Arc's endpoint/u);
      expect(harnessSessionGoesThroughEndpoint(SESSION)).toBe(false);
    },
  );

  it("gemini with a paired computer set still goes through the endpoint with a key of its own", async () => {
    const d = deps();
    expect(await route(d, { agent: "gemini", machine: MACHINE, runtime: routesAll })).toBe(true);
    expect(d.ensureKey).toHaveBeenCalledWith({ sessionKey: SESSION, harness: "gemini", models: SERVED });
  });
});
