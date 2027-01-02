import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CdpRelayAttachResult, CdpServerFrame } from "../../browser/cdp-relay/contract.js";
import {
  failCdpRelayEndpointForNode,
  getCdpRelayEndpointForNode,
  releaseCdpRelayEndpointsForSessions,
  stopAllCdpRelayEndpoints,
} from "../../browser/cdp-relay/registry.js";
import { cdpRelayProfileName } from "../../browser/relay-profiles.js";
import { __testing as browserToolActionsTesting } from "./browser-tool.actions.js";
import { __testing as browserToolTesting, createBrowserTool as createBrowserToolUnstated } from "./browser-tool.js";
import { resetRememberedTabSnapshotsForTests } from "./browser-tool.ref-memory.js";

/**
 * The tool as the tool set builds it for the operator's own turn: a paired browser asks the inside rule
 * (T-inside-rule), which reads the turn's held origin, so a tool built with no turn would be refused there. A test that
 * states its own turn keeps it.
 */
const createBrowserTool = (opts?: Parameters<typeof createBrowserToolUnstated>[0]) =>
  createBrowserToolUnstated({
    ...opts,
    operatorDeviceTurn: opts?.operatorDeviceTurn ?? {
      sessionKey: opts?.agentSessionKey ?? "agent:main:main",
      origin: { origin: "operator", passedOn: false },
    },
  });

/**
 * A browser tool call aimed at a person's own browser, against a fake node that
 * speaks `browser.cdp`.
 *
 * The relay registry and its endpoint are the real ones here: the node is fake,
 * but the loopback CDP endpoint really starts, really holds the attachment
 * across calls and really ends. What stands in is the far side of the wire
 * (`node.invoke`) and the browser routes themselves, so what this file pins is
 * the ROUTE -- who gets the relay, who gets the proxy, and when the attachment
 * begins and ends. `cdp-relay/route.chromium.test.ts` drives a real page
 * through the same seam.
 */

const NODE_ID = "sidekick-browser-1";
/** What a call names to work in the person's browser: the name on its standing line. */
const BROWSER = "Brave on Windows";
const HOST = "Headless Host";
const SESSION_KEY = "agent:main:relay-test";

const EXTENSION_NODE = {
  nodeId: NODE_ID,
  displayName: "Brave on Windows",
  connected: true,
  caps: ["sidekick.surface:browser", "sidekick.mode:control", "sidekick.tool:page", "sidekick.tool:act"],
  commands: ["browser.proxy", "browser.cdp"],
};

const HEADLESS_NODE = {
  nodeId: "node-host-1",
  displayName: "Headless Host",
  connected: true,
  caps: ["system", "browser"],
  commands: ["system.run", "browser.proxy"],
};

const ATTACH: CdpRelayAttachResult = {
  targetId: "TAB-TARGET-1",
  sessionId: "TAB-SESSION-1",
  url: "https://calendar.example/",
  title: "Calendar",
  browser: {
    product: "Chrome/141.0.0.0",
    protocolVersion: "1.3",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/141.0.0.0 Safari/537.36",
  },
};

/**
 * What a browser route answers, in the shape its own caller unpacks.
 *
 * The routes are the runtime's and are exercised for real against a page in
 * `route.chromium.test.ts`; here they only have to be well formed, and to say
 * which of the two paths produced them.
 */
function routeBody(path: string, via: "proxy" | "relay"): Record<string, unknown> {
  if (path === "/snapshot") {
    return {
      ok: true,
      format: "ai",
      targetId: ATTACH.targetId,
      url: ATTACH.url,
      snapshot: `- heading "Calendar" [ref=e1]`,
      refs: {},
      via,
    };
  }
  if (path === "/screenshot") {
    return { ok: true, path: "/tmp/fake-screenshot.png", targetId: ATTACH.targetId, url: ATTACH.url, via };
  }
  if (path === "/tabs") {
    return { tabs: [{ targetId: ATTACH.targetId, title: ATTACH.title, url: ATTACH.url, type: "page" }], via };
  }
  return { ok: true, via };
}

/** A refusal exactly as the gateway renders a node's own error to a caller. */
function nodeRefusal(code: string, message: string): Error {
  const err = new Error(`${code}: ${message}`);
  Object.assign(err, { details: { nodeError: { code, message } } });
  return err;
}

type FakeNode = {
  /** Every `browser.cdp` action the relay asked for, in order. */
  readonly cdpActions: string[];
  /** Every `browser.proxy` route the tool asked for, in order. */
  readonly proxyRoutes: string[];
  /** The `profile` sent with each of them, which for a person's browser must
   *  be nothing at all. */
  readonly proxyProfiles: Array<string | undefined>;
  /** The query sent with each `browser.proxy` call, in order. */
  readonly proxyQueries: Array<Record<string, unknown> | undefined>;
  /** The body sent with each `browser.proxy` call, in order. */
  readonly proxyBodies: unknown[];
  /** Every route dispatched against the relay's profile, in order. */
  readonly relayRoutes: Array<{ method: string; path: string; profile: string | null; body: unknown }>;
  /** The `tabId` each attach asked for, undefined where the node was left to pick. */
  readonly attachTabIds: Array<number | undefined>;
  /** The most `browser.proxy` calls that were in flight at once. */
  mostProxyCallsAtOnce(): number;
  /** The wait before each re-attach of a relay that was taken back, in order. */
  readonly relayPauses: number[];
  /** The `targetId` each relay route named, from its query or its body. */
  readonly relayTargets: Array<string | null>;
  /** Refuse the next attach with a code of the extension's own. */
  refuseAttach(code: string, message: string): void;
  /** Refuse every `browser.proxy` call with a code of the extension's own. */
  refuseProxy(code: string, message: string): void;
  /** Stop refusing `browser.proxy` calls. */
  clearProxyRefusal(): void;
  /** Run this before the next relay dispatch answers. */
  beforeRelayDispatch(hook: () => void | Promise<void>): void;
  /** The next attach answers with this tab's protocol id instead of the usual one. */
  attachNextAt(targetId: string): void;
};

function installFakeNode(
  nodes: Array<Record<string, unknown>> = [EXTENSION_NODE],
  /** A project's default browser profile, which most cases leave unset and
   *  which is the whole subject of one of them. */
  projectDefaultProfile: string | null = null,
): FakeNode {
  const cdpActions: string[] = [];
  const proxyRoutes: string[] = [];
  const proxyProfiles: Array<string | undefined> = [];
  const proxyQueries: Array<Record<string, unknown> | undefined> = [];
  const proxyBodies: unknown[] = [];
  const relayRoutes: Array<{ method: string; path: string; profile: string | null; body: unknown }> = [];
  const attachTabIds: Array<number | undefined> = [];
  const relayPauses: number[] = [];
  let proxyInFlight = 0;
  let proxyMostInFlight = 0;
  const relayTargets: Array<string | null> = [];
  let attachRefusal: { code: string; message: string } | null = null;
  let proxyRefusal: { code: string; message: string } | null = null;
  const relayHooks: Array<() => void | Promise<void>> = [];
  /** The protocol id the next attaches answer with, while any are queued: a re-attach that lands elsewhere. */
  const attachTargets: string[] = [];

  const callGatewayTool = vi.fn(async (method: string, _opts: unknown, params?: unknown) => {
    if (method !== "node.invoke") {
      throw new Error(`unexpected gateway method ${method}`);
    }
    const invoke = params as { command: string; params: Record<string, unknown> };
    if (invoke.command === "browser.cdp") {
      const action = String(invoke.params.action);
      cdpActions.push(action);
      if (action === "attach") {
        attachTabIds.push(invoke.params.tabId as number | undefined);
        if (attachRefusal) {
          throw nodeRefusal(attachRefusal.code, attachRefusal.message);
        }
        const elsewhere = attachTargets.shift();
        return { payload: elsewhere ? { ...ATTACH, targetId: elsewhere } : ATTACH };
      }
      if (action === "send") {
        const frame = invoke.params.message as { id: number };
        return { payload: { message: { id: frame.id, result: {} } satisfies CdpServerFrame } };
      }
      return { payload: { ok: true } };
    }
    if (invoke.command === "browser.proxy") {
      proxyInFlight += 1;
      proxyMostInFlight = Math.max(proxyMostInFlight, proxyInFlight);
      // The extension takes a moment, so calls that were let overlap would show it.
      await new Promise((done) => setTimeout(done, 5));
      proxyInFlight -= 1;
      const route = `${String(invoke.params.method)} ${String(invoke.params.path)}`;
      proxyRoutes.push(route);
      proxyProfiles.push(invoke.params.profile as string | undefined);
      proxyQueries.push(invoke.params.query as Record<string, unknown> | undefined);
      proxyBodies.push(invoke.params.body);
      if (proxyRefusal) {
        throw nodeRefusal(proxyRefusal.code, proxyRefusal.message);
      }
      return { payload: { result: routeBody(String(invoke.params.path), "proxy") } };
    }
    throw new Error(`unexpected node command ${invoke.command}`);
  });

  const fetchBrowserJson = vi.fn(async (url: string, init?: { method?: string; body?: unknown }) => {
    const parsed = new URL(url, "http://localhost");
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? null);
    relayRoutes.push({
      method: init?.method ?? "GET",
      path: parsed.pathname,
      profile: parsed.searchParams.get("profile"),
      body,
    });
    const named =
      parsed.searchParams.get("targetId") ?? (typeof body?.targetId === "string" ? (body.targetId as string) : null);
    relayTargets.push(named);
    await relayHooks.shift()?.();
    // The relay's profile holds the one tab it attached, by its protocol id,
    // and a route asked for any other id answers as the real one does.
    if (named && named !== ATTACH.targetId) {
      throw new Error(
        `tab not found: "${named}" is not an open tab in this profile. Open tabs: ${ATTACH.targetId} ${ATTACH.url}.`,
      );
    }
    return routeBody(parsed.pathname, "relay");
  });

  browserToolTesting.setDepsForTest({
    loadConfig: (() => ({ browser: {} })) as never,
    listNodes: (async () => nodes) as never,
    callGatewayTool: callGatewayTool as never,
    fetchBrowserJson: fetchBrowserJson as never,
    getSessionProjectId: (() => "project-1") as never,
    getProjectDefaultBrowserProfile: (() => projectDefaultProfile) as never,
    listProjectBrowserProfiles: (() => []) as never,
    isBrowserLoginActive: (() => false) as never,
    listChromeMcpSessions: (() => []) as never,
    listNativeBrowserRuntimes: (() => []) as never,
    imageResultFromFile: (async (params: { details?: unknown; extraText?: string }) => ({
      content: params.extraText ? [{ type: "text" as const, text: params.extraText }] : [],
      details: params.details ?? {},
    })) as never,
    // Nobody waits out the pause before a relay is attached again; the test reads it.
    relayPause: async (ms: number) => {
      relayPauses.push(ms);
    },
  });
  browserToolActionsTesting.setDepsForTest({
    loadConfig: (() => ({ browser: {} })) as never,
  });

  return {
    cdpActions,
    proxyRoutes,
    proxyProfiles,
    proxyQueries,
    proxyBodies,
    relayRoutes,
    attachTabIds,
    relayPauses,
    mostProxyCallsAtOnce: () => proxyMostInFlight,
    relayTargets,
    refuseAttach: (code, message) => {
      attachRefusal = { code, message };
    },
    refuseProxy: (code, message) => {
      proxyRefusal = { code, message };
    },
    clearProxyRefusal: () => {
      proxyRefusal = null;
    },
    beforeRelayDispatch: (hook) => {
      relayHooks.push(hook);
    },
    attachNextAt: (targetId) => {
      attachTargets.push(targetId);
    },
  };
}

function relayTool() {
  return createBrowserTool({ agentSessionKey: SESSION_KEY });
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  await stopAllCdpRelayEndpoints("test finished");
  resetRememberedTabSnapshotsForTests();
  browserToolTesting.setDepsForTest(null);
  browserToolActionsTesting.setDepsForTest(null);
});

describe("a call that names the person's own browser", () => {
  it("lands there in one round trip through their extension, with nothing to type", async () => {
    const node = installFakeNode();

    await relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER });

    expect(node.proxyRoutes, "one round trip through their extension, which is what Observe only serves").toEqual([
      "GET /snapshot",
    ]);
    expect(node.cdpActions, "and no attachment, so no banner they did not ask for").toEqual([]);
    expect(node.relayRoutes).toEqual([]);
  });

  it("is escalated to the whole protocol without anyone asking for a relay", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "this browser does not serve /pdf");

    const result = await relayTool().execute?.("call-1", { action: "navigate", node: BROWSER, url: "https://x.test/" });

    expect(node.proxyRoutes, "the cheap path first, every time").toEqual(["POST /navigate"]);
    expect(node.cdpActions[0], "and the relay only where the extension said it could not").toBe("attach");
    expect(result?.details).toMatchObject({ via: "relay" });
  });

  // 2026-09-20, live on mai: an agent in the operator's own browser met a date
  // picker the accessibility outline had nothing clickable for, and went round
  // it by guessing at the site's own URLs rather than by selector. The routes
  // were never the limit; the skill's word "never by selector" was. A selector
  // is what the extension cannot serve itself, which is exactly the refusal
  // that reaches for the whole protocol, where Playwright finds the cell.
  it("reaches a page element the outline does not name, by selector, over the protocol", async () => {
    const node = installFakeNode();
    node.refuseProxy(
      "SIDEKICK_UNKNOWN_COMMAND",
      "What the extension serves itself acts by ref: take a snapshot and use the refs it gives. " +
        "A CSS selector is served over the whole DevTools protocol instead, which needs Change things with Act on the page.",
    );

    const result = await relayTool().execute?.("call-1", {
      action: "act",
      node: BROWSER,
      kind: "click",
      selector: '[data-date="2026-10-16"]',
    });

    expect(node.proxyRoutes, "the extension is still asked first").toEqual(["POST /act"]);
    expect(node.cdpActions[0], "and its refusal is what attaches").toBe("attach");
    expect(result?.details).toMatchObject({ via: "relay" });
    expect(
      node.relayRoutes.at(-1)?.body,
      "the selector travels whole: the agent wrote it once and nothing on this side rewrote it",
    ).toMatchObject({ kind: "click", selector: '[data-date="2026-10-16"]' });
  });

  // 2026-09-20: a transcript could not be read afterwards, because the only
  // thing separating a run in the operator's own browser from one in this
  // instance's managed browser was the shape of the targetId.
  it("says which browser it worked in, on both paths", async () => {
    const node = installFakeNode();

    // The name is a line of ours, added outside anything the page wrote, and
    // it is on the details as well for whoever reads those instead.
    const proxied = await relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER });
    const text = proxied?.content?.map((part) => ("text" in part ? part.text : "")).join("") ?? "";
    expect(text).toContain("This ran in Brave on Windows, the person's own browser.");
    expect(proxied?.details).toMatchObject({ browser: "Brave on Windows" });

    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "this browser does not serve /pdf");
    const relayed = await relayTool().execute?.("call-2", {
      action: "navigate",
      node: BROWSER,
      url: "https://x.test/",
    });
    expect(relayed?.details).toMatchObject({ browser: "Brave on Windows", via: "relay" });
  });

  // A project's default browser profile is a managed browser's idea, and the
  // extension refuses it by name -- which once sent an agent chasing a second,
  // more confusing error about profiles that were not the person's at all.
  it("does not carry the project's default browser profile to their browser", async () => {
    const node = installFakeNode([EXTENSION_NODE], "the-project-browser");

    await relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER });

    expect(node.proxyProfiles, "no managed profile sent to a person's browser").toEqual([undefined]);
  });

  // 2026-11-16: a chat whose standing line named the person's browser sent an
  // unnamed snapshot, and it answered from a managed browser's unrelated page.
  it("is never reached by a call that names no browser, whatever is paired", async () => {
    const node = installFakeNode();

    await expect(relayTool().execute?.("call-1", { action: "snapshot" })).rejects.toThrow(
      /names none\. Name one of these:\n- node: "Brave on Windows"/,
    );

    expect(node.proxyRoutes).toEqual([]);
    expect(node.cdpActions).toEqual([]);
    expect(node.relayRoutes).toEqual([]);
  });
});

describe("the explicit override, for somebody debugging a browser", () => {
  it("holds to the extension's own routes on relay=false, and lets its refusal through", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "this browser does not serve /pdf");

    await expect(
      relayTool().execute?.("call-1", { action: "navigate", node: BROWSER, relay: false, url: "https://x.test/" }),
    ).rejects.toThrow(/SIDEKICK_UNKNOWN_COMMAND/);
    expect(node.cdpActions, "held to the proxy means held to it, refusal and all").toEqual([]);
    expect(node.relayRoutes).toEqual([]);
  });

  it("attaches from the first call on relay=true", async () => {
    const node = installFakeNode();

    await relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });

    expect(node.cdpActions[0]).toBe("attach");
    expect(node.proxyRoutes, "the relay is not the proxy with extra steps").toEqual([]);
  });
});

describe("which path a call to a person's browser takes", () => {
  it("goes through their extension by default, attaching to nothing", async () => {
    const node = installFakeNode();

    await relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER });

    expect(node.proxyRoutes).toEqual(["GET /snapshot"]);
    expect(node.cdpActions, "no relay means no banner and no consent prompt").toEqual([]);
    expect(getCdpRelayEndpointForNode(NODE_ID)).toBeUndefined();
  });

  it("takes the relay when the caller asks for it, and drives the person's tab through its profile", async () => {
    const node = installFakeNode();

    const result = await relayTool().execute?.("call-1", {
      action: "navigate",
      node: BROWSER,
      relay: true,
      url: "https://calendar.example/",
    });

    expect(node.cdpActions[0]).toBe("attach");
    expect(node.proxyRoutes, "the relay is not the proxy with extra steps").toEqual([]);
    expect(node.relayRoutes).toEqual([
      {
        method: "POST",
        path: "/navigate",
        profile: cdpRelayProfileName(NODE_ID),
        body: { url: "https://calendar.example/" },
      },
    ]);
    expect(result?.details).toMatchObject({ via: "relay" });
    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);
  });

  it("attaches once for the whole piece of work, not once per call", async () => {
    const node = installFakeNode();
    const tool = relayTool();

    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    await tool.execute?.("call-2", {
      action: "act",
      node: BROWSER,
      relay: true,
      request: { kind: "click", ref: "e12" },
    });

    expect(
      node.cdpActions.filter((action) => action === "attach"),
      "a snapshot and the click that uses its refs are one consent to the person watching",
    ).toHaveLength(1);
    expect(node.relayRoutes.map((route) => route.path)).toEqual(["/snapshot", "/act"]);
  });

  it("refuses the relay on a call that names a managed browser instead", async () => {
    installFakeNode();

    await expect(
      relayTool().execute?.("call-1", { action: "snapshot", profile: "player-one", relay: true }),
    ).rejects.toThrow(/relay drives a person's own browser.*this call names none\. Name it with node=<name>/);
  });

  it("refuses the relay on a headless browser host, and says which it is", async () => {
    const node = installFakeNode([HEADLESS_NODE]);

    await expect(relayTool().execute?.("call-1", { action: "snapshot", node: HOST, relay: true })).rejects.toThrow(
      /"Headless Host" is a headless browser host/,
    );
    expect(node.cdpActions, "a node host is never sent a verb it does not serve").toEqual([]);
  });

  it("refuses the relay on a browser whose extension does not carry the protocol", async () => {
    const node = installFakeNode([{ ...EXTENSION_NODE, commands: ["browser.proxy"] }]);

    await expect(relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true })).rejects.toThrow(
      /does not relay the DevTools protocol/,
    );
    expect(node.cdpActions).toEqual([]);
  });

  it("says whether it is attached without attaching to find out", async () => {
    const node = installFakeNode();
    const tool = relayTool();

    const before = await tool.execute?.("call-1", { action: "status", node: BROWSER, relay: true });
    expect(before?.details).toMatchObject({ attached: false, browser: "Brave on Windows" });
    expect(node.cdpActions, "a question about the banner does not raise one").toEqual([]);
    expect(node.proxyRoutes).toEqual([]);

    await tool.execute?.("call-2", { action: "snapshot", node: BROWSER, relay: true });
    const after = await tool.execute?.("call-3", { action: "status", node: BROWSER });

    expect(after?.details).toMatchObject({
      attached: true,
      targetId: ATTACH.targetId,
      product: ATTACH.browser.product,
    });
  });

  it("refuses the tab routes a person's browser has no answer for, by name", async () => {
    installFakeNode();
    const tool = relayTool();

    await expect(
      tool.execute?.("call-1", { action: "open", node: BROWSER, relay: true, url: "https://example.test/" }),
    ).rejects.toThrow(/open is not served over a person's own browser/);
    await expect(
      tool.execute?.("call-2", { action: "focus", node: BROWSER, relay: true, targetId: "t1" }),
    ).rejects.toThrow(/focus is not served over a person's own browser/);
    await expect(tool.execute?.("call-3", { action: "close", node: BROWSER, relay: true })).rejects.toThrow(
      /close is not served over a person's own browser/,
    );
  });
});

describe("a caller who asks for something the extension cannot serve", () => {
  it("is given the relay without having to know which path it took", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "this browser does not serve /pdf");

    const result = await relayTool().execute?.("call-1", {
      action: "navigate",
      node: BROWSER,
      url: "https://x.test/",
    });

    expect(node.proxyRoutes, "it asked the cheap path first").toEqual(["POST /navigate"]);
    expect(node.cdpActions[0], "and escalated only after the extension said it could not").toBe("attach");
    expect(node.relayRoutes).toEqual([
      { method: "POST", path: "/navigate", profile: cdpRelayProfileName(NODE_ID), body: { url: "https://x.test/" } },
    ]);
    expect(result?.details).toMatchObject({ via: "relay" });
  });

  it("is told the person's own refusal instead, when that is what came back", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_MODE_REFUSED", "choose Change things on this browser");

    await expect(relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER })).rejects.toThrow(
      /SIDEKICK_MODE_REFUSED: choose Change things on this browser/,
    );
    expect(node.cdpActions, "a gate that is shut is not a gap the relay closes").toEqual([]);
  });

  it("does not escalate a route the relay refuses either", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "this browser does not open tabs");

    await expect(
      relayTool().execute?.("call-1", { action: "open", node: BROWSER, url: "https://example.test/" }),
    ).rejects.toThrow(/SIDEKICK_UNKNOWN_COMMAND/);
    expect(node.cdpActions).toEqual([]);
  });
});

describe("a SIDEKICK_ refusal reaching the agent", () => {
  it("arrives as the person's gate speaking, not as a broken socket", async () => {
    const node = installFakeNode();
    node.refuseAttach("SIDEKICK_MODE_REFUSED", "choose Change things on this browser to let the agent act");

    await expect(
      relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true }),
    ).rejects.toMatchObject({
      code: "SIDEKICK_MODE_REFUSED",
      message: "choose Change things on this browser to let the agent act",
    });
    expect(getCdpRelayEndpointForNode(NODE_ID), "a refused attach leaves nothing listening").toBeUndefined();
    expect(node.relayRoutes).toEqual([]);
  });

  it("is the same when the never-capture list is what refused", async () => {
    const node = installFakeNode();
    node.refuseAttach("SIDEKICK_NEVER_CAPTURE", "this site is on the never-capture list");

    await expect(
      relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true }),
    ).rejects.toMatchObject({ code: "SIDEKICK_NEVER_CAPTURE" });
    expect(node.cdpActions).toEqual(["attach"]);
  });
});

describe("the attachment's life", () => {
  it("ends when the chat lets go, and detaches the person's browser doing it", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });

    const result = await tool.execute?.("call-2", { action: "stop", node: BROWSER });

    expect(result?.details).toMatchObject({ detached: true, nodeId: NODE_ID });
    expect(node.cdpActions.at(-1), "letting go is a detach, so their banner goes down").toBe("detach");
    expect(getCdpRelayEndpointForNode(NODE_ID)).toBeUndefined();
    expect(node.proxyRoutes, "stop on a person's browser never means stop their browser").toEqual([]);
  });

  it("ends when the chat does", async () => {
    const node = installFakeNode();
    await relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);

    const released = await releaseCdpRelayEndpointsForSessions({
      sessionKeys: [SESSION_KEY],
      reason: "the chat ended",
    });

    expect(released).toBe(1);
    expect(getCdpRelayEndpointForNode(NODE_ID)).toBeUndefined();
    expect(node.cdpActions.at(-1)).toBe("detach");
  });

  it("stays up for a chat that is still holding it", async () => {
    installFakeNode();
    await relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    await createBrowserTool({ agentSessionKey: "agent:main:other" }).execute?.("call-2", {
      action: "snapshot",
      node: BROWSER,
      relay: true,
    });

    const released = await releaseCdpRelayEndpointsForSessions({
      sessionKeys: [SESSION_KEY],
      reason: "the chat ended",
    });

    expect(released).toBe(0);
    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);
  });

  it("is not ended by a chat that never held it", async () => {
    installFakeNode();
    await relayTool().execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });

    await releaseCdpRelayEndpointsForSessions({ sessionKeys: ["agent:main:someone-else"], reason: "the chat ended" });

    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);
  });

  it("fails the call in flight with the reason it ended, not with Playwright's words", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });

    node.beforeRelayDispatch(async () => {
      // What the person pressing Stop looks like from here: the extension's
      // gate moves under a connection that was already open.
      await failCdpRelayEndpointForNode(NODE_ID, "SIDEKICK_PAUSED_BY_USER: the person took control");
      throw new Error("Target page, context or browser has been closed");
    });

    await expect(
      tool.execute?.("call-2", { action: "act", node: BROWSER, relay: true, request: { kind: "click", ref: "e12" } }),
    ).rejects.toThrow(/ended: SIDEKICK_PAUSED_BY_USER: the person took control/);
  });

  it("attaches again on the next call, so the person's gate answers rather than a stale socket", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    await failCdpRelayEndpointForNode(NODE_ID, "the browser disconnected");

    await tool.execute?.("call-2", { action: "snapshot", node: BROWSER, relay: true });

    expect(node.cdpActions.filter((action) => action === "attach")).toHaveLength(2);
    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);
  });
});

describe("the proxy path, unchanged", () => {
  it("still carries every route to the extension when nobody asked for the relay", async () => {
    const node = installFakeNode();
    const tool = relayTool();

    await tool.execute?.("call-1", { action: "status", node: BROWSER });
    await tool.execute?.("call-2", { action: "tabs", node: BROWSER });
    await tool.execute?.("call-3", { action: "navigate", node: BROWSER, url: "https://x.test/" });
    await tool.execute?.("call-4", {
      action: "act",
      node: BROWSER,
      request: { kind: "type", ref: "e1", text: "hello" },
    });

    expect(node.proxyRoutes).toEqual(["GET /", "GET /tabs", "POST /navigate", "POST /act"]);
    expect(node.cdpActions).toEqual([]);
    expect(node.relayRoutes).toEqual([]);
  });

  it("still means stop the browser on a node that has no relay attached", async () => {
    const node = installFakeNode([HEADLESS_NODE]);

    await relayTool().execute?.("call-1", { action: "stop", node: HOST });

    expect(node.proxyRoutes).toEqual(["POST /stop", "GET /"]);
    expect(node.cdpActions).toEqual([]);
  });

  it("detaches a person's browser on stop without escalating to open a new CDP relay when only browser.proxy was used", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    // Simulate a prior browser.proxy call, then stop — no relay endpoint is open yet.
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER });
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "This is your own browser: Arc cannot stop it.");

    const result = await tool.execute?.("call-2", { action: "stop", node: BROWSER });

    expect(result?.details).toMatchObject({ ok: true, nodeId: NODE_ID, detached: true });
    expect(node.cdpActions, "stop detaches directly and never attaches a new CDP relay").toEqual(["detach"]);
    expect(node.proxyRoutes, "POST /stop is never sent to a person's browser").toEqual(["GET /snapshot"]);
    expect(getCdpRelayEndpointForNode(NODE_ID)).toBeUndefined();
  });

  it("does not attach a CDP relay on stop when Observe-only mode refuses browser.cdp detach", async () => {
    const observeNode = {
      ...EXTENSION_NODE,
      caps: ["sidekick.surface:browser", "sidekick.mode:observe", "sidekick.tool:page"],
    };
    const node = installFakeNode([observeNode]);
    const tool = relayTool();
    // Install a node whose browser.cdp detach refuses with SIDEKICK_MODE_REFUSED.
    const baseDeps = {
      loadConfig: (() => ({ browser: {} })) as never,
      listNodes: (async () => [observeNode]) as never,
      callGatewayTool: vi.fn(async (_method: string, _opts: unknown, params?: unknown) => {
        const invoke = params as { command: string; params: Record<string, unknown> };
        if (invoke.command === "browser.cdp") {
          node.cdpActions.push(String(invoke.params.action));
          throw nodeRefusal("SIDEKICK_MODE_REFUSED", "Choose Change things to use this.");
        }
        throw new Error(`unexpected command ${invoke.command}`);
      }) as never,
    };
    browserToolTesting.setDepsForTest(baseDeps);

    const result = await tool.execute?.("call-1", { action: "stop", node: BROWSER });

    expect(result?.details).toMatchObject({ ok: true, nodeId: NODE_ID, detached: false });
    expect(node.cdpActions).toEqual(["detach"]);
    expect(getCdpRelayEndpointForNode(NODE_ID)).toBeUndefined();
  });
});

// 2026-10-02, an agent's own note on mai: "A scoped oc_browser snapshot of an
// Sidekick tab can reject a live Sidekick tab ID; verify the target rather than
// treating the tab as closed." A snapshot scoped by selector is one the
// extension hands to the relay. The relay attached whichever tab the node
// picked, and the route behind it was asked for the extension's tab id, which
// the relay's Playwright only knows by its protocol id: "tab not found".
describe("a tab named from the person's own tab list", () => {
  const SCOPED =
    "A snapshot of part of the page by CSS selector is served over the whole DevTools protocol, not by the extension itself.";

  it("is the tab a scoped snapshot attaches and reads, under the id the agent used", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);

    const result = await relayTool().execute?.("call-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1234",
      selector: "#main",
    });

    expect(node.attachTabIds, "the relay attaches the tab the agent named, not the one in front").toEqual([1234]);
    expect(node.relayTargets, "and the route asks for it by the relay's own id for it").toEqual([ATTACH.targetId]);
    expect(result?.details, "the answer names it the way the tab list does").toMatchObject({ targetId: "1234" });
  });

  it("moves the attachment when the next call names another tab", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);
    const tool = relayTool();

    await tool.execute?.("call-1", { node: BROWSER, action: "snapshot", targetId: "1234", selector: "#main" });
    await tool.execute?.("call-2", { node: BROWSER, action: "snapshot", targetId: "1234", selector: "#side" });
    await tool.execute?.("call-3", { node: BROWSER, action: "snapshot", targetId: "5678", selector: "#main" });

    expect(node.attachTabIds, "the same tab is joined, another one is attached afresh").toEqual([1234, 5678]);
    expect(node.cdpActions).toEqual(["attach", "detach", "attach"]);
    expect(node.relayTargets).toEqual([ATTACH.targetId, ATTACH.targetId, ATTACH.targetId]);
  });

  it("says what it checked, not that the tab is closed, when an id is not the relay's tab", async () => {
    const node = installFakeNode();

    const call = relayTool().execute?.("call-1", {
      node: BROWSER,
      action: "snapshot",
      relay: true,
      targetId: "9F2C0D7E1B3A4C5D",
    });

    await expect(call).rejects.toThrow(
      /"9F2C0D7E1B3A4C5D" is not the tab the DevTools relay to Brave on Windows is attached to/,
    );
    await expect(call).rejects.toThrow(/list their tabs/);
    await expect(call).rejects.not.toThrow(/tab not found/);
    expect(node.relayTargets).toEqual(["9F2C0D7E1B3A4C5D"]);
  });
});

// The extension's Playwright and the relay take turns on the tab's one debugger, and a browser.proxy call takes
// it back, ending the relay under the next call (a live run, 2026-11-14: 77 calls at 5 to 9 s).
describe("a relay that the extension took the tab back from", () => {
  const TAKEN_BACK = "SIDEKICK_TARGET_NOT_FOUND: Player One is not attached to a tab. Attach first.";

  /** What the relay dropping under a call looks like: the node says so, the relay ends, Playwright errors. */
  const drops =
    (reason: string = TAKEN_BACK) =>
    async () => {
      await failCdpRelayEndpointForNode(NODE_ID, reason);
      throw new Error("Target page, context or browser has been closed");
    };

  const clickCall = { action: "act", node: BROWSER, relay: true, request: { kind: "click", ref: "e12" } };
  it("runs the whole call again over a fresh relay to the same tab, and the agent never hears of it", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    node.beforeRelayDispatch(drops());

    const result = await tool.execute?.("call-2", clickCall);

    expect(result?.details).toMatchObject({ ok: true, via: "relay" });
    expect(node.cdpActions.filter((action) => action === "attach")).toHaveLength(2);
    expect(
      node.relayRoutes.filter((route) => route.path === "/act"),
      "the call, not a frame, is sent again",
    ).toHaveLength(2);
    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);
  });

  it("attaches the same named tab each time it is taken back", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "not served by the extension");
    const tool = relayTool();
    await tool.execute?.("call-1", { node: BROWSER, action: "snapshot", targetId: "1234", selector: "#main" });
    // Dropped once, and once more.
    node.beforeRelayDispatch(drops());
    node.beforeRelayDispatch(drops());

    const result = await tool.execute?.("call-2", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1234",
      selector: "#side",
    });

    expect(result?.details).toMatchObject({ targetId: "1234" });
    expect(node.attachTabIds, "the first attach and two more, never another tab").toEqual([1234, 1234, 1234]);
    expect(node.relayPauses).toEqual([100, 250]);
  });

  it("gives up after three tries and says the relay ended, with the reason", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    for (let i = 0; i < 4; i += 1) {
      node.beforeRelayDispatch(drops());
    }

    await expect(tool.execute?.("call-2", clickCall)).rejects.toThrow(
      /ended: SIDEKICK_TARGET_NOT_FOUND: Player One is not attached to a tab/,
    );

    expect(node.relayPauses).toEqual([100, 250, 500]);
    expect(
      node.cdpActions.filter((action) => action === "attach"),
      "the first, and three re-attaches",
    ).toHaveLength(4);
  });

  it("waits 100 ms and 250 ms for a relay that drops twice", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    node.beforeRelayDispatch(drops());
    node.beforeRelayDispatch(drops());

    const result = await tool.execute?.("call-2", clickCall);

    expect(result?.details).toMatchObject({ ok: true });
    expect(node.relayPauses).toEqual([100, 250]);
  });

  it("never retries the person's own refusal", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    node.beforeRelayDispatch(drops("SIDEKICK_PAUSED_BY_USER: the person took control"));

    await expect(tool.execute?.("call-2", clickCall)).rejects.toThrow(/ended: SIDEKICK_PAUSED_BY_USER/);

    expect(node.relayPauses).toEqual([]);
    expect(node.cdpActions.filter((action) => action === "attach")).toHaveLength(1);
  });

  it("never retries a relay the chat or another chat ended, or a browser that went", async () => {
    for (const reason of [
      "the browser disconnected",
      "another chat began working in this browser",
      // The person's Cancel on the banner looks like this, and is theirs.
      "the browser detached the tab",
    ]) {
      const node = installFakeNode();
      const tool = relayTool();
      await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
      node.beforeRelayDispatch(drops(reason));

      await expect(tool.execute?.("call-2", clickCall)).rejects.toThrow(/ended/);

      expect(node.relayPauses).toEqual([]);
      await stopAllCdpRelayEndpoints("next case");
    }
  });

  it("surfaces the person's refusal when the attach again is the thing refused, without trying more", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    node.beforeRelayDispatch(async () => {
      node.refuseAttach("SIDEKICK_SITE_NEVER_CAPTURED", "the person keeps this site out of reach");
      await drops()();
    });

    await expect(tool.execute?.("call-2", clickCall)).rejects.toThrow(/the person keeps this site out of reach/);

    expect(node.relayPauses).toEqual([100]);
    expect(node.cdpActions.filter((action) => action === "attach")).toHaveLength(2);
  });

  it("does not use an attachment that landed on another tab than the call's", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    await tool.execute?.("call-1", { action: "snapshot", node: BROWSER, relay: true });
    node.beforeRelayDispatch(drops());
    node.attachNextAt("SOME-OTHER-TAB");

    await expect(tool.execute?.("call-2", clickCall)).rejects.toThrow(/ended: SIDEKICK_TARGET_NOT_FOUND/);

    expect(
      node.relayRoutes.filter((route) => route.path === "/act"),
      "the click was not sent to the other tab",
    ).toHaveLength(1);
    expect(getCdpRelayEndpointForNode(NODE_ID), "and it is let go").toBeUndefined();
  });
});

describe("two chats working in one person's browser at once", () => {
  it("send their browser.proxy calls to it one at a time, so neither times out", async () => {
    const node = installFakeNode();
    const first = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-one" });
    const second = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-two" });

    const answers = await Promise.all([
      first.execute?.("call-1", { action: "snapshot", node: BROWSER }),
      second.execute?.("call-2", { action: "snapshot", node: BROWSER }),
      first.execute?.("call-3", { action: "tabs", node: BROWSER }),
    ]);

    expect(node.proxyRoutes).toHaveLength(3);
    expect(node.mostProxyCallsAtOnce()).toBe(1);
    expect(answers.every((answer) => answer?.details)).toBe(true);
  });

  it("do not queue behind each other on a headless browser host, which serves tabs side by side", async () => {
    const node = installFakeNode([HEADLESS_NODE]);
    const tool = createBrowserTool({ agentSessionKey: SESSION_KEY });

    await Promise.all([
      tool.execute?.("call-1", { action: "snapshot", node: HOST }),
      tool.execute?.("call-2", { action: "tabs", node: HOST }),
    ]);

    expect(node.mostProxyCallsAtOnce()).toBe(2);
  });
});

// T-b9f0005e4819 (A-1126-32): a selector-scoped snapshot escalates to the CDP relay, whose Playwright mints the
// returned aria refs. Sending follow-up ref actions back to `browser.proxy` made the extension re-attach and
// refuse them immediately with `SIDEKICK_STALE_ELEMENT`.
describe("element refs from a partial-page snapshot that escalated to the relay", () => {
  const SCOPED =
    "A snapshot of part of the page by CSS selector is served over the whole DevTools protocol, not by the extension itself.";
  const EXTENSION_REATTACHED =
    "Sidekick has attached to this tab again since that snapshot was taken, so its refs no longer point anywhere. Take a new snapshot and use its refs.";

  it("routes follow-up ref clicks to the live relay that took the partial snapshot instead of browser.proxy", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);

    await tool.execute?.("call-1", { node: BROWSER, action: "snapshot", targetId: "1234", selector: "#main" });
    node.refuseProxy("SIDEKICK_STALE_ELEMENT", EXTENSION_REATTACHED);

    const acted = await tool.execute?.("call-2", {
      node: BROWSER,
      action: "act",
      targetId: "1234",
      request: { kind: "click", ref: "e7" },
    });

    expect(acted?.details).toMatchObject({ ok: true, via: "relay" });
    expect(node.proxyRoutes, "the ref click stays on the relay rather than stealing the tab back").toEqual([
      "GET /snapshot",
    ]);
    expect(node.cdpActions.filter((action) => action === "attach")).toHaveLength(1);
    expect(node.relayRoutes.map((route) => route.path)).toEqual(["/snapshot", "/act"]);
  });

  it("keeps fill, batch-with-refs and omitted-targetId actions on the live relay", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);

    await tool.execute?.("call-1", { node: BROWSER, action: "snapshot", selector: "#form" });
    node.refuseProxy("SIDEKICK_STALE_ELEMENT", EXTENSION_REATTACHED);

    await tool.execute?.("call-2", {
      node: BROWSER,
      action: "act",
      request: { kind: "fill", fields: [{ ref: "e2", type: "text", value: "ada" }] },
    });
    await tool.execute?.("call-3", {
      node: BROWSER,
      action: "act",
      request: {
        kind: "batch",
        actions: [
          { kind: "click", ref: "e3" },
          { kind: "press", key: "Enter" },
        ],
      },
    });

    expect(node.proxyRoutes).toEqual(["GET /snapshot"]);
    expect(node.relayRoutes.map((route) => route.path)).toEqual(["/snapshot", "/act", "/act"]);
  });

  it("returns ref actions to browser.proxy after a full-page snapshot reclaims the tab", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);

    await tool.execute?.("call-1", { node: BROWSER, action: "snapshot", selector: "#main" });
    node.clearProxyRefusal();

    await tool.execute?.("call-2", { node: BROWSER, action: "snapshot" });
    const acted = await tool.execute?.("call-3", {
      node: BROWSER,
      action: "act",
      request: { kind: "click", ref: "e3" },
    });

    expect(acted?.details).toMatchObject({ ok: true, via: "proxy" });
    expect(node.proxyRoutes).toEqual(["GET /snapshot", "GET /snapshot", "POST /act"]);
  });

  it("preserves relay ref ownership across non-attaching tabs reads, and clears it on proxy navigate or stop", async () => {
    const node = installFakeNode();
    const tool = relayTool();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);

    await tool.execute?.("call-1", { node: BROWSER, action: "snapshot", targetId: "1234", selector: "#main" });
    node.clearProxyRefusal();

    // Listing tabs attaches nothing, so the relay still holds the tab and its refs.
    await tool.execute?.("call-2", { node: BROWSER, action: "tabs" });
    const acted = await tool.execute?.("call-3", {
      node: BROWSER,
      action: "act",
      targetId: "1234",
      request: { kind: "click", ref: "e7" },
    });
    expect(acted?.details).toMatchObject({ ok: true, via: "relay" });

    // A proxy navigate takes the debugger back, so subsequent ref calls go to the proxy.
    await tool.execute?.("call-4", { node: BROWSER, action: "navigate", url: "https://other.test/" });
    const afterNav = await tool.execute?.("call-5", {
      node: BROWSER,
      action: "act",
      targetId: "1234",
      request: { kind: "click", ref: "e7" },
    });
    expect(afterNav?.details).toMatchObject({ ok: true, via: "proxy" });
  });

  it("does not route another chat's or another tab's ref action onto this relay snapshot", async () => {
    const node = installFakeNode();
    const first = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-one" });
    const second = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-two" });
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);

    await first.execute?.("call-1", { node: BROWSER, action: "snapshot", targetId: "1234", selector: "#main" });
    node.clearProxyRefusal();

    const otherChat = await second.execute?.("call-2", {
      node: BROWSER,
      action: "act",
      targetId: "1234",
      request: { kind: "click", ref: "e7" },
    });
    const otherTab = await first.execute?.("call-3", {
      node: BROWSER,
      action: "act",
      targetId: "5678",
      request: { kind: "click", ref: "e7" },
    });

    expect(otherChat?.details).toMatchObject({ ok: true, via: "proxy" });
    expect(otherTab?.details).toMatchObject({ ok: true, via: "proxy" });
  });

  it("keeps same-tab ref-free screenshot, press and wait calls on the live relay and skips extension screenshot shaping", async () => {
    const shapingNode = {
      ...EXTENSION_NODE,
      caps: [...EXTENSION_NODE.caps, "sidekick.capture:shape"],
    };
    const node = installFakeNode([shapingNode]);
    const tool = relayTool();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);

    await tool.execute?.("call-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1",
      selector: "#panel",
      refs: "aria",
    });
    node.refuseProxy("SIDEKICK_STALE_ELEMENT", EXTENSION_REATTACHED);

    const shot = await tool.execute?.("call-2", {
      node: BROWSER,
      action: "screenshot",
      targetId: "1",
    });
    await tool.execute?.("call-3", {
      node: BROWSER,
      action: "act",
      targetId: "1",
      request: { kind: "press", key: "Enter" },
    });
    await tool.execute?.("call-4", {
      node: BROWSER,
      action: "act",
      targetId: "1",
      request: { kind: "wait", timeMs: 50 },
    });
    const acted = await tool.execute?.("call-5", {
      node: BROWSER,
      action: "act",
      targetId: "1",
      request: { kind: "click", ref: "e1" },
    });

    expect(shot?.details).toMatchObject({ ok: true, via: "relay", targetId: "1" });
    expect(acted?.details).toMatchObject({ ok: true, via: "relay" });
    expect(node.proxyRoutes).toEqual(["GET /snapshot"]);
    expect(node.cdpActions.filter((action) => action === "attach")).toHaveLength(1);
    expect(node.relayRoutes.map((route) => route.path)).toEqual(["/snapshot", "/screenshot", "/act", "/act", "/act"]);
    expect(node.relayRoutes[1]?.body).toMatchObject({ targetId: ATTACH.targetId, type: "png" });
    expect(node.relayRoutes[1]?.body).not.toHaveProperty("maxLongEdge");
  });

  it("does not route another chat's or another tab's ref-free screenshot onto this relay snapshot", async () => {
    const node = installFakeNode();
    const first = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-one" });
    const second = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-two" });
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);

    await first.execute?.("call-1", { node: BROWSER, action: "snapshot", targetId: "1234", selector: "#panel" });
    node.clearProxyRefusal();

    const otherChat = await second.execute?.("call-2", {
      node: BROWSER,
      action: "screenshot",
      targetId: "1234",
    });
    expect(otherChat?.details).toMatchObject({ ok: true, via: "proxy" });

    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);
    await first.execute?.("call-3", { node: BROWSER, action: "snapshot", targetId: "1234", selector: "#panel" });
    node.clearProxyRefusal();

    const otherTab = await first.execute?.("call-4", {
      node: BROWSER,
      action: "screenshot",
      targetId: "5678",
    });
    expect(otherTab?.details).toMatchObject({ ok: true, via: "proxy" });
  });

  it("sends ref-free press and screenshot without targetId to browser.proxy after open, keeping screenshot shape", async () => {
    const shapingNode = {
      ...EXTENSION_NODE,
      caps: [...EXTENSION_NODE.caps, "sidekick.capture:shape"],
    };

    // 1. Scoped snapshot on tab 1 -> open (relay stays up) -> press without targetId goes to browser.proxy.
    const pressNode = installFakeNode([shapingNode]);
    const tool = relayTool();
    pressNode.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);
    await tool.execute?.("p-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1",
      selector: "#panel",
      refs: "aria",
    });
    pressNode.clearProxyRefusal();
    await tool.execute?.("p-2", { node: BROWSER, action: "open", targetUrl: "https://new.example/" });
    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);

    const pressed = await tool.execute?.("p-3", {
      node: BROWSER,
      action: "act",
      request: { kind: "press", key: "Enter" },
    });
    expect(pressed?.details).toMatchObject({ ok: true, via: "proxy" });
    expect(pressNode.proxyRoutes).toEqual(["GET /snapshot", "POST /tabs/open", "POST /act"]);
    expect(pressNode.relayRoutes.map((route) => route.path)).toEqual(["/snapshot"]);

    await stopAllCdpRelayEndpoints("next subcase");

    // 2. Scoped snapshot on tab 1 -> open (relay stays up) -> screenshot without targetId goes to browser.proxy with shape intact.
    const shotNode = installFakeNode([shapingNode]);
    shotNode.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", SCOPED);
    await tool.execute?.("s-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1",
      selector: "#panel",
      refs: "aria",
    });
    shotNode.clearProxyRefusal();
    await tool.execute?.("s-2", { node: BROWSER, action: "open", targetUrl: "https://new.example/" });
    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);

    const region = { x: 10, y: 20, width: 300, height: 40 };
    const shot = await tool.execute?.("s-3", {
      node: BROWSER,
      action: "screenshot",
      maxLongEdge: 1200,
      region,
    });
    expect(shot?.details).toMatchObject({ ok: true, via: "proxy" });
    expect(shotNode.proxyRoutes).toEqual(["GET /snapshot", "POST /tabs/open", "POST /screenshot"]);
    expect(shotNode.proxyBodies[2]).toMatchObject({ maxLongEdge: 1200, region });
    expect(shotNode.relayRoutes.map((route) => route.path)).toEqual(["/snapshot"]);
  });
});

describe("wait with textGone error translation", () => {
  it("translates an older extension's misleading hidden/covered message on textGone into a clear timeout", async () => {
    const node = installFakeNode();
    node.refuseProxy(
      "SIDEKICK_ACTION_FAILED",
      'Element "cached 40 min ago" is on the page, but hidden, off screen or covered. That is normal for links only a screen reader can see.',
    );

    await expect(
      relayTool().execute?.("call-1", {
        node: BROWSER,
        action: "act",
        request: { kind: "wait", textGone: "cached 40 min ago" },
      }),
    ).rejects.toThrow(/Timed out waiting for "cached 40 min ago" to disappear: it is still visible on the page/);
  });

  it("preserves real Sidekick refusals on textGone waits untouched", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_PAUSED_BY_USER", "the person took control");

    await expect(
      relayTool().execute?.("call-1", {
        node: BROWSER,
        action: "act",
        request: { kind: "wait", textGone: "cached 40 min ago" },
      }),
    ).rejects.toThrow(/SIDEKICK_PAUSED_BY_USER/);
  });
});

describe("parallel calls in one turn naming different tabs", () => {
  it("queues five parallel relayed tab reads one tab at a time so none ends another's relay", async () => {
    const node = installFakeNode();
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "served over the DevTools protocol");
    let relayInFlight = 0;
    let relayMostInFlight = 0;
    for (let i = 0; i < 5; i += 1) {
      node.beforeRelayDispatch(async () => {
        relayInFlight += 1;
        relayMostInFlight = Math.max(relayMostInFlight, relayInFlight);
        const endpoint = getCdpRelayEndpointForNode(NODE_ID);
        await new Promise((done) => setTimeout(done, 10));
        relayInFlight -= 1;
        // If another tab's call ran concurrently, it would have closed this endpoint.
        if (endpoint?.closed) {
          throw new Error("Target page, context or browser has been closed");
        }
      });
    }

    const tool = relayTool();
    const tabIds = ["1", "2", "3", "4", "5"];
    const results = await Promise.all(
      tabIds.map((tabId, index) =>
        tool.execute?.(`call-${index + 1}`, {
          node: BROWSER,
          action: "snapshot",
          targetId: tabId,
          selector: "#main",
        }),
      ),
    );

    expect(relayMostInFlight, "only one relayed tab call runs at a time on a personal browser").toBe(1);
    expect(results.map((r) => (r?.details as { targetId?: string })?.targetId)).toEqual(tabIds);
    expect(node.attachTabIds).toEqual([1, 2, 3, 4, 5]);
  });

  it("queues parallel explicit relay calls naming different tabs without ending each other", async () => {
    const node = installFakeNode();
    let relayInFlight = 0;
    let relayMostInFlight = 0;
    for (let i = 0; i < 3; i += 1) {
      node.beforeRelayDispatch(async () => {
        relayInFlight += 1;
        relayMostInFlight = Math.max(relayMostInFlight, relayInFlight);
        const endpoint = getCdpRelayEndpointForNode(NODE_ID);
        await new Promise((done) => setTimeout(done, 10));
        relayInFlight -= 1;
        if (endpoint?.closed) {
          throw new Error("Target page, context or browser has been closed");
        }
      });
    }

    const tool = relayTool();
    const results = await Promise.all(
      ["11", "12", "13"].map((tabId, index) =>
        tool.execute?.(`call-${index + 1}`, {
          node: BROWSER,
          action: "snapshot",
          targetId: tabId,
          relay: true,
        }),
      ),
    );

    expect(relayMostInFlight).toBe(1);
    expect(results.map((r) => (r?.details as { targetId?: string })?.targetId)).toEqual(["11", "12", "13"]);
    expect(node.attachTabIds).toEqual([11, 12, 13]);
  });
});

describe("re-attaching cleanly after browser.proxy reclaims the tab", () => {
  it("keeps the warm relay across non-attaching tabs reads, and drops it locally after a page-attaching proxy call or failure", async () => {
    const node = installFakeNode();
    const tool = relayTool();

    // 1. Escalate a call to open the CDP relay on tab 1234.
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "served over the DevTools protocol");
    await tool.execute?.("call-1", {
      node: BROWSER,
      action: "act",
      request: { kind: "evaluate", fn: "() => 1" },
      targetId: "1234",
    });
    expect(node.cdpActions).toEqual(["attach"]);
    const firstEndpoint = getCdpRelayEndpointForNode(NODE_ID);
    expect(firstEndpoint?.closed).toBe(false);

    // 2. Non-attaching proxy call (tabs) leaves the warm relay untouched.
    node.clearProxyRefusal();
    await tool.execute?.("call-2", { node: BROWSER, action: "tabs" });
    expect(getCdpRelayEndpointForNode(NODE_ID)).toBe(firstEndpoint);
    expect(firstEndpoint?.closed).toBe(false);

    // 3. A page-attaching proxy call that fails (e.g. failed steps act) already reclaimed the tab
    //    on the extension side; drop the stale local relay without sending detach so the next
    //    relayed call attaches fresh instead of hitting SIDEKICK_TARGET_NOT_FOUND.
    node.refuseProxy("SIDEKICK_STALE_ELEMENT", "Sidekick has attached to this tab again");
    await expect(
      tool.execute?.("call-3", {
        node: BROWSER,
        action: "act",
        request: { kind: "click", ref: "e1" },
        targetId: "1234",
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);
    expect(firstEndpoint?.closed).toBe(true);
    expect(getCdpRelayEndpointForNode(NODE_ID)).toBeUndefined();
    expect(node.cdpActions, "local drop never sends detach to the extension").toEqual(["attach"]);

    // 4. Next relayed call attaches cleanly on the first try.
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "served over the DevTools protocol");
    await tool.execute?.("call-4", {
      node: BROWSER,
      action: "act",
      request: { kind: "evaluate", fn: "() => 2" },
      targetId: "1234",
    });
    expect(node.cdpActions).toEqual(["attach", "attach"]);
    expect(getCdpRelayEndpointForNode(NODE_ID)?.closed).toBe(false);
  });

  it("extracts prefixed SIDEKICK_UNKNOWN_COMMAND codes from gateway errors so escalation still works", async () => {
    const node = installFakeNode();
    // Override callGatewayTool to throw a gateway-prefixed error without structured nodeError.
    const originalCall = browserToolTesting;
    void originalCall;
    node.clearProxyRefusal();
    const callGatewayTool = vi.fn(async (_method: string, _opts: unknown, params?: unknown) => {
      const invoke = params as { command: string; params: Record<string, unknown> };
      if (invoke.command === "browser.proxy") {
        throw new Error("node.invoke failed: SIDEKICK_UNKNOWN_COMMAND: evaluate uses the DevTools relay");
      }
      if (invoke.command === "browser.cdp") {
        node.cdpActions.push(String(invoke.params.action));
        if (invoke.params.action === "attach") {
          return { payload: ATTACH };
        }
        return { payload: { ok: true } };
      }
      throw new Error(`unexpected command ${invoke.command}`);
    });
    browserToolTesting.setDepsForTest({
      loadConfig: (() => ({ browser: {} })) as never,
      listNodes: (async () => [EXTENSION_NODE]) as never,
      callGatewayTool: callGatewayTool as never,
      fetchBrowserJson: (async () => ({ ok: true, via: "relay" })) as never,
      getSessionProjectId: (() => "project-1") as never,
      getProjectDefaultBrowserProfile: (() => null) as never,
      listProjectBrowserProfiles: (() => []) as never,
      isBrowserLoginActive: (() => false) as never,
      listChromeMcpSessions: (() => []) as never,
      listNativeBrowserRuntimes: (() => []) as never,
    });

    const res = await relayTool().execute?.("call-1", {
      node: BROWSER,
      action: "act",
      request: { kind: "evaluate", fn: "() => 1" },
    });
    expect(res?.details).toMatchObject({ ok: true, via: "relay" });
    expect(node.cdpActions).toEqual(["attach"]);
  });
});

describe("ref remap after pre-action re-attach SIDEKICK_STALE_ELEMENT on a personal browser", () => {
  type FakeSnap = { targetId: string; url: string; snapshot: string; truncated?: boolean };

  function setupReattachProxy(options: {
    node?: Record<string, unknown>;
    snaps: FakeSnap[];
    actErrors: Array<{ code: string; message: string } | null>;
  }) {
    const actsSent: Array<Record<string, unknown>> = [];
    const snapshotQueries: Array<Record<string, unknown>> = [];
    let snapCount = 0;
    const node = options.node ?? EXTENSION_NODE;
    const callGatewayTool = vi.fn(async (_method: string, _opts: unknown, params?: unknown) => {
      const invoke = params as { command: string; params: Record<string, unknown> };
      if (invoke.command !== "browser.proxy") {
        throw new Error(`unexpected command ${invoke.command}`);
      }
      if (invoke.params.path === "/snapshot") {
        snapshotQueries.push((invoke.params.query ?? {}) as Record<string, unknown>);
        const snap = options.snaps[Math.min(snapCount, options.snaps.length - 1)];
        snapCount += 1;
        return {
          payload: {
            result: {
              ok: true,
              format: "ai",
              targetId: snap.targetId,
              url: snap.url,
              snapshot: snap.snapshot,
              ...(snap.truncated ? { truncated: true } : {}),
              refs: {},
            },
          },
        };
      }
      if (invoke.params.path === "/screenshot") {
        const body = (invoke.params.body ?? {}) as Record<string, unknown>;
        return {
          payload: {
            result: {
              ok: true,
              path: "/tmp/fake-screenshot.png",
              targetId: typeof body.targetId === "string" ? body.targetId : "2",
              url: "http://127.0.0.1:8174/tabs.html?tab=2",
            },
          },
        };
      }
      if (invoke.params.path === "/act") {
        const body = invoke.params.body as Record<string, unknown>;
        actsSent.push(body);
        const fail = options.actErrors.shift();
        if (fail) {
          throw nodeRefusal(fail.code, fail.message);
        }
        return { payload: { result: { ok: true, targetId: body.targetId ?? options.snaps.at(-1)?.targetId } } };
      }
      throw new Error(`unexpected path ${String(invoke.params.path)}`);
    });
    browserToolTesting.setDepsForTest({
      loadConfig: (() => ({ browser: {} })) as never,
      listNodes: (async () => [node]) as never,
      callGatewayTool: callGatewayTool as never,
      getSessionProjectId: (() => "project-1") as never,
      getProjectDefaultBrowserProfile: (() => null) as never,
      listProjectBrowserProfiles: (() => []) as never,
      isBrowserLoginActive: (() => false) as never,
      listChromeMcpSessions: (() => []) as never,
      listNativeBrowserRuntimes: (() => []) as never,
      imageResultFromFile: (async (params: { details?: unknown; extraText?: string }) => ({
        content: params.extraText ? [{ type: "text" as const, text: params.extraText }] : [],
        details: params.details ?? {},
      })) as never,
    });
    browserToolActionsTesting.setDepsForTest({
      loadConfig: (() => ({ browser: {} })) as never,
    });
    return { actsSent, snapshotQueries, snapshots: () => snapCount };
  }

  const REATTACH_STALE = {
    code: "SIDEKICK_STALE_ELEMENT",
    message:
      "Sidekick has attached to this tab again since that snapshot was taken, so its refs no longer point anywhere.",
  };

  it("takes one full fresh look (maxChars=0), remaps the uniquely matched element on the same URL, and retries once", async () => {
    const h = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: ['- heading "Invoice" [ref=e1]', '- button "Approve" [ref=e20]'].join("\n"),
        },
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: ['- heading "Invoice" [ref=e1]', '- button "Approve" [ref=e24]'].join("\n"),
        },
      ],
      actErrors: [REATTACH_STALE],
    });
    const tool = relayTool();

    await tool.execute?.("call-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    const acted = await tool.execute?.("call-2", {
      node: BROWSER,
      action: "act",
      targetId: "3",
      request: { kind: "click", ref: "e20", targetId: "3" },
    });

    expect(acted?.details).toMatchObject({ ok: true, targetId: "3" });
    expect(h.snapshots()).toBe(2);
    expect(h.snapshotQueries[1]).toMatchObject({ format: "ai", refs: "aria", maxChars: 0, targetId: "3" });
    expect(h.actsSent).toEqual([
      { kind: "click", ref: "e20", targetId: "3" },
      { kind: "click", ref: "e24", targetId: "3" },
    ]);
  });

  it("isolates remembered refs per chat and ignores hidden locate snapshots so e20=Archive never remaps to Delete", async () => {
    const url = "http://127.0.0.1:8174/tabs.html?tab=3";
    const h = setupReattachProxy({
      snaps: [
        // 1. Chat 1's visible snapshot: e20 = Archive, e21 = Delete.
        {
          targetId: "3",
          url,
          snapshot: [
            '- heading "Invoice 41" [ref=e1]',
            '- button "Archive" [ref=e20]',
            '- button "Delete" [ref=e21]',
          ].join("\n"),
        },
        // 2. Chat 2's visible snapshot on the same tab after a re-attach: e20 = Delete.
        {
          targetId: "3",
          url,
          snapshot: ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e20]'].join("\n"),
        },
        // 3. Chat 1's hidden locate snapshot where e20 = Delete and e22 = Refresh.
        {
          targetId: "3",
          url,
          snapshot: [
            '- heading "Invoice 41" [ref=e1]',
            '- button "Delete" [ref=e20]',
            '- button "Refresh" [ref=e22]',
          ].join("\n"),
        },
        // 4. Fresh snapshot during Chat 1's stale act click e20: Archive is gone, only Delete (e30) remains.
        {
          targetId: "3",
          url,
          snapshot: ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e30]'].join("\n"),
        },
      ],
      // First act is the hidden locate click on Refresh (succeeds); second act is Chat 1's click e20 (stale).
      actErrors: [null, REATTACH_STALE],
    });
    const chat1 = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-1" });
    const chat2 = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-2" });

    await chat1.execute?.("c1-snap", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await chat2.execute?.("c2-snap", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await chat1.execute?.("c1-locate", {
      node: BROWSER,
      action: "act",
      targetId: "3",
      request: { kind: "click", find: "the Refresh button", targetId: "3" },
    });

    // Chat 1 sends click e20 (it saw e20 = Archive). Neither Chat 2's snapshot nor
    // Chat 1's hidden locate snapshot may overwrite Chat 1's memory to e20 = Delete.
    await expect(
      chat1.execute?.("c1-click-stale", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);

    // Only the locate click on Refresh (e22) and the refused click on e20 were sent; e30 (Delete) was never clicked.
    expect(h.actsSent).toEqual([
      { kind: "click", ref: "e22", targetId: "3" },
      { kind: "click", ref: "e20", targetId: "3" },
    ]);
  });

  it("does not overwrite the agent's remembered snapshot with a hidden retry snapshot", async () => {
    const url = "http://127.0.0.1:8174/tabs.html?tab=3";
    const h = setupReattachProxy({
      snaps: [
        // 1. Agent sees S1: e15 = Expand, e20 = Archive, e21 = Delete.
        {
          targetId: "3",
          url,
          snapshot: [
            '- heading "Invoice 41" [ref=e1]',
            '- button "Expand" [ref=e15]',
            '- button "Archive" [ref=e20]',
            '- button "Delete" [ref=e21]',
          ].join("\n"),
        },
        // 2. Hidden fresh look during retry of e15: e18 = Expand, e20 = Delete (Archive gone).
        {
          targetId: "3",
          url,
          snapshot: [
            '- heading "Invoice 41" [ref=e1]',
            '- button "Expand" [ref=e18]',
            '- button "Delete" [ref=e20]',
          ].join("\n"),
        },
        // 3. Hidden fresh look during later stale act click e20: only Delete (e30) exists.
        {
          targetId: "3",
          url,
          snapshot: ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e30]'].join("\n"),
        },
      ],
      // First click e15 -> stale, retry e18 -> succeeds; second click e20 -> stale -> must fail closed.
      actErrors: [REATTACH_STALE, null, REATTACH_STALE],
    });
    const tool = relayTool();
    await tool.execute?.("s1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await tool.execute?.("act-expand", {
      node: BROWSER,
      action: "act",
      targetId: "3",
      request: { kind: "click", ref: "e15", targetId: "3" },
    });
    await expect(
      tool.execute?.("act-archive", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);

    expect(h.actsSent).toEqual([
      { kind: "click", ref: "e15", targetId: "3" },
      { kind: "click", ref: "e18", targetId: "3" },
      { kind: "click", ref: "e20", targetId: "3" },
    ]);
  });

  it("supersedes S0 on locate's hidden snapshot so a stale locate click re-locates instead of remapping via S0", async () => {
    const url = "http://127.0.0.1:8174/tabs.html?tab=3";
    const h = setupReattachProxy({
      snaps: [
        // 1. Agent takes full snapshot S0: e20 = Archive, e21 = Refresh.
        {
          targetId: "3",
          url,
          snapshot: [
            '- heading "Invoice 41" [ref=e1]',
            '- button "Archive" [ref=e20]',
            '- button "Refresh" [ref=e21]',
          ].join("\n"),
        },
        // 2. Locate's hidden takeSnapshot reads L on attachment B where e20 = Refresh, e21 = Archive.
        {
          targetId: "3",
          url,
          snapshot: [
            '- heading "Invoice 41" [ref=e1]',
            '- button "Refresh" [ref=e20]',
            '- button "Archive" [ref=e21]',
          ].join("\n"),
        },
        // 3. Another chat causes attachment C before locate's click e20 lands. Because L superseded S0,
        // proxyRequest refuses to remap via S0 (which would click Archive!) and lets locate re-locate on this snapshot.
        {
          targetId: "3",
          url,
          snapshot: [
            '- heading "Invoice 41" [ref=e1]',
            '- button "Archive" [ref=e25]',
            '- button "Refresh" [ref=e26]',
          ].join("\n"),
        },
      ],
      actErrors: [REATTACH_STALE, null],
    });
    const tool = relayTool();

    await tool.execute?.("s0", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    const located = await tool.execute?.("locate-refresh", {
      node: BROWSER,
      action: "act",
      targetId: "3",
      request: { kind: "click", find: "the Refresh button", targetId: "3" },
    });

    expect(located?.details).toMatchObject({ ok: true, steps: [{ outcome: "acted" }] });
    // Locate tried e20 (from L), hit stale without proxyRequest remapping to e25 (Archive!),
    // then re-located Refresh to e26 and clicked e26.
    expect(h.actsSent).toEqual([
      { kind: "click", ref: "e20", targetId: "3" },
      { kind: "click", ref: "e26", targetId: "3" },
    ]);
    expect(h.snapshots()).toBe(3);
  });

  it("supersedes S0 on scoped/limited snapshots and refuses to remap without an agentSessionKey", async () => {
    const url = "http://127.0.0.1:8174/tabs.html?tab=3";
    // Scoped snapshot (depth=2) supersedes S0 so a stale click on e20 from the scoped snapshot never remaps via S0.
    const scoped = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url,
          snapshot: ['- heading "Invoice 41" [ref=e1]', '- button "Archive" [ref=e20]'].join("\n"),
        },
        {
          targetId: "3",
          url,
          snapshot: ['- heading "Invoice 41" [ref=e1]', '- button "Delete" [ref=e20]'].join("\n"),
        },
      ],
      actErrors: [REATTACH_STALE],
    });
    const tool = relayTool();
    await tool.execute?.("s0", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await tool.execute?.("s-scoped", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
      depth: 2,
    });
    await expect(
      tool.execute?.("act-after-scoped", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);
    expect(scoped.snapshots()).toBe(2);
    expect(scoped.actsSent).toEqual([{ kind: "click", ref: "e20", targetId: "3" }]);

    // Without agentSessionKey, nothing is remembered or remapped.
    resetRememberedTabSnapshotsForTests();
    const anon = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url,
          snapshot: '- button "Approve" [ref=e20]',
        },
        {
          targetId: "3",
          url,
          snapshot: '- button "Approve" [ref=e24]',
        },
      ],
      actErrors: [REATTACH_STALE],
    });
    const noSessionTool = createBrowserTool();
    await noSessionTool.execute?.("anon-s0", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await expect(
      noSessionTool.execute?.("anon-act", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);
    expect(anon.snapshots()).toBe(1);
    expect(anon.actsSent).toEqual([{ kind: "click", ref: "e20", targetId: "3" }]);
  });

  it("supersedes S0 when a GET /snapshot runs over the CDP relay", async () => {
    const node = installFakeNode();
    const tool = relayTool();

    // 1. Full proxy snapshot is remembered for tab 1234.
    await tool.execute?.("s-proxy", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1234",
      snapshotFormat: "ai",
      refs: "aria",
    });
    // 2. Selector-scoped snapshot escalates to the CDP relay and must supersede the remembered proxy snapshot.
    node.refuseProxy("SIDEKICK_UNKNOWN_COMMAND", "selector snapshots run over the DevTools protocol");
    await tool.execute?.("s-relay", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1234",
      selector: "#main",
    });
    // Verify the remembered proxy snapshot for (SESSION_KEY, NODE_ID, "1234") is now superseded.
    const { getRememberedTabSnapshot } = await import("./browser-tool.ref-memory.js");
    expect(getRememberedTabSnapshot({ sessionKey: SESSION_KEY, nodeId: NODE_ID, targetId: "1234" })).toBeUndefined();
  });

  it("fails closed when a snapshot is truncated, when the URL changed, on mid-action stale, or on second stale", async () => {
    // Truncated remembered snapshot: does not even issue a fresh snapshot or retry.
    const truncMem = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e20]',
          truncated: true,
        },
      ],
      actErrors: [REATTACH_STALE],
    });
    const tool = relayTool();
    await tool.execute?.("call-trunc-mem-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await expect(
      tool.execute?.("call-trunc-mem-2", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);
    expect(truncMem.snapshots()).toBe(1);
    expect(truncMem.actsSent).toHaveLength(1);

    // Truncated fresh snapshot: fails closed without retrying.
    resetRememberedTabSnapshotsForTests();
    const truncFresh = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e20]',
        },
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e24]',
          truncated: true,
        },
      ],
      actErrors: [REATTACH_STALE],
    });
    await tool.execute?.("call-trunc-fresh-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await expect(
      tool.execute?.("call-trunc-fresh-2", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);
    expect(truncFresh.snapshots()).toBe(2);
    expect(truncFresh.actsSent).toHaveLength(1);

    // URL changed.
    resetRememberedTabSnapshotsForTests();
    const moved = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e20]',
        },
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=4",
          snapshot: '- button "Approve" [ref=e20]',
        },
      ],
      actErrors: [REATTACH_STALE],
    });
    await tool.execute?.("call-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await expect(
      tool.execute?.("call-2", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);
    expect(moved.actsSent).toHaveLength(1);

    // Mid-action page-changed refusal is never retried (the first click may have landed).
    resetRememberedTabSnapshotsForTests();
    const midAction = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e20]',
        },
      ],
      actErrors: [
        {
          code: "SIDEKICK_STALE_ELEMENT",
          message:
            "The page navigated or changed while Arc was working on it, so what the request was aimed at is gone.",
        },
      ],
    });
    await tool.execute?.("call-3", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await expect(
      tool.execute?.("call-4", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/navigated or changed/);
    expect(midAction.snapshots()).toBe(1);
    expect(midAction.actsSent).toHaveLength(1);

    // Mid-batch re-attach refusal ("partway through the batch") is never retried even if thrown.
    resetRememberedTabSnapshotsForTests();
    const midBatch = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e20]',
        },
      ],
      actErrors: [
        {
          code: "SIDEKICK_STALE_ELEMENT",
          message:
            "Arc let go of this tab, or attached to it again, partway through the batch, so the refs the rest of it was aimed with no longer point anywhere. Take a new snapshot and use its refs.",
        },
      ],
    });
    await tool.execute?.("call-mid-batch-1", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await expect(
      tool.execute?.("call-mid-batch-2", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/partway through the batch/);
    expect(midBatch.snapshots()).toBe(1);
    expect(midBatch.actsSent).toHaveLength(1);

    // Retry fails a second time: stops after one retry.
    resetRememberedTabSnapshotsForTests();
    const twice = setupReattachProxy({
      snaps: [
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e20]',
        },
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e24]',
        },
      ],
      actErrors: [REATTACH_STALE, REATTACH_STALE],
    });
    await tool.execute?.("call-5", {
      node: BROWSER,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await expect(
      tool.execute?.("call-6", {
        node: BROWSER,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);
    expect(twice.snapshots()).toBe(2);
    expect(twice.actsSent).toHaveLength(2);
  });

  it("never remaps refs on a headless node host", async () => {
    const h = setupReattachProxy({
      node: HEADLESS_NODE,
      snaps: [
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e20]',
        },
        {
          targetId: "3",
          url: "http://127.0.0.1:8174/tabs.html?tab=3",
          snapshot: '- button "Approve" [ref=e20]',
        },
      ],
      actErrors: [REATTACH_STALE],
    });
    const tool = relayTool();
    await tool.execute?.("call-1", {
      node: HOST,
      action: "snapshot",
      targetId: "3",
      snapshotFormat: "ai",
      refs: "aria",
    });
    await expect(
      tool.execute?.("call-2", {
        node: HOST,
        action: "act",
        targetId: "3",
        request: { kind: "click", ref: "e20", targetId: "3" },
      }),
    ).rejects.toThrow(/SIDEKICK_STALE_ELEMENT/);
    expect(h.snapshots()).toBe(1);
    expect(h.actsSent).toHaveLength(1);
  });

  it("remaps refs across a second chat's tab switch when a Sidekick snapshot passed selector body", async () => {
    const url = "http://127.0.0.1:8174/tabs.html?tab=1";
    const h = setupReattachProxy({
      snaps: [
        {
          targetId: "1",
          url,
          snapshot: ['- heading "Work" [ref=e0]', '- button "Save" [ref=e1]'].join("\n"),
        },
        {
          targetId: "1",
          url,
          snapshot: ['- heading "Work" [ref=e0]', '- button "Save" [ref=e9]'].join("\n"),
        },
      ],
      actErrors: [REATTACH_STALE],
    });
    const chatA = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-a" });
    const chatB = createBrowserTool({ agentSessionKey: "agent:main:aa:chat-b" });

    await chatA.execute?.("a-snap", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1",
      selector: "body",
      refs: "aria",
    });
    await chatB.execute?.("b-shot", {
      node: BROWSER,
      action: "screenshot",
      targetId: "2",
    });
    const acted = await chatA.execute?.("a-act", {
      node: BROWSER,
      action: "act",
      targetId: "1",
      request: { kind: "click", ref: "e1", targetId: "1" },
    });

    expect(acted?.details).toMatchObject({ ok: true, targetId: "1" });
    expect(h.snapshotQueries[0]?.selector).toBeUndefined();
    expect(h.snapshots()).toBe(2);
    expect(h.actsSent).toEqual([
      { kind: "click", ref: "e1", targetId: "1" },
      { kind: "click", ref: "e9", targetId: "1" },
    ]);
  });
});

describe("whole-page selectors on Sidekick snapshots", () => {
  it("drops body, html and :root without a frame on Sidekick so snapshot, screenshot and act stay on browser.proxy", async () => {
    const node = installFakeNode();
    const tool = relayTool();

    for (const selector of ["body", "html", ":root", " BODY "]) {
      await tool.execute?.(`snap-${selector}`, {
        node: BROWSER,
        action: "snapshot",
        targetId: "1",
        selector,
        refs: "aria",
      });
    }
    await tool.execute?.("shot-1", {
      node: BROWSER,
      action: "screenshot",
      targetId: "1",
    });
    const acted = await tool.execute?.("act-1", {
      node: BROWSER,
      action: "act",
      targetId: "1",
      request: { kind: "click", ref: "e1" },
    });

    expect(acted?.details).toMatchObject({ ok: true, via: "proxy" });
    expect(node.cdpActions).toEqual([]);
    expect(node.relayRoutes).toEqual([]);
    expect(node.proxyQueries.slice(0, 4).map((q) => q?.selector)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it("keeps whole-page selectors when a frame is named or on a headless node host", async () => {
    const extNode = installFakeNode();
    const extTool = relayTool();
    await extTool.execute?.("snap-frame", {
      node: BROWSER,
      action: "snapshot",
      targetId: "1",
      selector: "body",
      frame: "iframe#sheet",
      refs: "aria",
    });
    expect(extNode.proxyQueries[0]?.selector).toBe("body");
    expect(extNode.proxyQueries[0]?.frame).toBe("iframe#sheet");

    const hostNode = installFakeNode([HEADLESS_NODE]);
    const hostTool = relayTool();
    await hostTool.execute?.("snap-host", {
      node: HOST,
      action: "snapshot",
      targetId: "1",
      selector: "body",
      refs: "aria",
    });
    expect(hostNode.proxyQueries[0]?.selector).toBe("body");
  });
});
