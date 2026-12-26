import http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ChromiumNode, hasChromiumHeadlessShell, startChromiumNode } from "./cdp-relay.test-harness.js";
import { startCdpRelayEndpoint, type CdpRelayEndpoint } from "./endpoint.js";

/**
 * The whole relay end to end: real Playwright, dialling the runtime's endpoint,
 * driving a page in a real Chromium that it reaches only through a fake node
 * speaking `browser.cdp`.
 *
 * The node attaches with `Target.attachToTarget {flatten: true}` and forwards
 * only the frames that carry a session id, which is the scope a
 * `chrome.debugger` attachment has. So what passes here is what has to pass
 * through the extension, and the browser half Playwright asks for -- the half
 * with no session id -- is answered by the relay's shims or by nothing.
 *
 * Skipped where Playwright's headless shell is not installed. It is the only
 * test here that needs a browser; everything else runs against a scripted node.
 */

const PAGE = `<!doctype html>
<html><head><title>Relay fixture</title></head>
<body>
  <h1 id="heading">Relay fixture</h1>
  <form>
    <label for="who">Who</label>
    <input id="who" name="who" type="text" />
    <button id="go" type="button">Go</button>
  </form>
  <p id="said"></p>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      document.getElementById('said').textContent = 'hello ' + document.getElementById('who').value;
    });
  </script>
</body></html>`;

describe.skipIf(!hasChromiumHeadlessShell())("a person's browser, reached through the CDP relay", () => {
  let fixture: http.Server;
  let fixtureUrl: string;
  let node: ChromiumNode;
  let endpoint: CdpRelayEndpoint;
  let browser: Browser;

  beforeAll(async () => {
    fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
    });
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", () => resolve()));
    fixtureUrl = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}/`;

    node = await startChromiumNode();
    endpoint = await startCdpRelayEndpoint({ transport: node.transport });
    // A tab attachment only ever sees its own sessions, so that is all the node
    // sends up.
    node.onEvent((frame) => {
      if (frame.sessionId) {
        endpoint.deliverEvent(frame);
      }
    });
    browser = await chromium.connectOverCDP(endpoint.cdpUrl, {
      ...endpoint.playwrightConnectOptions,
      timeout: 30_000,
    });
  }, 120_000);

  afterAll(async () => {
    await browser?.close().catch(() => {});
    await endpoint?.close("test finished").catch(() => {});
    await node?.stop().catch(() => {});
    await new Promise<void>((resolve) => fixture?.close(() => resolve()));
  }, 60_000);

  it("connects, and the tab the node attached is the page Playwright holds", () => {
    expect(browser.isConnected()).toBe(true);
    const contexts = browser.contexts();
    expect(contexts).toHaveLength(1);
    expect(contexts[0].pages(), "the attached tab is there at connect, not a turn later").toHaveLength(1);
    expect(browser.version(), "read off the relay's Browser.getVersion shim").toMatch(/^\d+\./);
  });

  it("navigates, reads the page and acts on it, with no browser-level help", async () => {
    const page = browser.contexts()[0].pages()[0];
    await page.goto(fixtureUrl, { waitUntil: "load" });
    expect(page.url()).toBe(fixtureUrl);
    expect(await page.title()).toBe("Relay fixture");

    // The snapshot with refs is what the browser tools and the skills speak, so
    // it is what has to survive the relay.
    const snapshot = await page.locator("body").ariaSnapshot({ mode: "ai" } as { mode: "ai" });
    expect(snapshot).toContain("Relay fixture");
    expect(snapshot, "refs in the runtime's own form").toMatch(/\[ref=e\d+\]/);

    await page.fill("#who", "world");
    await page.click("#go");
    await expect.poll(() => page.textContent("#said")).toBe("hello world");

    const shot = await page.screenshot({ type: "png" });
    expect(shot.byteLength).toBeGreaterThan(1000);

    expect(await page.evaluate(() => document.querySelectorAll("input").length)).toBe(1);
  }, 60_000);

  it("keeps ids straight under concurrent work through one relay", async () => {
    const page = browser.contexts()[0].pages()[0];
    await page.goto(fixtureUrl, { waitUntil: "load" });
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_value, index) => page.evaluate((n: number) => n * 3, index)),
    );
    expect(answers).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33]);
  }, 60_000);

  it("refuses the browser-level reach that would leave the person's tab", async () => {
    // v1 works in the tab the person attached and only there. Playwright asks
    // the browser target for a new page, the relay refuses, and the caller is
    // told rather than finding an empty tab in somebody's window.
    await expect(browser.contexts()[0].newPage()).rejects.toThrow(/not served by the Sidekick browser relay/);
    await expect(browser.contexts()[0].cookies()).rejects.toThrow(/not served by the Sidekick browser relay/);
  }, 60_000);

  it("runs scripts in the open page for a client that connects after another", async () => {
    await browser.contexts()[0].pages()[0].goto(fixtureUrl, { waitUntil: "load" });
    await browser.close();
    await expect.poll(() => endpoint.clientConnected).toBe(false);

    browser = await chromium.connectOverCDP(endpoint.cdpUrl, {
      ...endpoint.playwrightConnectOptions,
      timeout: 30_000,
    });
    // No navigation first: that makes new contexts, which are announced anyway.
    const page = browser.contexts()[0].pages()[0];
    expect(await page.evaluate(() => document.title)).toBe("Relay fixture");
    await page.click("#go", { timeout: 5000 });
  }, 60_000);

  it("fails the Playwright connection when the browser detaches underneath it", async () => {
    const page = browser.contexts()[0].pages()[0];
    await page.goto(fixtureUrl, { waitUntil: "load" });

    const disconnected = new Promise<void>((resolve) => browser.once("disconnected", () => resolve()));
    // Chrome's own Cancel button is this: the page session goes and every
    // command after it would fail.
    await node.forceDetach();

    await disconnected;
    expect(browser.isConnected()).toBe(false);
    expect(endpoint.closed, "the endpoint goes with it, leaving no socket behind").toBe(true);
    await expect(page.title()).rejects.toThrow();
  }, 60_000);
});
