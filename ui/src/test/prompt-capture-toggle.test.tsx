/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The Prompt capture switch on Admin > Installation > Runtime.
 *
 * `diagnostics.promptCapture` (#730) is off by default and expensive to leave
 * on, so the control is a DEBUG one: it exists only while Advanced is on, it
 * reads and writes the instance config through the ordinary owner-only path
 * (`config.get` for the value and the hash, `config.patch` for the write, no
 * new persistence), and the surfaces it gates follow it without a reload.
 *
 * Hiding the control is not switching the feature off: with Advanced off this
 * component renders nothing and writes nothing, so an operator who turned
 * capture on and then turned Advanced off still has capture on.
 */

vi.stubGlobal(
  "ResizeObserver",
  class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const state = vi.hoisted(() => ({
  config: {} as Record<string, unknown>,
  request: vi.fn(),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

const gateway = {
  status: "connected" as const,
  error: null,
  request: state.request,
  on: vi.fn((event: string, listener: (payload: unknown) => void) => {
    const listeners = state.listeners.get(event) ?? new Set();
    listeners.add(listener);
    state.listeners.set(event, listeners);
    return () => listeners.delete(listener);
  }),
};

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("sonner", () => ({
  toast: { error: state.toastError, success: state.toastSuccess },
}));

import { DevModeProvider } from "@/contexts/DevModeContext";
import { PromptCaptureToggle } from "@/components/settings/PromptCaptureToggle";
import {
  clearPromptCaptureCache,
  usePromptCaptureEnabled,
} from "@/hooks/usePromptCaptureEnabled";

/** Stands in for the sidebar, the route table and the admin overview, which
 *  read the same gate on the same page. */
function GatedSurface() {
  const { enabled } = usePromptCaptureEnabled();
  return <div data-testid="surface">{enabled ? "Observe" : "hidden"}</div>;
}

function setAdvanced(on: boolean): void {
  document.cookie = `aa-dev-mode=${on ? "1" : "0"}; path=/`;
}

function renderToggle(extra?: React.ReactNode) {
  return render(
    <DevModeProvider>
      <PromptCaptureToggle />
      {extra}
    </DevModeProvider>,
  );
}

function captureSwitch(): HTMLElement | null {
  return screen.queryByRole("switch", { name: "Prompt capture" });
}

beforeEach(() => {
  state.listeners.clear();
  gateway.on.mockClear();
  state.toastError.mockClear();
  state.toastSuccess.mockClear();
  clearPromptCaptureCache();
  setAdvanced(true);
  state.config = { hash: "config-hash-1", config: { diagnostics: { promptCapture: false } } };
  state.request.mockReset().mockImplementation(async (method: string) => {
    if (method === "observe.enabled") {
      const cfg = state.config.config as { diagnostics?: { promptCapture?: boolean } } | undefined;
      return { ok: true, payload: { enabled: cfg?.diagnostics?.promptCapture === true } };
    }
    if (method === "config.get") return { ok: true, payload: state.config };
    if (method === "config.patch") return { ok: true, payload: { ok: true } };
    return { ok: false, error: { message: `Unexpected method: ${method}` } };
  });
});

afterEach(() => {
  cleanup();
  setAdvanced(false);
});

describe("the Prompt capture toggle", () => {
  it("is absent while Advanced is off, and asks the runtime nothing", async () => {
    setAdvanced(false);
    renderToggle();
    expect(captureSwitch()).toBeNull();
    // The config value is UNTOUCHED: hiding the control writes nothing.
    expect(state.request).not.toHaveBeenCalledWith("config.patch", expect.anything());

    // CONTROL: the same render with Advanced on has the switch, so the absence
    // above is the gate and not a component that never renders.
    cleanup();
    setAdvanced(true);
    renderToggle();
    expect(await screen.findByRole("switch", { name: "Prompt capture" })).toBeInTheDocument();
  });

  it("shows the value the instance config holds", async () => {
    state.config = { hash: "config-hash-1", config: { diagnostics: { promptCapture: true } } };
    renderToggle();
    await waitFor(() => expect(captureSwitch()).toHaveAttribute("aria-checked", "true"));
    expect(state.request).toHaveBeenCalledWith("observe.enabled", {});
  });

  it("writes through config.patch, pinned to the hash it just read", async () => {
    renderToggle();
    const toggle = await screen.findByRole("switch", { name: "Prompt capture" });
    await waitFor(() => expect(toggle).not.toBeDisabled());
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("config.patch", {
        raw: JSON.stringify({ diagnostics: { promptCapture: true } }),
        acknowledged_skills_loaded: true,
        baseHash: "config-hash-1",
      }),
    );
    expect(state.toastSuccess).toHaveBeenCalled();
  });

  it("turns it off again through the same path", async () => {
    state.config = { hash: "config-hash-2", config: { diagnostics: { promptCapture: true } } };
    renderToggle();
    const toggle = await screen.findByRole("switch", { name: "Prompt capture" });
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("config.patch", {
        raw: JSON.stringify({ diagnostics: { promptCapture: false } }),
        acknowledged_skills_loaded: true,
        baseHash: "config-hash-2",
      }),
    );
  });

  it("brings the gated surfaces back without a page reload", async () => {
    renderToggle(<GatedSurface />);
    const toggle = await screen.findByRole("switch", { name: "Prompt capture" });
    await waitFor(() => expect(screen.getByTestId("surface")).toHaveTextContent("hidden"));

    fireEvent.click(toggle);

    // The Observe entry appears on this page, with no reload and no second
    // round trip for the value the writer already knows.
    await waitFor(() => expect(screen.getByTestId("surface")).toHaveTextContent("Observe"));
    await waitFor(() => expect(toggle).toHaveAttribute("aria-checked", "true"));
  });

  it("leaves the switch where it was when the runtime refuses the patch", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "observe.enabled") {
      const cfg = state.config.config as { diagnostics?: { promptCapture?: boolean } } | undefined;
      return { ok: true, payload: { enabled: cfg?.diagnostics?.promptCapture === true } };
    }
    if (method === "config.get") return { ok: true, payload: state.config };
      return { ok: false, error: { message: "config changed under you" } };
    });
    renderToggle(<GatedSurface />);
    const toggle = await screen.findByRole("switch", { name: "Prompt capture" });
    fireEvent.click(toggle);

    await waitFor(() =>
      expect(state.toastError).toHaveBeenCalledWith(
        expect.stringContaining("config changed under you"),
      ),
    );
    expect(toggle).toHaveAttribute("aria-checked", "false");
    expect(screen.getByTestId("surface")).toHaveTextContent("hidden");
  });
});
