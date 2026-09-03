import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { textFromUnknown } from "../shared/unknown-text.js";
import {
  closeUnresponsivePageTargets,
  describeUnresponsiveTargets,
  findUnresponsivePageTargets,
  MAX_TARGETS_CLOSED_PER_RECOVERY,
} from "./cdp-target-health.js";

type FakeTarget = {
  targetId: string;
  url: string;
  title?: string;
  type?: string;
  /** A wedged renderer attaches but never answers a renderer-level command. */
  responsive: boolean;
};

type FakeBrowser = {
  wsUrl: string;
  closedTargetIds: string[];
  close: () => Promise<void>;
};

/**
 * A CDP browser endpoint that answers browser-level commands normally, exactly
 * as a real browser does while one of its pages is wedged.
 */
async function startFakeCdpBrowser(targets: FakeTarget[]): Promise<FakeBrowser> {
  const closedTargetIds: string[] = [];
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));

  const sessions = new Map<string, FakeTarget>();
  wss.on("connection", (socket) => {
    socket.on("message", (raw) => {
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try {
        msg = JSON.parse(textFromUnknown(raw));
      } catch {
        return;
      }
      const reply = (result: unknown) => socket.send(JSON.stringify({ id: msg.id, result, sessionId: msg.sessionId }));

      if (msg.method === "Target.getTargets") {
        reply({
          targetInfos: targets
            .filter((t) => !closedTargetIds.includes(t.targetId))
            .map((t) => ({
              targetId: t.targetId,
              type: t.type ?? "page",
              url: t.url,
              title: t.title,
              attached: false,
            })),
        });
        return;
      }
      if (msg.method === "Target.attachToTarget") {
        const targetId = textFromUnknown(msg.params?.targetId ?? "");
        const target = targets.find((t) => t.targetId === targetId);
        if (!target) {
          reply({});
          return;
        }
        const sessionId = `session-${targetId}`;
        sessions.set(sessionId, target);
        reply({ sessionId });
        return;
      }
      if (msg.method === "Runtime.evaluate") {
        const target = msg.sessionId ? sessions.get(msg.sessionId) : undefined;
        // A wedged renderer never answers. That silence is the whole defect.
        if (!target || !target.responsive) {
          return;
        }
        reply({ result: { type: "number", value: 1 } });
        return;
      }
      if (msg.method === "Target.detachFromTarget") {
        if (msg.sessionId) {
          sessions.delete(msg.sessionId);
        }
        reply({});
        return;
      }
      if (msg.method === "Target.closeTarget") {
        const targetId = textFromUnknown(msg.params?.targetId ?? "");
        closedTargetIds.push(targetId);
        reply({ success: true });
        return;
      }
      reply({});
    });
  });

  const { port } = wss.address() as AddressInfo;
  return {
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/fake`,
    closedTargetIds,
    close: async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

let browser: FakeBrowser | null = null;

afterEach(async () => {
  await browser?.close();
  browser = null;
});

describe("findUnresponsivePageTargets", () => {
  it("names the wedged page while the browser itself answers", async () => {
    browser = await startFakeCdpBrowser([
      { targetId: "t1", url: "https://example.test/ok", responsive: true },
      { targetId: "t2", url: "https://app.gohighlevel.test/wedged", responsive: false },
    ]);

    const found = await findUnresponsivePageTargets({
      wsUrl: browser.wsUrl,
      probeTimeoutMs: 300,
    });

    expect(found.checked).toBe(2);
    expect(found.unresponsive).toHaveLength(1);
    expect(found.unresponsive[0]?.targetId).toBe("t2");
    expect(found.unresponsive[0]?.url).toContain("wedged");
  });

  it("reports nothing when every page answers", async () => {
    browser = await startFakeCdpBrowser([
      { targetId: "t1", url: "https://example.test/a", responsive: true },
      { targetId: "t2", url: "https://example.test/b", responsive: true },
    ]);

    const found = await findUnresponsivePageTargets({
      wsUrl: browser.wsUrl,
      probeTimeoutMs: 300,
    });

    expect(found.checked).toBe(2);
    expect(found.unresponsive).toEqual([]);
  });

  it("ignores non-page targets such as service workers", async () => {
    browser = await startFakeCdpBrowser([
      { targetId: "sw1", url: "https://example.test/sw.js", type: "service_worker", responsive: false },
      { targetId: "t1", url: "https://example.test/a", responsive: true },
    ]);

    const found = await findUnresponsivePageTargets({
      wsUrl: browser.wsUrl,
      probeTimeoutMs: 300,
    });

    expect(found.checked).toBe(1);
    expect(found.unresponsive).toEqual([]);
  });
});

describe("closeUnresponsivePageTargets", () => {
  it("closes the wedged pages and reports what it closed", async () => {
    browser = await startFakeCdpBrowser([
      { targetId: "t1", url: "https://example.test/ok", responsive: true },
      { targetId: "t2", url: "https://example.test/wedged", responsive: false },
    ]);

    const closed = await closeUnresponsivePageTargets({
      wsUrl: browser.wsUrl,
      targets: [{ targetId: "t2", url: "https://example.test/wedged" }],
    });

    expect(closed.map((t) => t.targetId)).toEqual(["t2"]);
    expect(browser.closedTargetIds).toEqual(["t2"]);
  });

  it("will not empty a browser one tab at a time", async () => {
    const many = Array.from({ length: MAX_TARGETS_CLOSED_PER_RECOVERY + 4 }, (_, i) => ({
      targetId: `t${i}`,
      url: `https://example.test/${i}`,
      responsive: false,
    }));
    browser = await startFakeCdpBrowser(many);

    const closed = await closeUnresponsivePageTargets({
      wsUrl: browser.wsUrl,
      targets: many.map(({ targetId, url }) => ({ targetId, url })),
    });

    expect(closed).toHaveLength(MAX_TARGETS_CLOSED_PER_RECOVERY);
    expect(browser.closedTargetIds).toHaveLength(MAX_TARGETS_CLOSED_PER_RECOVERY);
  });
});

describe("describeUnresponsiveTargets", () => {
  it("lists pages by url and truncates a runaway one", () => {
    const description = describeUnresponsiveTargets([
      { targetId: "t1", url: "https://example.test/a" },
      { targetId: "t2", url: `https://example.test/${"x".repeat(400)}` },
    ]);
    expect(description).toContain("https://example.test/a");
    expect(description).toContain("...");
    expect(description.length).toBeLessThan(200);
  });

  it("falls back to the target id when a page has no url", () => {
    expect(describeUnresponsiveTargets([{ targetId: "t9", url: "" }])).toBe("t9");
  });
});
