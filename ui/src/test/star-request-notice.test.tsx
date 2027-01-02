/** @vitest-environment jsdom */
import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StarRequestNotice } from "@/components/chat-home/notices/StarRequestNotice";
import { InboxSourcesContext, type InboxSourcesValue } from "@/components/inbox-unified/inbox-sources-context";
import { GatewayContext } from "@/gateway/store";
import { clearUiPrefsCache, patchCachedUiPrefs } from "@/gateway/uiPrefsCache";

const STAR_KEY = "home.starRequest";

class FakeGateway {
  status = "connected";
  error = null;
  snapshot: { starRequestEligible?: boolean } | null = { starRequestEligible: true };
  serverInfo = null;
  features = { methods: ["ui.prefs.get", "ui.prefs.set", "sessions.active"], events: ["ui.prefs.updated"] };
  prefs: Record<string, unknown> = { [STAR_KEY]: { done: 3 } };
  activeRuns: Array<{ sessionKey: string }> = [];
  deferActive = false;
  resolveActive: (() => void) | null = null;
  deferPrefs = false;
  resolvePrefs: (() => void) | null = null;
  private handlers = new Map<string, Set<(payload: unknown) => void>>();

  request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "ui.prefs.get") {
      if (this.deferPrefs) {
        await new Promise<void>((resolve) => {
          this.resolvePrefs = resolve;
        });
      }
      return { ok: true, payload: { prefs: { ...this.prefs } } };
    }
    if (method === "ui.prefs.set") {
      const patch = (params?.prefs as Record<string, unknown> | undefined) ?? {};
      Object.assign(this.prefs, patch);
      return { ok: true, payload: { prefs: { ...this.prefs } } };
    }
    if (method === "sessions.active") {
      if (this.deferActive) {
        await new Promise<void>((resolve) => {
          this.resolveActive = resolve;
        });
      }
      return { ok: true, payload: { runs: this.activeRuns } };
    }
    return { ok: true, payload: {} };
  });

  on(event: string, handler: (payload: unknown) => void) {
    const set = this.handlers.get(event) ?? new Set();
    set.add(handler);
    this.handlers.set(event, set);
    return () => {
      set.delete(handler);
    };
  }

  onStatus() {
    return () => undefined;
  }

  emit(event: string, payload: unknown) {
    for (const handler of this.handlers.get(event) ?? []) {
      handler(payload);
    }
  }
}

function renderNotice(
  gateway: FakeGateway,
  needsYouCount: number | null = 0,
  children: ReactNode = <StarRequestNotice />,
) {
  const inbox = { needsYouCount } as InboxSourcesValue;
  return render(
    <GatewayContext.Provider value={gateway as never}>
      <InboxSourcesContext.Provider value={inbox}>{children}</InboxSourcesContext.Provider>
    </GatewayContext.Provider>,
  );
}

let gw: FakeGateway;

beforeEach(() => {
  window.localStorage.clear();
  gw = new FakeGateway();
});

afterEach(() => {
  clearUiPrefsCache(gw as never);
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("StarRequestNotice", () => {
  it("sits last in HomeNotices after platform-upgrade and decision-model", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../components/chat-home/notices/HomeNotices.tsx"), "utf8");
    const upgradeIdx = src.indexOf("Notice: PlatformUpgradeNotice");
    const decisionIdx = src.indexOf("Notice: DecisionModelNotice");
    const starIdx = src.indexOf("Notice: StarRequestNotice");
    expect(upgradeIdx).toBeGreaterThan(-1);
    expect(decisionIdx).toBeGreaterThan(upgradeIdx);
    expect(starIdx).toBeGreaterThan(decisionIdx);
  });

  it("renders the exact copy when self-hosted first owner has three finished answers", async () => {
    renderNotice(gw);
    await waitFor(() => {
      expect(screen.getByText("Is Arc useful so far?")).toBeTruthy();
    });
    expect(screen.getByText("A star on GitHub helps more people find it.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Star on GitHub" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "No thanks" })).toBeTruthy();
    const closeBtn = screen.getByRole("button", { name: "Close" });
    expect(closeBtn.getAttribute("title")).toBe("Close");
  });

  it("stays hidden on hosted installs, non-owners, first visit after update, or fewer than three answers, without polling sessions.active", async () => {
    gw.snapshot = {};
    const hosted = renderNotice(gw);
    await act(async () => {
      await Promise.resolve();
    });
    expect(hosted.container).toBeEmptyDOMElement();
    expect(gw.request).not.toHaveBeenCalled();
    hosted.unmount();

    gw.snapshot = { starRequestEligible: true };
    gw.prefs = {};
    const firstVisit = renderNotice(gw);
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("ui.prefs.get", {});
    });
    expect(firstVisit.container).toBeEmptyDOMElement();
    expect(gw.request).not.toHaveBeenCalledWith("sessions.active", {});
    firstVisit.unmount();

    clearUiPrefsCache(gw as never);
    gw.request.mockClear();
    gw.prefs = { [STAR_KEY]: { done: 2 } };
    const twoDone = renderNotice(gw);
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("ui.prefs.get", {});
    });
    expect(twoDone.container).toBeEmptyDOMElement();
    expect(gw.request).not.toHaveBeenCalledWith("sessions.active", {});
  });

  it("stays hidden while an answer runs, while Inbox waits or is unknown", async () => {
    gw.activeRuns = [{ sessionKey: "agent:main:webchat:1" }];
    const running = renderNotice(gw);
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("sessions.active", {});
    });
    expect(running.container).toBeEmptyDOMElement();
    running.unmount();

    gw.request.mockClear();
    gw.activeRuns = [];
    gw.deferActive = true;
    const pendingCheck = renderNotice(gw);
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("sessions.active", {});
    });
    expect(pendingCheck.container).toBeEmptyDOMElement();
    await act(async () => {
      gw.resolveActive?.();
    });
    await waitFor(() => {
      expect(screen.getByText("Is Arc useful so far?")).toBeTruthy();
    });
    pendingCheck.unmount();

    gw.deferActive = false;
    gw.request.mockClear();
    const inboxWaiting = renderNotice(gw, 1);
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("ui.prefs.get", {});
    });
    expect(inboxWaiting.container).toBeEmptyDOMElement();
    expect(gw.request).not.toHaveBeenCalledWith("sessions.active", {});
    inboxWaiting.unmount();

    gw.request.mockClear();
    const inboxUnknown = renderNotice(gw, null);
    await waitFor(() => {
      expect(gw.request).toHaveBeenCalledWith("ui.prefs.get", {});
    });
    expect(inboxUnknown.container).toBeEmptyDOMElement();
    expect(gw.request).not.toHaveBeenCalledWith("sessions.active", {});
    inboxUnknown.unmount();
  });

  it("shows in a browser that has never stored anything", async () => {
    window.localStorage.clear();
    renderNotice(gw);
    await waitFor(() => {
      expect(screen.getByText("Is Arc useful so far?")).toBeTruthy();
    });
  });

  it("shows to somebody who never closed the old welcome window", async () => {
    // A browser in use, with nothing stored to say that window was ever closed.
    window.localStorage.clear();
    window.localStorage.setItem("aa-theme", "dark");
    expect(Object.keys(window.localStorage).some((key) => key.includes("announcement"))).toBe(false);
    renderNotice(gw);
    await waitFor(() => {
      expect(screen.getByText("Is Arc useful so far?")).toBeTruthy();
    });
  });

  it("opens https://github.com/1p-dev/arc in a new tab, writes only dismissed, shows the thank-you, and hides it after 5 seconds", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    renderNotice(gw);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Star on GitHub" })).toBeTruthy();
    });

    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Star on GitHub" }));

    expect(openSpy).toHaveBeenCalledWith("https://github.com/1p-dev/arc", "_blank", "noopener,noreferrer");
    expect(gw.request).toHaveBeenCalledWith("ui.prefs.set", { prefs: { [STAR_KEY]: { dismissed: true } } });
    expect(screen.getByText("Thank you! GitHub is open in a new tab.")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(4_999);
    });
    expect(screen.getByText("Thank you! GitHub is open in a new tab.")).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.queryByText("Thank you! GitHub is open in a new tab.")).toBeNull();
  });

  it("ends for good on No thanks or Close and closes another open tab via ui.prefs.updated", async () => {
    for (const label of ["No thanks", "Close"] as const) {
      clearUiPrefsCache(gw as never);
      gw.prefs = { [STAR_KEY]: { done: 3 } };
      gw.request.mockClear();

      const view = renderNotice(
        gw,
        0,
        <>
          <StarRequestNotice />
          <StarRequestNotice />
        </>,
      );
      await waitFor(() => {
        expect(screen.getAllByText("Is Arc useful so far?")).toHaveLength(2);
      });

      fireEvent.click(screen.getAllByRole("button", { name: label })[0]);
      expect(gw.request).toHaveBeenCalledWith("ui.prefs.set", { prefs: { [STAR_KEY]: { dismissed: true } } });
      expect(gw.prefs[STAR_KEY]).toEqual({ dismissed: true });

      act(() => {
        gw.emit("ui.prefs.updated", { prefs: { [STAR_KEY]: { dismissed: true } } });
      });
      expect(screen.queryByText("Is Arc useful so far?")).toBeNull();
      view.unmount();

      gw.request.mockClear();
      const reopened = renderNotice(gw);
      await act(async () => {
        await Promise.resolve();
      });
      expect(reopened.container).toBeEmptyDOMElement();
      expect(gw.request).not.toHaveBeenCalledWith("sessions.active", {});
      reopened.unmount();
    }
  });

  it("waits for ui.prefs.get instead of flashing from a stale cached done count after dismissal in another tab", async () => {
    patchCachedUiPrefs(gw as never, { [STAR_KEY]: { done: 3 } });
    gw.prefs = { [STAR_KEY]: { dismissed: true } };
    gw.deferPrefs = true;

    const view = renderNotice(gw);
    await act(async () => {
      await Promise.resolve();
    });
    expect(gw.request).toHaveBeenCalledWith("ui.prefs.get", {});
    expect(gw.request).not.toHaveBeenCalledWith("sessions.active", {});
    expect(view.container).toBeEmptyDOMElement();

    await act(async () => {
      gw.resolvePrefs?.();
    });
    expect(view.container).toBeEmptyDOMElement();
    expect(gw.request).not.toHaveBeenCalledWith("sessions.active", {});
  });
});
