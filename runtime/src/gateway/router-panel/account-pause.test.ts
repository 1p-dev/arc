import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// "Pause in the router too" (Use in Arc 03 row 15): offered only while the account is off in Arc, on a person's action,
// through the router's management API with the management key behind the guard, and logged with who asked, never the
// key. A fixture router and Claude router copies stand in; nothing is sent anywhere.

const logged = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../../logging/subsystem.js", () => {
  const record = (...args: unknown[]) => {
    logged.lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
  };
  const logger = { info: record, warn: record, error: record, debug: record, trace: record, child: () => logger };
  return { createSubsystemLogger: () => logger };
});

import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  registerVirtualAccountAdapter,
  unregisterVirtualAccountAdapter,
  type AdapterConnectionContext,
  type VirtualAccountAdapter,
  type VirtualAccountVia,
} from "../../agents/providers/virtual-account-adapter.js";
import type { ProviderAuth } from "../../infra/provider-usage.auth.js";
import { ROUTER_ACCOUNT_PAUSED_EVENT, setRouterAccountPaused, type RouterPauseDeps } from "./account-pause.js";

const MANAGEMENT_KEY = "fixture-router-management-key"; // secret-scan-ok: inert fixture
const A1 = "anthropic:via:fixture-router:a1";
const AT = "2026-12-06T16:00:00.000Z";

const via: VirtualAccountVia = {
  adapter: "fixture-router",
  connectionProfileId: "fixture-router:default",
  prefix: "a1",
  ref: "ref-a1",
  label: "Fixture router",
};

function store(extra: Record<string, unknown> = {}): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      [A1]: {
        type: "api_key",
        provider: "anthropic",
        keyRef: { source: "vault", provider: "player-one", id: "k" },
        accountKind: "subscription",
        servedModels: ["claude-opus-5-5"],
        servedKinds: ["chat"],
        via,
      },
      "anthropic:work": { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: 1 },
    },
    ...extra,
  } as unknown as AuthProfileStore;
}

const offInArc = () => store({ arcUse: { [A1]: { allowed: false, by: "operator", at: AT } } });

const auth: ProviderAuth = {
  provider: "anthropic",
  profileId: A1,
  token: MANAGEMENT_KEY,
  virtualAccount: {
    via,
    connectionProviderId: "fixture-router",
    baseUrl: "http://127.0.0.1:8317",
    routerRoot: "http://127.0.0.1:8317",
    upstreamProvider: "anthropic",
    accountKind: "subscription",
  },
};

const calls: Array<{ conn: AdapterConnectionContext; account: VirtualAccountVia; paused: boolean }> = [];
let answer: { ok: boolean; pausedInRouter?: boolean; note?: string } = { ok: true };

const adapter = {
  id: "fixture-router",
  async setPausedInRouter(conn: AdapterConnectionContext, account: VirtualAccountVia, paused: boolean) {
    calls.push({ conn, account, paused });
    return { ...answer, ...(answer.ok ? { pausedInRouter: paused } : {}) };
  },
} as unknown as VirtualAccountAdapter;

function deps(s: AuthProfileStore): RouterPauseDeps & { recorded: Array<[string, boolean]> } {
  const recorded: Array<[string, boolean]> = [];
  return {
    recorded,
    readStore: () => s,
    resolveAuth: async () => auth,
    recordRouterState: async (profileId, paused) => {
      recorded.push([profileId, paused]);
    },
    fetchFn: (async () => new Response("{}")) as typeof fetch,
  };
}

describe("pausing a router account in the router itself", () => {
  beforeEach(() => {
    calls.length = 0;
    logged.lines.length = 0;
    answer = { ok: true };
    registerVirtualAccountAdapter(adapter);
  });
  afterEach(() => {
    unregisterVirtualAccountAdapter("fixture-router");
  });

  it("is refused while Arc uses the account, and asks the router nothing", async () => {
    const d = deps(store());
    const outcome = await setRouterAccountPaused({ profileId: A1, paused: true, by: "operator" }, d);
    expect(outcome).toMatchObject({ ok: false, error: "used_in_arc" });
    expect(calls).toEqual([]);
    expect(d.recorded).toEqual([]);
  });

  it("pauses an account off in Arc through the adapter, with the guarded management key, and records it", async () => {
    const d = deps(offInArc());
    const outcome = await setRouterAccountPaused({ profileId: A1, paused: true, by: "operator" }, d);
    expect(outcome).toEqual({ ok: true, profileId: A1, routerPaused: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.paused).toBe(true);
    expect(calls[0]?.account).toEqual(via);
    expect(calls[0]?.conn).toMatchObject({
      managementToken: MANAGEMENT_KEY,
      connectionProfileId: via.connectionProfileId,
    });
    // The management fetch is the guard's, not the raw fetch, so a refused key is never retried.
    expect(typeof calls[0]?.conn.managementFetch).toBe("function");
    expect(calls[0]?.conn.managementHeldUntil).toBeTypeOf("function");
    expect(d.recorded).toEqual([[A1, true]]);
    expect(logged.lines).toEqual([`evt=${ROUTER_ACCOUNT_PAUSED_EVENT} profile=${A1} paused=true by=operator`]);
    expect(logged.lines.join("\n")).not.toContain(MANAGEMENT_KEY);
  });

  it("resumes whether or not Arc uses the account, and names an agent's session as who asked", async () => {
    const d = deps(store());
    const outcome = await setRouterAccountPaused(
      { profileId: A1, paused: false, by: { agent: "main", session: "agent:main:main" } },
      d,
    );
    expect(outcome).toEqual({ ok: true, profileId: A1, routerPaused: false });
    expect(logged.lines).toEqual([
      `evt=${ROUTER_ACCOUNT_PAUSED_EVENT} profile=${A1} paused=false by=agent agent=main session=agent:main:main`,
    ]);
  });

  it("refuses an account that is not behind a router, and one that is not there", async () => {
    const d = deps(store({ arcUse: { "anthropic:work": { allowed: false, by: "operator", at: AT } } }));
    expect(
      await setRouterAccountPaused({ profileId: "anthropic:work", paused: true, by: "operator" }, d),
    ).toMatchObject({ ok: false, error: "not_router_account" });
    expect(
      await setRouterAccountPaused({ profileId: "anthropic:gone", paused: true, by: "operator" }, d),
    ).toMatchObject({
      ok: false,
      error: "unknown_account",
    });
    expect(calls).toEqual([]);
  });

  it("records nothing when the router refuses, and says why", async () => {
    answer = { ok: false, note: "CLIProxyAPI refused the change (HTTP 500)." };
    const d = deps(offInArc());
    const outcome = await setRouterAccountPaused({ profileId: A1, paused: true, by: "operator" }, d);
    expect(outcome).toEqual({
      ok: false,
      error: "router_refused",
      message: "CLIProxyAPI refused the change (HTTP 500).",
    });
    expect(d.recorded).toEqual([]);
  });

  it("changes nothing without a readable management key", async () => {
    const d = { ...deps(offInArc()), resolveAuth: async () => ({ ...auth, token: "" }) };
    expect(await setRouterAccountPaused({ profileId: A1, paused: true, by: "operator" }, d)).toMatchObject({
      ok: false,
      error: "management_key",
    });
    expect(calls).toEqual([]);
  });
});
