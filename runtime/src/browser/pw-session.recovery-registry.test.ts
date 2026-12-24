import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  connectOverCDP: vi.fn(),
}));

vi.mock("playwright-core", () => ({
  chromium: { connectOverCDP: hoisted.connectOverCDP },
}));

vi.mock("./chrome.js", () => ({
  getChromeWebSocketUrl: vi.fn(async (cdpUrl: string) =>
    cdpUrl.replace("http://", "ws://").concat("/devtools/browser/fake"),
  ),
}));

import { closePlaywrightBrowserConnection, getPageForTargetId, PAGE_TARGET_ID_PROBE_TIMEOUT_MS } from "./pw-session.js";
import {
  findRecoveryClosedTarget,
  RECOVERY_CLOSED_TARGETS_LIMIT,
  RECOVERY_CLOSED_TARGETS_TTL_MS,
  rememberRecoveryClosedTargets,
} from "./recovery-closed-tabs.js";

// Each test uses its own CDP url: connections are cached per url by design.
let urlSeq = 0;
const freshCdpUrl = () => `http://127.0.0.1:${19800 + urlSeq++}`;

beforeEach(() => {
  hoisted.connectOverCDP.mockReset();
});

describe("recovery-closed page registry and the bounded page probe (#625)", () => {
  it("does not let one page whose CDP session never answers hang the lookup (#625)", async () => {
    vi.useFakeTimers();
    try {
      const wedgedPage = {
        url: () => "https://example.test/wedged",
        title: async () => "wedged",
        context: () => ({ newCDPSession: () => new Promise(() => {}) }),
        on: () => {},
      };
      const livePage = {
        url: () => "https://example.test/live",
        title: async () => "live",
        context: () => ({
          newCDPSession: async () => ({
            send: async () => ({ targetInfo: { targetId: "target-live" } }),
            detach: async () => {},
          }),
        }),
        on: () => {},
      };
      const context = { pages: () => [wedgedPage, livePage], on: () => {} };
      hoisted.connectOverCDP.mockResolvedValue({
        contexts: () => [context],
        on: () => {},
        off: () => {},
        close: async () => {},
      });

      const cdpUrl = freshCdpUrl();
      const lookup = getPageForTargetId({ cdpUrl, targetId: "target-live" });
      await vi.advanceTimersByTimeAsync(PAGE_TARGET_ID_PROBE_TIMEOUT_MS + 50);

      await expect(lookup).resolves.toBe(livePage);
      await closePlaywrightBrowserConnection({ cdpUrl });
    } finally {
      vi.useRealTimers();
    }
  });

  it("remembers recovery-closed pages per browser, bounded by count and time", () => {
    const cdpUrl = freshCdpUrl();
    const nowMs = 1_800_000_000_000;
    rememberRecoveryClosedTargets(
      cdpUrl,
      Array.from({ length: RECOVERY_CLOSED_TARGETS_LIMIT + 5 }, (_, index) => ({
        targetId: `t-${index}`,
        url: `https://example.test/${index}`,
      })),
      nowMs,
    );

    expect(findRecoveryClosedTarget(cdpUrl, "t-0", nowMs)).toBeNull();
    expect(findRecoveryClosedTarget(cdpUrl, `t-${RECOVERY_CLOSED_TARGETS_LIMIT + 4}`, nowMs)).toEqual({
      targetId: `t-${RECOVERY_CLOSED_TARGETS_LIMIT + 4}`,
      url: `https://example.test/${RECOVERY_CLOSED_TARGETS_LIMIT + 4}`,
      atMs: nowMs,
    });
    expect(
      findRecoveryClosedTarget(
        cdpUrl,
        `t-${RECOVERY_CLOSED_TARGETS_LIMIT + 4}`,
        nowMs + RECOVERY_CLOSED_TARGETS_TTL_MS,
      ),
    ).toBeNull();
    expect(findRecoveryClosedTarget(freshCdpUrl(), "t-24", nowMs)).toBeNull();
  });
});
