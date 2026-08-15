import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  refresh: vi.fn(),
  resources: { current: null as unknown },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
}));

vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => mocks.resources.current,
}));

vi.mock("@/monitors/instances", () => ({
  systemResourcesMonitor: { refresh: mocks.refresh },
}));

import { SafeModeBanner } from "@/components/system-resources/SafeModeBanner";

function withSafeMode(safeMode: Record<string, unknown> | null) {
  mocks.resources.current = { data: safeMode ? { safeMode } : { safeMode: null } };
}

const LOCKED = {
  active: true,
  locked: true,
  cause: "breaker-locked",
  sinceMs: Date.UTC(2026, 6, 31, 6, 11),
  expiresAtMs: null,
  probableOomBootsInWindow: 3,
};

beforeEach(() => {
  mocks.request.mockReset();
  mocks.refresh.mockReset();
  mocks.resources.current = null;
});

describe("SafeModeBanner", () => {
  it("renders nothing while safe mode is inactive or unsupported", () => {
    withSafeMode(null);
    const { container } = render(<SafeModeBanner />);
    expect(container).toBeEmptyDOMElement();

    withSafeMode({ ...LOCKED, active: false });
    const { container: second } = render(<SafeModeBanner />);
    expect(second).toBeEmptyDOMElement();
  });

  it("words the breaker lock as held-until-cleared, with the lock date", () => {
    withSafeMode(LOCKED);
    render(<SafeModeBanner />);

    // The lock is the eleven-day trap: its copy must say the hold does NOT
    // clear itself, and date the lock so staleness is visible at a glance.
    expect(screen.getByRole("alert").textContent).toContain("until it is cleared");
    expect(screen.getByRole("alert").textContent).toContain("Locked since");
  });

  it("words a temporary hold as self-clearing", () => {
    withSafeMode({
      ...LOCKED,
      locked: false,
      cause: "probable-oom",
      expiresAtMs: Date.now() + 9 * 60_000,
    });
    render(<SafeModeBanner />);

    expect(screen.getByRole("alert").textContent).toContain("Clears automatically");
  });

  it("clears via the admin RPC and refreshes the shared monitor", async () => {
    withSafeMode(LOCKED);
    mocks.request.mockResolvedValue({
      ok: true,
      payload: { cleared: true, safeMode: { ...LOCKED, active: false, locked: false } },
    });
    render(<SafeModeBanner />);

    fireEvent.click(screen.getByRole("button", { name: /clear safe mode/i }));

    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(mocks.request).toHaveBeenCalledWith(
      "system.resources.safeMode.clear",
      expect.objectContaining({ by: expect.any(String) }),
    );
  });

  it("shows the RPC failure inline instead of failing silently", async () => {
    // The realistic failure is a scope refusal: a non-admin session must learn
    // WHY the button did nothing, or the invisible-hold trap returns.
    withSafeMode(LOCKED);
    mocks.request.mockResolvedValue({
      ok: false,
      error: { message: "missing scope: operator.admin" },
    });
    render(<SafeModeBanner />);

    fireEvent.click(screen.getByRole("button", { name: /clear safe mode/i }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("missing scope: operator.admin"),
    );
    expect(mocks.refresh).not.toHaveBeenCalled();
  });
});
