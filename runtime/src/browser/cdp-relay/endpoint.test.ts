import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { rawDataToString } from "../../infra/ws.js";
import { createScriptedNode, type ScriptedNode } from "./cdp-relay.test-harness.js";
import type { CdpServerFrame } from "./contract.js";
import {
  CDP_RELAY_MAX_COMMAND_BYTES,
  CdpRelayNodeError,
  type CdpRelayEndpoint,
  startCdpRelayEndpoint,
} from "./endpoint.js";

/**
 * The relay endpoint against a fake node that speaks the `browser.cdp`
 * contract. Everything here is exact: ids, the order frames reach the node, the
 * order they come back, and what happens when the browser goes.
 */

type Client = {
  socket: WebSocket;
  /** Every frame the endpoint wrote, in the order it wrote them. */
  readonly frames: CdpServerFrame[];
  send(frame: Record<string, unknown>): void;
  /** Wait for the first frame matching, from `from` onwards. */
  waitFor(match: (frame: CdpServerFrame) => boolean, label: string): Promise<CdpServerFrame>;
  closeInfo(): Promise<{ code: number; reason: string }>;
};

const open: Array<{ endpoint?: CdpRelayEndpoint; client?: Client }> = [];

afterEach(async () => {
  for (const entry of open.splice(0)) {
    entry.client?.socket.close();
    await entry.endpoint?.close("test finished");
  }
});

async function startRelay(node: ScriptedNode): Promise<CdpRelayEndpoint> {
  const endpoint = await startCdpRelayEndpoint({ transport: node.transport });
  open.push({ endpoint });
  return endpoint;
}

async function connectClient(endpoint: CdpRelayEndpoint): Promise<Client> {
  const socket = new WebSocket(endpoint.wsUrl, { maxPayload: 64 * 1024 * 1024 });
  const frames: CdpServerFrame[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  socket.on("message", (raw) => frames.push(JSON.parse(rawDataToString(raw)) as CdpServerFrame));
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  const client: Client = {
    socket,
    frames,
    send: (frame) => socket.send(JSON.stringify(frame)),
    async waitFor(match, label) {
      const deadline = Date.now() + 5000;
      for (;;) {
        const found = frames.find(match);
        if (found) {
          return found;
        }
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${label}; saw ${JSON.stringify(frames)}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
    closeInfo: () => closed,
  };
  const entry = open[open.length - 1];
  if (entry) {
    entry.client = client;
  }
  return client;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("the CDP relay endpoint's discovery", () => {
  it("serves /json/version with the browser's own identity and its own socket", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);

    const res = await fetch(`${endpoint.cdpUrl}/json/version`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, string>;
    expect(body.Browser).toBe("Chrome/141.0.0.0");
    expect(body["Protocol-Version"]).toBe("1.3");
    expect(body["User-Agent"]).toContain("Chrome/141.0.0.0");
    expect(body.webSocketDebuggerUrl).toBe(endpoint.wsUrl);

    // Playwright's `urlToWSEndpoint` appends a trailing slash before fetching,
    // so the same document has to answer at both spellings.
    const trailing = await fetch(`${endpoint.cdpUrl}/json/version/`);
    expect(trailing.status).toBe(200);
    expect(((await trailing.json()) as Record<string, string>).webSocketDebuggerUrl).toBe(endpoint.wsUrl);
  });

  it("lists the one tab it serves, and names no page socket it does not have", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);

    const list = (await (await fetch(`${endpoint.cdpUrl}/json/list`)).json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "TAB-TARGET-1", type: "page", url: "https://example.test/one" });
    expect(list[0], "there is no page-scoped socket here").not.toHaveProperty("webSocketDebuggerUrl");
  });

  it("is reachable only at its own unguessable path", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const base = new URL(endpoint.cdpUrl);

    expect((await fetch(`${base.origin}/json/version`)).status).toBe(404);
    expect((await fetch(`${base.origin}/${"0".repeat(32)}/json/version`)).status).toBe(404);
    expect(base.pathname.slice(1)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("refuses anything that came from a web page", async () => {
    // A CDP client sends no Origin and a page cannot suppress one, so this is
    // what keeps a site the person is looking at off a loopback endpoint in
    // their own browser.
    const node = createScriptedNode();
    const endpoint = await startRelay(node);

    const res = await fetch(`${endpoint.cdpUrl}/json/version`, { headers: { origin: "https://evil.test" } });
    expect(res.status).toBe(403);

    const socket = new WebSocket(endpoint.wsUrl, { origin: "https://evil.test" });
    await expect(
      new Promise((_resolve, reject) => {
        socket.once("error", reject);
        socket.once("open", () => reject(new Error("a page was allowed to open the relay socket")));
      }),
    ).rejects.toThrow();
  });

  it("serves one CDP client at a time, because one browser has one attachment", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    await connectClient(endpoint);

    const second = new WebSocket(endpoint.wsUrl);
    await expect(
      new Promise((_resolve, reject) => {
        second.once("error", reject);
        second.once("open", () => reject(new Error("a second client was admitted")));
      }),
    ).rejects.toThrow();
  });
});

describe("the CDP relay endpoint's shims", () => {
  it("answers Browser.getVersion from what attach returned", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({ id: 1, method: "Browser.getVersion" });
    const reply = await client.waitFor((frame) => frame.id === 1, "Browser.getVersion");
    expect(reply.result).toEqual({
      protocolVersion: "1.3",
      product: "Chrome/141.0.0.0",
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
    });
    expect(node.forwarded, "the browser target is the relay's, not the node's").toEqual([]);
  });

  it("announces the attached tab BEFORE it answers Target.setAutoAttach", async () => {
    // Real Chrome announces its targets ahead of the response, and Playwright's
    // connect only waits for the pages it knows about by then.
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({ id: 1, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    await client.waitFor((frame) => frame.id === 1, "Target.setAutoAttach");

    expect(client.frames.map((frame) => frame.method ?? `reply:${frame.id}`)).toEqual([
      "Target.attachedToTarget",
      "reply:1",
    ]);
    expect(client.frames[0]?.params).toMatchObject({
      sessionId: "TAB-SESSION-1",
      waitingForDebugger: false,
      targetInfo: {
        targetId: "TAB-TARGET-1",
        type: "page",
        url: "https://example.test/one",
        attached: true,
      },
    });
    const targetInfo = (client.frames[0].params as { targetInfo: Record<string, unknown> }).targetInfo;
    expect(targetInfo.browserContextId, "Playwright asserts on this").toEqual(expect.any(String));

    // A second call must not announce the same target again: Playwright asserts
    // on a duplicate target id.
    client.send({ id: 2, method: "Target.setAutoAttach", params: { autoAttach: true, flatten: true } });
    await client.waitFor((frame) => frame.id === 2, "the second Target.setAutoAttach");
    expect(client.frames.filter((frame) => frame.method === "Target.attachedToTarget")).toHaveLength(1);
  });

  it("describes itself as the browser target, and the tab when it is named", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({ id: 1, method: "Target.getTargetInfo" });
    const browserInfo = await client.waitFor((frame) => frame.id === 1, "the browser target");
    expect(browserInfo.result).toMatchObject({ targetInfo: { type: "browser", attached: true } });

    client.send({ id: 2, method: "Target.getTargetInfo", params: { targetId: "TAB-TARGET-1" } });
    const tabInfo = await client.waitFor((frame) => frame.id === 2, "the tab target");
    expect(tabInfo.result).toMatchObject({ targetInfo: { type: "page", targetId: "TAB-TARGET-1" } });

    client.send({ id: 3, method: "Target.getTargetInfo", params: { targetId: "SOMEONE-ELSES-TAB" } });
    const refused = await client.waitFor((frame) => frame.id === 3, "a tab the relay cannot see");
    expect(refused.error?.message).toBe("No target found for targetId");
  });

  it("lists one tab, never the person's others", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({ id: 1, method: "Target.getTargets" });
    const reply = await client.waitFor((frame) => frame.id === 1, "Target.getTargets");
    expect((reply.result as { targetInfos: unknown[] }).targetInfos).toHaveLength(1);
  });

  it("answers Browser.setDownloadBehavior only where it can answer truthfully", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({ id: 1, method: "Browser.setDownloadBehavior", params: { behavior: "deny" } });
    const denied = await client.waitFor((frame) => frame.id === 1, "deny");
    expect(denied.result, "refusing downloads is exactly what the relay does").toEqual({});

    client.send({
      id: 2,
      method: "Browser.setDownloadBehavior",
      params: { behavior: "allowAndName", downloadPath: "/tmp/playwright-artifacts-x" },
    });
    const refused = await client.waitFor((frame) => frame.id === 2, "allowAndName");
    expect(refused.result).toBeUndefined();
    expect(refused.error?.message).toContain("lands on their computer");
    expect(refused.error?.message).toContain("noDefaults");
  });

  it("refuses the person's cookie jar, their permissions and their other tabs", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    const refusals = [
      "Storage.getCookies",
      "Storage.setCookies",
      "Storage.clearCookies",
      "Browser.grantPermissions",
      "Browser.resetPermissions",
      "Target.createTarget",
      "Target.closeTarget",
      "Target.createBrowserContext",
      "Emulation.setUserAgentOverride",
      "Target.attachToBrowserTarget",
      "Runtime.evaluate",
    ];
    refusals.forEach((method, index) => client.send({ id: index + 1, method }));
    for (const [index, method] of refusals.entries()) {
      const reply = await client.waitFor((frame) => frame.id === index + 1, method);
      expect(reply.error, `${method} must be refused, never fabricated`).toBeTruthy();
      expect(reply.result, `${method} must not answer with a made-up success`).toBeUndefined();
    }
    expect(node.forwarded, "nothing addressed at the browser target reaches the node").toEqual([]);
  });
});

describe("the CDP relay endpoint's pump", () => {
  it("forwards a session frame untouched and keeps the id and session on the way back", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({
      id: 7,
      method: "Page.navigate",
      params: { url: "https://example.test/two" },
      sessionId: "TAB-SESSION-1",
    });
    await settle();
    expect(node.forwarded).toEqual([
      { id: 7, method: "Page.navigate", params: { url: "https://example.test/two" }, sessionId: "TAB-SESSION-1" },
    ]);

    node.reply(7, { id: 7, sessionId: "TAB-SESSION-1", result: { frameId: "F1" } });
    const reply = await client.waitFor((frame) => frame.id === 7, "the navigate reply");
    expect(reply).toEqual({ id: 7, sessionId: "TAB-SESSION-1", result: { frameId: "F1" } });
  });

  it("counts the commands the browser answered, and not the ones it refused", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);
    expect(endpoint.repliesDelivered).toBe(0);

    client.send({
      id: 1,
      method: "Page.navigate",
      params: { url: "https://example.test/" },
      sessionId: "TAB-SESSION-1",
    });
    await settle();
    node.reply(1, { id: 1, sessionId: "TAB-SESSION-1", result: {} });
    await client.waitFor((frame) => frame.id === 1, "the navigate reply");
    client.send({ id: 2, method: "Page.reload", sessionId: "TAB-SESSION-1" });
    await settle();
    node.reply(2, { id: 2, sessionId: "TAB-SESSION-1", error: { code: -32000, message: "no" } });
    await client.waitFor((frame) => frame.id === 2, "the refused reply");

    expect(endpoint.repliesDelivered).toBe(1);
  });

  it("puts the auto-attach filter a tab attachment needs into the forwarded frame", async () => {
    // Playwright sends no filter, and the relay forwards raw frames, so this is
    // the one rewrite on the way out: without it a `chrome.debugger` session is
    // offered the browser and tab targets it cannot hold, and from Chrome 126
    // it stops discovering out-of-process frames, so a click inside a
    // cross-site iframe has nothing to land on.
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({
      id: 1,
      method: "Target.setAutoAttach",
      params: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
      sessionId: "TAB-SESSION-1",
    });
    await settle();
    expect(node.forwarded[0]?.params).toEqual({
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
      filter: [{ exclude: true, type: "browser" }, { exclude: true, type: "tab" }, {}],
    });
  });

  it("leaves every other forwarded frame exactly as Playwright wrote it", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({
      id: 1,
      method: "Input.dispatchKeyEvent",
      params: { type: "keyDown", key: "a" },
      sessionId: "TAB-SESSION-1",
    });
    await settle();
    expect(node.forwarded[0]).toEqual({
      id: 1,
      method: "Input.dispatchKeyEvent",
      params: { type: "keyDown", key: "a" },
      sessionId: "TAB-SESSION-1",
    });
  });

  it("gives Playwright a protocol error the browser produced, under its own id", async () => {
    // A refusal from the endpoint comes back inside the message, not as a node
    // failure, because the client waiting on that id has to be given it.
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({ id: 4, method: "Target.getTargets", sessionId: "TAB-SESSION-1" });
    await settle();
    node.reply(4, { id: 4, error: { code: -32000, message: "Not allowed" } });

    const reply = await client.waitFor((frame) => frame.id === 4, "the browser's refusal");
    expect(reply.error, "the endpoint's real code and words").toEqual({ code: -32000, message: "Not allowed" });
    expect(endpoint.closed, "one refused command is not the attachment ending").toBe(false);
  });

  it("hands the node concurrent commands in the order Playwright sent them", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    for (const id of [11, 12, 13]) {
      client.send({ id, method: "Runtime.evaluate", params: { expression: String(id) }, sessionId: "TAB-SESSION-1" });
    }
    await settle();
    expect(
      node.forwarded.map((frame) => frame.id),
      "wire order into the browser is Playwright's order",
    ).toEqual([11, 12, 13]);

    // Answered out of order, as a real browser may: each reply must find its
    // own id and nothing else.
    node.reply(13, { id: 13, result: { value: 13 } });
    node.reply(11, { id: 11, result: { value: 11 } });
    node.reply(12, { id: 12, result: { value: 12 } });
    await settle();
    expect(client.frames.map((frame) => [frame.id, (frame.result as { value: number }).value])).toEqual([
      [13, 13],
      [11, 11],
      [12, 12],
    ]);
  });

  it("puts a reply back in Playwright's envelope when the node echoes another id", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({ id: 42, method: "DOM.getDocument", sessionId: "TAB-SESSION-1" });
    await settle();
    node.reply(42, { id: 9001, result: { root: { nodeId: 1 } } });
    const reply = await client.waitFor((frame) => frame.id === 42, "the re-stamped reply");
    expect(reply.result, "the answer is the browser's, untouched").toEqual({ root: { nodeId: 1 } });
  });

  it("answers a command only on the connection that sent it", async () => {
    // Playwright numbers each connection's commands from 1, so an id means
    // nothing outside the socket it came in on. A client that dials again (a
    // `connectOverCDP` that failed, then the next call) must not be handed the
    // answer to a command its last connection sent: Playwright cannot match it
    // and `CRSession._onMessage` throws "Assertion error" as an unhandled
    // rejection, or it matches a command of its own with that id and resolves
    // it with the wrong answer.
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const first = await connectClient(endpoint);
    first.send({ id: 12, method: "Page.setFontFamilies", sessionId: "TAB-SESSION-1" });
    await settle();
    first.socket.close();
    await expect.poll(() => endpoint.clientConnected).toBe(false);

    const second = await connectClient(endpoint);
    second.send({ id: 3, method: "Page.enable", sessionId: "TAB-SESSION-1" });
    await settle();
    expect(node.pendingIds()).toEqual([12, 3]);

    // The browser answers the first connection's command after the second
    // has connected, which is what a busy browser does.
    node.reply(12, { id: 12, sessionId: "TAB-SESSION-1", result: {} });
    node.reply(3, { id: 3, sessionId: "TAB-SESSION-1", result: {} });
    await second.waitFor((frame) => frame.id === 3, "its own reply");
    await settle();
    expect(second.frames.map((frame) => frame.id)).toEqual([3]);
  });

  it("turns Runtime off and on for a later client, so the browser lists the page's contexts to it too", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const enable = { method: "Runtime.enable", params: {}, sessionId: "TAB-SESSION-1" };
    const first = await connectClient(endpoint);
    first.send({ id: 1, ...enable });
    await settle();
    expect(node.forwarded.map((frame) => frame.method)).toEqual(["Runtime.enable"]);
    node.reply(1, { id: 1, result: {} });
    first.socket.close();
    await expect.poll(() => endpoint.clientConnected).toBe(false);

    const second = await connectClient(endpoint);
    second.send({ id: 5, ...enable });
    await settle();
    expect(node.forwarded.slice(1)).toEqual([{ id: 5, method: "Runtime.disable", sessionId: "TAB-SESSION-1" }]);

    // Refused or not, the "on" still goes, and only its answer reaches the client.
    node.refuse(5, "UNAVAILABLE", "no");
    await settle();
    expect(node.forwarded.slice(2)).toEqual([{ id: 5, ...enable }]);
    node.reply(5, { id: 5, result: {} });
    await second.waitFor((frame) => frame.id === 5, "the answer to Runtime.enable");
    await settle();
    expect(second.frames).toEqual([{ id: 5, result: {}, sessionId: "TAB-SESSION-1" }]);
  });

  it("forwards a child session's Runtime.enable once and in order, for a later client too", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const first = await connectClient(endpoint);
    first.socket.close();
    await expect.poll(() => endpoint.clientConnected).toBe(false);

    const second = await connectClient(endpoint);
    const frames = [
      { id: 5, method: "Runtime.enable", params: {}, sessionId: "CHILD-SESSION-1" },
      { id: 6, method: "Runtime.runIfWaitingForDebugger", sessionId: "CHILD-SESSION-1" },
    ];
    frames.forEach((frame) => second.send(frame));
    await settle();
    expect(node.forwarded).toEqual(frames);
  });

  it("takes a refusal of the Runtime off as the answer, and sends no on", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const first = await connectClient(endpoint);
    first.socket.close();
    await expect.poll(() => endpoint.clientConnected).toBe(false);

    const second = await connectClient(endpoint);
    second.send({ id: 5, method: "Runtime.enable", params: {}, sessionId: "TAB-SESSION-1" });
    await settle();
    node.refuse(5, "SIDEKICK_PAUSED_BY_USER", "You took control of the browser.");
    const reply = await second.waitFor((frame) => frame.id === 5, "the refusal");
    expect(reply.error?.message).toContain("SIDEKICK_PAUSED_BY_USER");
    await expect.poll(() => endpoint.closed).toBe(true);
    expect(node.forwarded.map((frame) => frame.method)).toEqual(["Runtime.disable"]);
  });

  it("writes an event that arrives while a reply is outstanding before that reply", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    client.send({
      id: 5,
      method: "Page.navigate",
      params: { url: "https://example.test/two" },
      sessionId: "TAB-SESSION-1",
    });
    await settle();
    expect(node.pendingIds()).toEqual([5]);

    endpoint.deliverEvent({
      method: "Page.frameNavigated",
      sessionId: "TAB-SESSION-1",
      params: { frame: { id: "F1", url: "https://example.test/two" } },
    });
    await settle();
    node.reply(5, { id: 5, result: { frameId: "F1" } });
    await client.waitFor((frame) => frame.id === 5, "the navigate reply");

    expect(client.frames.map((frame) => frame.method ?? `reply:${frame.id}`)).toEqual([
      "Page.frameNavigated",
      "reply:5",
    ]);
  });

  it("carries a navigation's worth of events without dropping or reordering one", async () => {
    // Measured against a real Chromium through this endpoint: one navigation of
    // a page with 61 subresources produced 471 event frames and 285 kB of
    // `sidekick.cdp.event` payloads in 318 ms. Each one is its own node event, so
    // the relay has to take them as a burst and put them on the wire in the
    // order they came.
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    const burst = 2000;
    for (let index = 0; index < burst; index += 1) {
      endpoint.deliverEvent({
        method: "Network.responseReceived",
        sessionId: "TAB-SESSION-1",
        params: { requestId: `req-${index}`, sequence: index },
      });
    }
    await client.waitFor(
      (frame) => (frame.params as { sequence?: number } | undefined)?.sequence === burst - 1,
      "the last event of the burst",
    );
    expect(client.frames).toHaveLength(burst);
    expect(
      client.frames.map((frame) => (frame.params as { sequence: number }).sequence),
      "in the order the browser produced them, with none lost",
    ).toEqual(Array.from({ length: burst }, (_value, index) => index));
  }, 30_000);

  it("refuses a command too big for the hop to the browser rather than sending it", async () => {
    // A frame near the gateway's own ceiling arrives over it once `node.invoke`
    // has re-encoded it, and the `ws` receiver then closes the node's socket,
    // which loses the whole browser instead of one command.
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);

    const source = "x".repeat(CDP_RELAY_MAX_COMMAND_BYTES + 1024);
    client.send({
      id: 3,
      method: "Page.addScriptToEvaluateOnNewDocument",
      params: { source },
      sessionId: "TAB-SESSION-1",
    });
    const reply = await client.waitFor((frame) => frame.id === 3, "the oversized command");
    expect(reply.error?.message).toContain(`over the ${CDP_RELAY_MAX_COMMAND_BYTES}`);
    expect(node.forwarded, "it never reached the node").toEqual([]);
    expect(endpoint.closed, "one refused command does not end the browser").toBe(false);
  });
});

describe("the CDP relay endpoint's lifetime", () => {
  it("surfaces a refusal from the extension's gates as itself, and ends once", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);
    client.send({ id: 1, method: "Target.setAutoAttach", params: { flatten: true } });
    await client.waitFor((frame) => frame.id === 1, "the announcement");

    client.send({ id: 2, method: "Input.dispatchMouseEvent", sessionId: "TAB-SESSION-1" });
    await settle();
    node.refuse(2, "SIDEKICK_PAUSED_BY_USER", "the person took control");

    const reply = await client.waitFor((frame) => frame.id === 2, "the refusal");
    expect(reply.error?.message).toContain("SIDEKICK_PAUSED_BY_USER");
    expect(reply.error?.message).toContain("the person took control");

    const closeInfo = await client.closeInfo();
    expect(closeInfo.code).toBe(1001);
    expect(closeInfo.reason).toContain("SIDEKICK_PAUSED_BY_USER");
    expect(endpoint.closedReason).toContain("SIDEKICK_PAUSED_BY_USER");
    // The gates moved underneath us; there is nothing left to detach from.
    expect(node.detachCount).toBe(0);
  });

  it("ends when the browser detaches underneath it, and says the page went", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);
    client.send({ id: 1, method: "Target.setAutoAttach", params: { flatten: true } });
    await client.waitFor((frame) => frame.id === 1, "the announcement");

    client.send({ id: 2, method: "Page.captureScreenshot", sessionId: "TAB-SESSION-1" });
    await settle();

    // What Chrome sends when a debugging session ends, and what
    // `chrome.debugger.onDetach` is: Cancel on the banner, or the tab closing.
    endpoint.deliverEvent({
      method: "Inspector.detached",
      sessionId: "TAB-SESSION-1",
      params: { reason: "canceled_by_user" },
    });

    const stranded = await client.waitFor((frame) => frame.id === 2, "the stranded command");
    expect(stranded.error?.message).toContain("relay closed");
    await client.waitFor((frame) => frame.method === "Target.detachedFromTarget", "the page closing");
    const closeInfo = await client.closeInfo();
    expect(closeInfo.code).toBe(1001);
    expect(endpoint.closed).toBe(true);
    expect(node.detachCount, "the browser detached itself").toBe(0);
  });

  it("fails cleanly when the node vanishes, leaving nothing listening", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);
    const cdpUrl = endpoint.cdpUrl;

    client.send({ id: 1, method: "Runtime.evaluate", sessionId: "TAB-SESSION-1" });
    await settle();

    await endpoint.fail("the browser disconnected");

    const stranded = await client.waitFor((frame) => frame.id === 1, "the stranded command");
    expect(stranded.error?.message).toContain("the browser disconnected");
    expect((await client.closeInfo()).reason).toContain("the browser disconnected");
    expect(node.detachCount, "there is nothing left to send a detach to").toBe(0);
    await expect(fetch(`${cdpUrl}/json/version`), "no socket is left listening").rejects.toThrow();
  });

  it("settles a stranded command on its own session, and only for the connection waiting on it", async () => {
    // Playwright routes a frame by its session before its id, so an error with
    // no session lands on the root session, which never sent that id, and
    // throws. A command an earlier connection left behind is nobody's to
    // settle: the client connected now never sent it.
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const first = await connectClient(endpoint);
    first.send({ id: 9, method: "Runtime.evaluate", sessionId: "TAB-SESSION-1" });
    await settle();
    first.socket.close();
    await expect.poll(() => endpoint.clientConnected).toBe(false);

    const second = await connectClient(endpoint);
    second.send({ id: 2, method: "Page.captureScreenshot", sessionId: "TAB-SESSION-1" });
    await settle();
    await endpoint.fail("the browser disconnected");

    const stranded = await second.waitFor((frame) => frame.id === 2, "the stranded command");
    expect(stranded).toMatchObject({ id: 2, sessionId: "TAB-SESSION-1" });
    expect(stranded.error?.message).toContain("the browser disconnected");
    await second.closeInfo();
    expect(second.frames.map((frame) => frame.id)).toEqual([2]);
  });

  it("detaches the browser when the caller is finished, and leaves no port behind", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const client = await connectClient(endpoint);
    const cdpUrl = endpoint.cdpUrl;

    await endpoint.close("the agent finished");
    expect(node.detachCount).toBe(1);
    expect(endpoint.closed).toBe(true);
    expect((await client.closeInfo()).code).toBe(1001);
    await expect(fetch(`${cdpUrl}/json/version`)).rejects.toThrow();

    // Closing twice is what a teardown racing a disconnect looks like.
    await endpoint.close("again");
    expect(node.detachCount).toBe(1);
    expect(endpoint.closedReason).toBe("the agent finished");
  });

  it("tells whoever asked for the browser that the endpoint ended, once", async () => {
    const node = createScriptedNode();
    const endpoint = await startRelay(node);
    const reasons: string[] = [];
    endpoint.onClosed((reason) => reasons.push(reason));

    await endpoint.close("the agent finished");
    await endpoint.close("and again");
    expect(reasons).toEqual(["the agent finished"]);

    // A listener added after the end is told at once rather than never.
    endpoint.onClosed((reason) => reasons.push(reason));
    expect(reasons).toEqual(["the agent finished", "the agent finished"]);
  });

  it("carries a refusal to attach up with its own code, and starts nothing", async () => {
    const node = createScriptedNode({
      onAttach: () => {
        throw new CdpRelayNodeError("SIDEKICK_TOOL_NOT_GRANTED", "Act on the page is not ticked");
      },
    });
    await expect(startCdpRelayEndpoint({ transport: node.transport })).rejects.toMatchObject({
      code: "SIDEKICK_TOOL_NOT_GRANTED",
      message: "Act on the page is not ticked",
    });
  });

  it("refuses to run on an attach answer it cannot address frames with", async () => {
    const node = createScriptedNode({ attach: { sessionId: "" } });
    await expect(startCdpRelayEndpoint({ transport: node.transport })).rejects.toThrow(/missing sessionId/);
  });
});
