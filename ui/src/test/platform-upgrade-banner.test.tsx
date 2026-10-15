import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The banner over a fake gateway: the hello frame's `features` decide whether
 * it asks at all, the status RPC and the change event decide what it shows,
 * and the start RPC's answer decides what it says next. Nothing here reloads.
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

import { PlatformUpgradeBanner } from "@/components/platform/PlatformUpgradeBanner";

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
  mocks.request.mockReset();
  mocks.eventSubs.clear();
  mocks.statusSubs.clear();
  mocks.features.current = null;
});

describe("PlatformUpgradeBanner", () => {
  it("renders nothing and asks nothing when the runtime does not advertise the method", () => {
    advertise(["status"]);
    const { container } = render(<PlatformUpgradeBanner />);
    expect(container).toBeEmptyDOMElement();
    expect(mocks.request).not.toHaveBeenCalled();

    mocks.features.current = null;
    const { container: second } = render(<PlatformUpgradeBanner />);
    expect(second).toBeEmptyDOMElement();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("renders nothing while the instance is current", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(CURRENT);
    const { container } = render(<PlatformUpgradeBanner />);
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("platform.upgrade.status"));
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the target version and the button when an upgrade is ready", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus({ ...AVAILABLE, deadline: "2026-10-20T10:00:00Z" });
    render(<PlatformUpgradeBanner />);
    const banner = await screen.findByRole("status");
    expect(banner.textContent).toContain("0.3.301");
    expect(banner.textContent).toContain("upgrades on its own by");
    expect(screen.getByRole("button", { name: /upgrade now/i })).toBeEnabled();
  });

  it("starts the upgrade and then says the instance will restart, without reloading", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus(AVAILABLE);
    const href = window.location.href;
    render(<PlatformUpgradeBanner />);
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
    render(<PlatformUpgradeBanner />);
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
    render(<PlatformUpgradeBanner />);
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
    const { container } = render(<PlatformUpgradeBanner />);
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
    render(<PlatformUpgradeBanner />);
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
    const { container } = render(<PlatformUpgradeBanner />);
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
    render(<PlatformUpgradeBanner />);
    const banner = await screen.findByRole("status");
    expect(banner.textContent).not.toContain("upgrades on its own");
    expect(banner.textContent).not.toContain("Invalid Date");
  });

  it("renders the target name as text, never as markup", async () => {
    advertise(["platform.upgrade.status"]);
    answerStatus({ ...AVAILABLE, target: { ...AVAILABLE.target, name: "<img src=x onerror=alert(1)>" } });
    render(<PlatformUpgradeBanner />);
    const banner = await screen.findByRole("status");
    expect(banner.querySelector("img")).toBeNull();
    expect(banner.textContent).toContain("<img src=x onerror=alert(1)>");
  });

});
