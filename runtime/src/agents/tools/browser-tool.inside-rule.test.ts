/**
 * The operator's own browser on a paired device is PC reach under the inside rule (the trust manager's ruling of
 * 24 Nov 2026, 08:28): a browser call aimed at a paired node asks `insideTurnDrives`, as exec with `host: "node"`
 * does. A webhook, an API client or a scheduled job with no inside maker, arriving directly, gets "Refused:" and
 * nothing reaches the node; the operator's turn reaches it.
 *
 * The node is fake: it speaks `browser.proxy` and records every call, so "nothing reached it" is read off it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnOrigin } from "../../sessions/message-origin.js";

vi.mock("../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../policy/local-resource-principal.js")>()),
  resolveAgentLocalResourcePrincipal: () => "local",
}));
vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));
vi.mock("../../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-origin.js")>()),
  readSessionSharedChat: () => false,
}));

const { __testing: browserToolActionsTesting } = await import("./browser-tool.actions.js");
const { __testing: browserToolTesting, createBrowserTool } = await import("./browser-tool.js");

const SESSION_KEY = "agent:main:main";
const BROWSER = "Brave on Windows";
const EXTENSION_NODE = {
  nodeId: "sidekick-browser-1",
  displayName: BROWSER,
  connected: true,
  caps: ["sidekick.surface:browser", "sidekick.mode:control", "sidekick.tool:page", "sidekick.tool:act"],
  commands: ["browser.proxy", "browser.cdp"],
};

/** A paired browser that answers every route, recording each call that reached it. */
function installFakeNode(): { reached: string[] } {
  const reached: string[] = [];
  const callGatewayTool = vi.fn(async (method: string, _opts: unknown, params?: unknown) => {
    if (method !== "node.invoke") {
      throw new Error(`unexpected gateway method ${method}`);
    }
    const invoke = params as { command: string; params: { method?: string; path?: string } };
    reached.push(`${invoke.command} ${invoke.params.method ?? ""} ${invoke.params.path ?? ""}`.trim());
    if (invoke.params.path === "/tabs") {
      return { payload: { result: { tabs: [{ targetId: "T1", title: "Calendar", url: "https://x.test/" }] } } };
    }
    return { payload: { result: { ok: true } } };
  });
  browserToolTesting.setDepsForTest({
    loadConfig: (() => ({ browser: {} })) as never,
    listNodes: (async () => [EXTENSION_NODE]) as never,
    callGatewayTool: callGatewayTool as never,
    fetchBrowserJson: (async () => ({ ok: true })) as never,
    getSessionProjectId: (() => "project-1") as never,
    getProjectDefaultBrowserProfile: (() => null) as never,
    listProjectBrowserProfiles: (() => []) as never,
    isBrowserLoginActive: (() => false) as never,
    listChromeMcpSessions: (() => []) as never,
    listNativeBrowserRuntimes: (() => []) as never,
    relayPause: async () => {},
  });
  browserToolActionsTesting.setDepsForTest({ loadConfig: (() => ({ browser: {} })) as never });
  return { reached };
}

function toolFor(origin: TurnOrigin) {
  return createBrowserTool({ agentSessionKey: SESSION_KEY, operatorDeviceTurn: { sessionKey: SESSION_KEY, origin } });
}

const CALLS: Array<[string, Record<string, unknown>]> = [
  ["act", { action: "act", node: BROWSER, target: "node", request: { kind: "click", ref: "e1" } }],
  ["tabs", { action: "tabs", node: BROWSER, target: "node" }],
  ["snapshot (a page read)", { action: "snapshot", node: BROWSER, target: "node" }],
];

afterEach(() => {
  browserToolTesting.setDepsForTest(null);
  browserToolActionsTesting.setDepsForTest(null);
});

describe("the operator's own browser on a paired device asks the inside rule", () => {
  for (const origin of ["hook", "api", "cron"] as const) {
    for (const [name, params] of CALLS) {
      it(`refuses ${name} from a ${origin} turn arriving directly, and nothing reaches the node`, async () => {
        const node = installFakeNode();
        await expect(toolFor({ origin, passedOn: false }).execute?.("call-1", params)).rejects.toThrow(/^Refused:/);
        expect(node.reached).toEqual([]);
      });
    }
  }

  for (const [name, params] of CALLS) {
    it(`control: the operator's turn reaches the node for ${name}`, async () => {
      const node = installFakeNode();
      // The fake node answers every route with a bare ok, which a snapshot cannot render; what this pins is that the
      // inside rule let the call through to the node, not the reply's shape.
      const outcome = await toolFor({ origin: "operator", passedOn: false })
        .execute?.("call-1", params)
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(outcome instanceof Error ? outcome.message : "").not.toMatch(/^Refused:/);
      expect(node.reached.length).toBeGreaterThan(0);
    });
  }
});
