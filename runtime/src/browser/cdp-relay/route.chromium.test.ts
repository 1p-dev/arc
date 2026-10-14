import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBrowserConfig } from "../config.js";
import { cdpRelayProfileName, isCdpRelayProfileName } from "../relay-profiles.js";
import { createBrowserRouteDispatcher } from "../routes/dispatcher.js";
import { createBrowserRouteContext, type BrowserServerState } from "../server-context.js";
import { hasChromiumHeadlessShell, startChromiumNode, type ChromiumNode } from "./cdp-relay.test-harness.js";
import type { CdpClientFrame } from "./contract.js";
import {
  cdpRelayConnectOptionsForUrl,
  deliverCdpRelayEventForNode,
  ensureCdpRelayEndpointForNode,
  getCdpRelayEndpointForNode,
  stopCdpRelayEndpointForNode,
  type CdpRelayNodeInvoke,
} from "./registry.js";

/**
 * The runtime's own browser routes, driving a real page through the relay.
 *
 * This is the join the whole lane exists for: `/snapshot`, `/act` and the rest
 * are dispatched exactly as a browser tool call dispatches them, against a
 * profile whose `cdpUrl` is a relay endpoint, behind a fake node that speaks
 * `browser.cdp` over a page-scoped CDP session -- the scope a `chrome.debugger`
 * attachment has. Nothing here knows it is not a managed browser, which is the
 * claim being tested.
 *
 * Skipped where Playwright's headless shell is not installed.
 */

const NODE_ID = "sidekick-browser-chromium";
const SESSION_KEY = "agent:main:relay-route";

const PAGE = `<!doctype html>
<html><head><title>Relay route fixture</title></head>
<body>
  <h1 id="heading">Relay route fixture</h1>
  <label for="who">Who</label>
  <input id="who" name="who" type="text" />
  <button id="go" type="button">Go</button>
  <p id="said"></p>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      document.getElementById('said').textContent = 'hello ' + document.getElementById('who').value;
    });
  </script>
</body></html>`;

/**
 * The extension's half of `browser.cdp`, standing in for the wire.
 *
 * Shaped as `NodeRegistry.invoke` answers, down to the `payloadJSON`, so what
 * the registry parses here is what it parses in the gateway.
 */
function nodeInvokeOver(node: ChromiumNode): CdpRelayNodeInvoke {
  return async ({ params }) => {
    const action = params as { action: string; message?: CdpClientFrame };
    try {
      if (action.action === "attach") {
        return { ok: true, payloadJSON: JSON.stringify(await node.transport.attach({})) };
      }
      if (action.action === "send") {
        const message = await node.transport.send(action.message as CdpClientFrame);
        return { ok: true, payloadJSON: JSON.stringify({ message }) };
      }
      await node.transport.detach();
      return { ok: true, payloadJSON: JSON.stringify({ ok: true }) };
    } catch (err) {
      return { ok: false, error: { code: "UNAVAILABLE", message: String(err) } };
    }
  };
}

describe.skipIf(!hasChromiumHeadlessShell())("the browser routes over a relay to a person's browser", () => {
  let fixture: http.Server;
  let fixtureUrl: string;
  let node: ChromiumNode;
  let state: BrowserServerState;
  let dispatch: ReturnType<typeof createBrowserRouteDispatcher>["dispatch"];
  const profile = cdpRelayProfileName(NODE_ID);

  /** What the route layer does on every request, without reading a real disk. */
  const refreshResolved = () => {
    state.resolved = resolveBrowserConfig({ enabled: true, evaluateEnabled: true }, {});
  };

  beforeAll(async () => {
    fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", () => resolve()));
    fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/`;

    node = await startChromiumNode();
    const endpoint = await ensureCdpRelayEndpointForNode({
      nodeId: NODE_ID,
      label: "Headless Chromium",
      invoke: nodeInvokeOver(node),
      ownerSessionKey: SESSION_KEY,
    });
    // A tab attachment only ever sees its own sessions, so that is all the node
    // sends up.
    node.onEvent((frame) => {
      if (frame.sessionId) {
        deliverCdpRelayEventForNode(NODE_ID, frame);
      }
    });

    state = {
      server: null,
      port: 0,
      resolved: resolveBrowserConfig({ enabled: true, evaluateEnabled: true }, {}),
      profiles: new Map(),
    };
    expect(endpoint.cdpUrl, "the relay is listening before the profile names it").toContain("127.0.0.1");
    dispatch = createBrowserRouteDispatcher(createBrowserRouteContext({ getState: () => state })).dispatch;
  }, 120_000);

  afterAll(async () => {
    await stopCdpRelayEndpointForNode(NODE_ID, "test finished").catch(() => {});
    await node?.stop().catch(() => {});
    await new Promise<void>((resolve) => fixture?.close(() => resolve()));
  }, 60_000);

  it("gives the person's browser a profile the routes resolve like any other", async () => {
    const res = await dispatch({ method: "GET", path: "/", query: { profile } });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      profile,
      driver: "player-one",
      transport: "cdp",
      attachOnly: true,
    });
  }, 60_000);

  it("is dialled with noDefaults, which is the one flag connect fails without", async () => {
    const endpoint = getCdpRelayEndpointForNode(NODE_ID);
    expect(cdpRelayConnectOptionsForUrl(endpoint!.cdpUrl)).toEqual({ noDefaults: true });

    // The proof, rather than the promise: Playwright's default connect sends
    // `Browser.setDownloadBehavior`, the relay refuses it honestly, and the
    // failure names the flag.
    await expect(chromium.connectOverCDP(endpoint!.cdpUrl, { timeout: 20_000 })).rejects.toThrow(/noDefaults/);
  }, 60_000);

  it("lists the one tab the person attached, and nothing else of theirs", async () => {
    const res = await dispatch({ method: "GET", path: "/tabs", query: { profile } });

    expect(res.status).toBe(200);
    expect((res.body as { tabs: unknown[] }).tabs).toHaveLength(1);
  }, 60_000);

  it("navigates, reads the page with refs, and acts on it by ref", async () => {
    const navigated = await dispatch({
      method: "POST",
      path: "/navigate",
      query: { profile },
      body: { url: fixtureUrl, profile },
    });
    expect(navigated.status, JSON.stringify(navigated.body)).toBe(200);

    const snapshot = await dispatch({
      method: "GET",
      path: "/snapshot",
      query: { profile, format: "ai", refs: "aria" },
    });
    expect(snapshot.status, JSON.stringify(snapshot.body)).toBe(200);
    const snapshotBody = snapshot.body as { format: string; snapshot: string; targetId: string };
    expect(snapshotBody.format).toBe("ai");
    expect(snapshotBody.snapshot).toContain("Relay route fixture");
    // The refs the browser tools and the skills speak, unchanged by the relay.
    expect(snapshotBody.snapshot).toMatch(/\[ref=e\d+\]/);

    const whoRef = /- textbox "Who" \[ref=(e\d+)\]/.exec(snapshotBody.snapshot)?.[1];
    const goRef = /- button "Go" \[ref=(e\d+)\]/.exec(snapshotBody.snapshot)?.[1];
    expect({ whoRef, goRef, snapshot: snapshotBody.snapshot }).toMatchObject({
      whoRef: expect.any(String),
      goRef: expect.any(String),
    });

    const typed = await dispatch({
      method: "POST",
      path: "/act",
      query: { profile },
      body: { kind: "type", ref: whoRef, text: "world", targetId: snapshotBody.targetId, profile },
    });
    expect(typed.status, JSON.stringify(typed.body)).toBe(200);

    const clicked = await dispatch({
      method: "POST",
      path: "/act",
      query: { profile },
      body: { kind: "click", ref: goRef, targetId: snapshotBody.targetId, profile },
    });
    expect(clicked.status, JSON.stringify(clicked.body)).toBe(200);

    // Read the change back through a second snapshot rather than from the call
    // that made it.
    const after = await dispatch({
      method: "GET",
      path: "/snapshot",
      query: { profile, format: "ai", refs: "aria" },
    });
    expect((after.body as { snapshot: string }).snapshot).toContain("hello world");
  }, 120_000);

  it("takes a screenshot of the person's tab", async () => {
    const res = await dispatch({
      method: "POST",
      path: "/screenshot",
      query: { profile },
      body: { type: "png", profile },
    });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as { path: string }).path).toMatch(/\.png$/);
  }, 60_000);

  it("fails the next call cleanly, with a reason, when the browser detaches underneath it", async () => {
    // Chrome's own Cancel button on the debugging banner is this: the page
    // session goes and every command after it would fail.
    await node.forceDetach();
    // The profile goes when the endpoint has finished closing, which is a beat
    // after the endpoint stops answering. Inside one tool call that window is
    // the tool's to explain (`describeRelayFailure`); here it is a race to wait
    // out before asking the routes what they think of the name.
    await expect.poll(() => isCdpRelayProfileName(profile), { timeout: 10_000 }).toBe(false);

    refreshResolved();
    const res = await dispatch({
      method: "GET",
      path: "/snapshot",
      query: { profile, format: "ai", refs: "aria" },
    });

    // The profile went with the attachment, so the route refuses by name
    // rather than hanging on a socket nothing is serving.
    expect(res.status).toBe(404);
    expect(JSON.stringify(res.body)).toContain(profile);
  }, 60_000);
});
