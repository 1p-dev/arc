/** @vitest-environment jsdom */

/**
 * "Agents can ask to use models outside routing" on Agent Models (Frank,
 * 2026-11-14): the switch draws the runtime's state from `routing.get`, writes
 * on and off through `routing.agentsMayAsk.set`, and shows the runtime's words
 * when it refuses (only the operator's own connection may turn it on).
 */

import { fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { AgentsMayAskSwitch } from "@/components/settings/AgentsMayAskSwitch";
import { useRoutingApi } from "@/gateway/routing";
import { GatewayContext } from "@/gateway/store";

const NAME = "Agents can ask to use models outside routing";

describe("the routing client", () => {
  const apiWith = (request: ReturnType<typeof vi.fn>) =>
    renderHook(() => useRoutingApi(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <GatewayContext.Provider value={{ request } as never}>{children}</GatewayContext.Provider>
      ),
    }).result.current;

  it("reads the switch from routing.get, and an answer without it as off", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: { table: {}, agentsMayAskOutsideRouting: true } })
      .mockResolvedValueOnce({ ok: true, payload: { table: {} } });
    const api = apiWith(request);
    await expect(api.getRouting()).resolves.toMatchObject({ agentsMayAskOutsideRouting: true });
    await expect(api.getRouting()).resolves.toMatchObject({ agentsMayAskOutsideRouting: false });
  });

  it("writes on and off through routing.agentsMayAsk.set, and throws the runtime's refusal", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, payload: { ok: true, agentsMayAskOutsideRouting: true, changed: true } })
      .mockResolvedValueOnce({ ok: true, payload: { ok: true, agentsMayAskOutsideRouting: false, changed: true } })
      .mockResolvedValueOnce({
        ok: false,
        error: { message: "Only the operator can let agents ask for models outside routing.", details: { reason: "operator_only" } },
      });
    const api = apiWith(request);
    await expect(api.setAgentsMayAsk(true)).resolves.toBe(true);
    expect(request).toHaveBeenLastCalledWith("routing.agentsMayAsk.set", { on: true });
    await expect(api.setAgentsMayAsk(false)).resolves.toBe(false);
    expect(request).toHaveBeenLastCalledWith("routing.agentsMayAsk.set", { on: false });
    await expect(api.setAgentsMayAsk(true)).rejects.toThrow("Only the operator can let agents ask for models outside routing.");
  });
});

describe("the switch on Agent Models", () => {
  it("draws the runtime's state, off and on, with the line that says what it costs", () => {
    const { rerender } = render(<AgentsMayAskSwitch on={false} onChange={vi.fn()} />);
    expect(screen.getByRole("switch", { name: NAME })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("switch", { name: NAME })).toHaveAccessibleDescription(/Those models bill per use\./);
    rerender(<AgentsMayAskSwitch on onChange={vi.fn()} />);
    expect(screen.getByRole("switch", { name: NAME })).toHaveAttribute("aria-checked", "true");
    // Not read yet: nothing to switch.
    rerender(<AgentsMayAskSwitch on={undefined} onChange={vi.fn()} />);
    expect(screen.getByRole("switch", { name: NAME })).toBeDisabled();
  });

  it("writes on, and off, without a billing dialog", async () => {
    const onChange = vi.fn(async (_on: boolean) => undefined);
    const { rerender } = render(<AgentsMayAskSwitch on={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch", { name: NAME }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(true));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    rerender(<AgentsMayAskSwitch on onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch", { name: NAME }));
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(false));
  });

  it("shows the runtime's words when it refuses, and the switch stays where the runtime has it", async () => {
    const onChange = vi.fn(async (_on: boolean) => {
      throw new Error("Only the operator can let agents ask for models outside routing.");
    });
    render(<AgentsMayAskSwitch on={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch", { name: NAME }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Only the operator can let agents ask for models outside routing.");
    expect(screen.getByRole("switch", { name: NAME })).toHaveAttribute("aria-checked", "false");
  });
});
