import fs from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The upgrade notice over a fake gateway: the hello frame's `features` decide
 * whether it asks at all, the status RPC and the change event decide what it
 * shows, the start RPC's answer decides what it says next, and the close
 * button hides it for one version in this browser. Nothing here reloads.
 */

const mocks = vi.hoisted(() => {
  const eventSubs = new Map<string, Set<(payload: unknown) => void>>();
  const statusSubs = new Set<(status: string, error?: string) => void>();
  return {
    request: vi.fn(),
    features: { current: null as { methods: string[]; events: string[] } | null },
    eventSubs,
    statusSubs,
    gateway: {
      request: (...args: unknown[]) => mocks.request(...args),
      on(event: string, handler: (payload: unknown) => void) {
        let set = eventSubs.get(event);
        if (!set) {
          set = new Set();
          eventSubs.set(event, set);
        }
        set.add(handler);
        return () => set!.delete(handler);
      },
      onStatus(handler: (status: string, error?: string) => void) {
        statusSubs.add(handler);
        return () => statusSubs.delete(handler);
      },
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useFeatures: () => mocks.features.current,
}));

import { PlatformUpgradeNotice } from "@/components/platform/PlatformUpgradeNotice";
import { UPGRADE_NOTICE_DISMISSED_VERSION_KEY } from "@/components/platform/upgrade-notice-dismissal";

const AVAILABLE = {
  upgradeAvailable: true,
  current: { gateway: "0.3.300", ui: "0.3.300" },
  target: { name: "0.3.301", gateway: "0.3.301", ui: "0.3.301" },
  deadline: null,
  state: null,
  operationId: null,
};

const CURRENT = { ...AVAILABLE, upgradeAvailable: false, target: null };

function emit(event: string, payload: unknown) {
  act(() => {
    for (const handler of mocks.eventSubs.get(event) ?? []) handler(payload);
  });
}

function reconnect() {
  act(() => {
    for (const handler of mocks.statusSubs) handler("connected");
  });
}

function advertise(methods: string[]) {
  mocks.features.current = { methods, events: ["platform.upgrade.changed"] };
}

function answerStatus(status: unknown) {
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "platform.upgrade.status") {
      return { ok: true, payload: { configured: true, status, lastPolledAtMs: Date.now(), lastError: null } };
    }
    return { ok: false, error: { message: `unexpected ${method}` } };
  });
}

beforeEach(() => {
  window.localStorage.clear();
  mocks.request.mockReset();
  mocks.eventSubs.clear();
  mocks.statusSubs.clear();
  mocks.features.current = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PlatformUpgradeNotice", () => {
  it("renders nothing and asks nothing when the runtime does not advertise the method", () => {
    advertise(["status"]);
    const { container } = render(<PlatformUpgradeNotice />);
    expect(container).toBeEmptyDOMElement();
    expect(mocks.request).not.toHaveBeenCalled();

    mocks.features.current = null;
    const { container: second } = render(<PlatformUpgradeNotice />);
    expect(second).toBeEmptyDOMElement();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("renders nothing while the instance is current", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(CURRENT);
    const { container } = render(<PlatformUpgradeNotice />);
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("platform.upgrade.status"));
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the target version and the button when an upgrade is ready", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus({ ...AVAILABLE, deadline: "2026-10-20T10:00:00Z" });
    render(<PlatformUpgradeNotice />);
    const banner = await screen.findByRole("status");
    expect(banner.textContent).toContain("0.3.301");
    expect(banner.textContent).toContain("upgrades on its own by");
    expect(screen.getByRole("button", { name: /upgrade now/i })).toBeEnabled();
  });

  it("starts the upgrade and then says the instance will restart, without reloading", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(AVAILABLE);
    const href = window.location.href;
    render(<PlatformUpgradeNotice />);
    await screen.findByRole("button", { name: /upgrade now/i });

    mocks.request.mockImplementation(async (method: string) => {
      if (method === "platform.upgrade.start") return { ok: true, payload: { operationId: "op-1" } };
      return { ok: true, payload: { configured: true, status: AVAILABLE, lastPolledAtMs: 1, lastError: null } };
    });
    fireEvent.click(screen.getByRole("button", { name: /upgrade now/i }));

    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Upgrading to 0.3.301"));
    expect(screen.getByRole("status").textContent).toContain("will restart");
    expect(screen.queryByRole("button", { name: /upgrade now/i })).toBeNull();
    expect(mocks.request).toHaveBeenCalledWith("platform.upgrade.start");
    // The roll is the control plane's; the page never navigates or reloads itself.
    expect(window.location.href).toBe(href);
  });

  it("shows the control plane's refusal inline and keeps the button", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(AVAILABLE);
    render(<PlatformUpgradeNotice />);
    await screen.findByRole("button", { name: /upgrade now/i });

    mocks.request.mockImplementation(async (method: string) => {
      if (method === "platform.upgrade.start") {
        return {
          ok: false,
          payload: { error: "platform_upgrade_busy", reason: "busy", message: "Instance already has an active operation" },
        };
      }
      return { ok: true, payload: { configured: true, status: AVAILABLE, lastPolledAtMs: 1, lastError: null } };
    });
    fireEvent.click(screen.getByRole("button", { name: /upgrade now/i }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Instance already has an active operation"),
    );
    expect(screen.getByRole("button", { name: /upgrade now/i })).toBeEnabled();
  });

  it("shows a scope refusal from the frame's error object", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(AVAILABLE);
    render(<PlatformUpgradeNotice />);
    await screen.findByRole("button", { name: /upgrade now/i });

    mocks.request.mockImplementation(async (method: string) => {
      if (method === "platform.upgrade.start") return { ok: false, error: { message: "missing scope: operator.admin" } };
      return { ok: true, payload: { configured: true, status: AVAILABLE, lastPolledAtMs: 1, lastError: null } };
    });
    fireEvent.click(screen.getByRole("button", { name: /upgrade now/i }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("missing scope: operator.admin"));
  });

  it("follows the change event, and clears when the control plane says the instance is current", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(CURRENT);
    const { container } = render(<PlatformUpgradeNotice />);
    await waitFor(() => expect(mocks.request).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();

    emit("platform.upgrade.changed", { status: AVAILABLE });
    expect(screen.getByRole("status").textContent).toContain("0.3.301");

    emit("platform.upgrade.changed", { status: CURRENT });
    expect(container).toBeEmptyDOMElement();
  });

  it("asks again on reconnect, which is how the roll clears a queued upgrade", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(AVAILABLE);
    render(<PlatformUpgradeNotice />);
    await screen.findByRole("button", { name: /upgrade now/i });
    expect(mocks.request).toHaveBeenCalledTimes(1);

    answerStatus(CURRENT);
    reconnect();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("treats a malformed event payload as nothing known rather than an upgrade", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(AVAILABLE);
    const { container } = render(<PlatformUpgradeNotice />);
    await screen.findByRole("status");

    // Wrong shapes, a target with no name, flags that are strings rather than
    // booleans: each reads as nothing known, and only the fields the banner
    // draws are ever read.
    for (const hostile of [
      "a string",
      null,
      42,
      [],
      { status: "0.3.301" },
      { status: { upgradeAvailable: true } },
      { status: { upgradeAvailable: "true", target: { name: "0.3.301" } } },
      { status: { upgradeAvailable: true, target: { gateway: "0.3.301" }, deadline: 3 } },
    ]) {
      emit("platform.upgrade.changed", hostile);
      expect(container, JSON.stringify(hostile)).toBeEmptyDOMElement();
      emit("platform.upgrade.changed", { status: AVAILABLE });
      expect(screen.getByRole("status").textContent).toContain("0.3.301");
    }
  });

  it("ignores a deadline that is not a date rather than drawing an invalid one", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus({ ...AVAILABLE, deadline: "not a date" });
    render(<PlatformUpgradeNotice />);
    const banner = await screen.findByRole("status");
    expect(banner.textContent).not.toContain("upgrades on its own");
    expect(banner.textContent).not.toContain("Invalid Date");
  });

  it("renders the target name as text, never as markup", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus({ ...AVAILABLE, target: { ...AVAILABLE.target, name: "<img src=x onerror=alert(1)>" } });
    render(<PlatformUpgradeNotice />);
    const banner = await screen.findByRole("status");
    expect(banner.querySelector("img")).toBeNull();
    expect(banner.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("closes for that exact version, and stays closed after the page is opened again", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(AVAILABLE);
    const first = render(<PlatformUpgradeNotice />);
    await screen.findByRole("status");

    fireEvent.click(screen.getByRole("button", { name: "Hide this update notice" }));
    expect(first.container).toBeEmptyDOMElement();
    expect(window.localStorage.getItem(UPGRADE_NOTICE_DISMISSED_VERSION_KEY)).toBe("0.3.301");
    first.unmount();

    const second = render(<PlatformUpgradeNotice />);
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(2));
    expect(second.container).toBeEmptyDOMElement();
  });

  it("shows again when a newer version than the closed one becomes available", async () => {
    advertise(["platform.upgrade.status"]);
    window.localStorage.setItem(UPGRADE_NOTICE_DISMISSED_VERSION_KEY, "0.3.301");
    answerStatus(AVAILABLE);
    const { container } = render(<PlatformUpgradeNotice />);
    await waitFor(() => expect(mocks.request).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();

    const NEWER = { ...AVAILABLE, target: { name: "0.3.302", gateway: "0.3.302", ui: "0.3.302" } };
    emit("platform.upgrade.changed", { status: NEWER });
    expect(screen.getByRole("status").textContent).toContain("0.3.302");
    expect(screen.getByRole("button", { name: /upgrade now/i })).toBeEnabled();
  });

  it("still shows, and still closes for the visit, when storage throws", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    advertise(["platform.upgrade.status"]);
    answerStatus(AVAILABLE);
    const { container } = render(<PlatformUpgradeNotice />);
    expect((await screen.findByRole("status")).textContent).toContain("0.3.301");

    fireEvent.click(screen.getByRole("button", { name: "Hide this update notice" }));
    expect(container).toBeEmptyDOMElement();
  });
});

/**
 * Where it is mounted. The new-chat page needs the whole chat surface to
 * render, so the placement is read from the source: the notice sits in the
 * hero's column directly before the greeting's heading, and the shell no
 * longer draws it as a band over every page (operator, 2026-10-23). The real
 * layout is checked in a browser.
 */
describe("PlatformUpgradeNotice placement", () => {
  const UI_SRC = path.resolve(__dirname, "..");
  const source = (relative: string) => fs.readFileSync(path.join(UI_SRC, relative), "utf8");

  it("sits first in the landing's notice slot, above the 'How can <agent> help today?' heading", () => {
    const index = source("pages/Index.tsx");
    const slot = index.indexOf("<HomeNotices />");
    const heading = index.indexOf("<h1", slot);
    expect(slot).toBeGreaterThan(-1);
    expect(index.indexOf("<HomeNotices />", slot + 1)).toBe(-1);
    // Nothing between the slot and the heading.
    expect(index.slice(slot, heading).replace(/\s+/g, "")).toBe("<HomeNotices/>");
    expect(index.indexOf("help today?", heading)).toBeGreaterThan(heading);
    expect(index).not.toMatch(/<PlatformUpgradeNotice/);
    const slotSource = source("components/chat-home/notices/HomeNotices.tsx");
    expect(slotSource.indexOf("Notice: PlatformUpgradeNotice")).toBeGreaterThan(-1);
    expect(slotSource.indexOf("Notice: PlatformUpgradeNotice")).toBeLessThan(slotSource.indexOf("Notice: DecisionModelNotice"));
  });

  it("is not drawn as a band by the shell", () => {
    expect(source("components/Layout.tsx")).not.toMatch(/PlatformUpgrade/);
    expect(source("components/CompactLayout.tsx")).not.toMatch(/PlatformUpgrade/);
  });
});
