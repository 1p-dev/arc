/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Asking a shared agent's installation for its card again, from the page that
 * is about that agent.
 *
 * TWO ANSWERS, TWO MEANINGS, and the whole reason this has a test. A card that
 * arrived is what the other side is showing now. A card marked `fetched: false`
 * is the one this installation already had, kept on purpose because their box
 * was unreachable -- so the button must not report that as a failure, and it
 * must not blank a name the operator approved.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request },
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    rosterRefresh: vi.fn(async () => undefined),
  };
});

// The roster monitor, which owns `agents.list`. Doubled rather than started:
// what is pinned here is that the button asks it, not what it then fetches.
vi.mock("@/monitors/instances", () => ({
  agentsMonitor: { refresh: h.rosterRefresh },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("sonner", () => ({
  toast: { success: h.toastSuccess, error: h.toastError, message: vi.fn() },
}));

import { ImportedProfileRefresh } from "@/components/agents/ImportedProfileRefresh";

const LOCAL_ID = "a2a:peer_1:planner";

beforeEach(() => {
  h.request.mockReset();
  h.toastSuccess.mockReset();
  h.toastError.mockReset();
  h.rosterRefresh.mockReset();
  h.rosterRefresh.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function press() {
  render(<ImportedProfileRefresh localAgentId={LOCAL_ID} />);
  fireEvent.click(screen.getByRole("button", { name: /Refresh card/ }));
}

describe("refreshing a shared agent's card", () => {
  it("asks the runtime for this agent, and asks nothing else", async () => {
    h.request.mockResolvedValue({ ok: true, payload: { localAgentId: LOCAL_ID, card: { displayName: "Planner", fetched: true } } });
    press();

    await waitFor(() => expect(h.request).toHaveBeenCalled());
    expect(h.request.mock.calls[0]?.[0]).toBe("a2a.imported.refresh");
    expect(h.request.mock.calls[0]?.[1]).toEqual({ localAgentId: LOCAL_ID });
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it("names what the other side is calling it now", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: { localAgentId: LOCAL_ID, card: { displayName: "Rae Dalton", fetched: true } },
    });
    press();

    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalled());
    expect(String(h.toastSuccess.mock.calls[0]?.[0])).toContain("Rae Dalton");
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("does not report an unreachable installation as a failure", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: { localAgentId: LOCAL_ID, card: { displayName: "Planner", fetched: false } },
    });
    press();

    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalled());
    // Said as a fact about right now, and never as an error: the card on screen
    // is still the one the operator approved.
    expect(String(h.toastSuccess.mock.calls[0]?.[0])).toMatch(/Could not reach/);
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("shows the runtime's refusal in the runtime's own words", async () => {
    // Not English on purpose: the button renders what it is given rather than
    // recognising a phrase and substituting copy of its own.
    const refusal = "Denne agenten kommer ikke fra en annen installasjon.";
    h.request.mockResolvedValue({ ok: false, error: { code: "invalid_request", message: refusal } });
    press();

    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(refusal));
    expect(h.toastSuccess).not.toHaveBeenCalled();
  });

  it("reads the roster again once the refresh has landed, because the face lives there", async () => {
    // A changed picture is a new file under the same key, and the only thing
    // that tells a browser so is the `?v=` stamp on the roster row's avatar
    // path. The runtime announces a roster change only when the NAME changed,
    // so without this a new picture stayed behind the old, immutable address.
    const order: string[] = [];
    h.request.mockImplementation(async () => {
      order.push("refresh");
      return { ok: true, payload: { localAgentId: LOCAL_ID, card: { displayName: "Planner", fetched: true } } };
    });
    h.rosterRefresh.mockImplementation(async () => {
      order.push("roster");
    });
    const onRefreshed = vi.fn(() => order.push("told"));
    render(<ImportedProfileRefresh localAgentId={LOCAL_ID} onRefreshed={onRefreshed} />);
    fireEvent.click(screen.getByRole("button", { name: /Refresh card/ }));

    await waitFor(() => expect(onRefreshed).toHaveBeenCalled());
    // The roster is current BEFORE the surface is told, so a list that redraws
    // on that call already has the new stamp to draw with.
    expect(order).toEqual(["refresh", "roster", "told"]);
  });

  it("does not read the roster for a refresh the runtime refused", async () => {
    h.request.mockResolvedValue({ ok: false, error: { code: "invalid_request", message: "no" } });
    press();

    await waitFor(() => expect(h.toastError).toHaveBeenCalled());
    expect(h.rosterRefresh).not.toHaveBeenCalled();
  });

  it("does not turn a refresh that landed into a failure because the roster read failed", async () => {
    h.request.mockResolvedValue({
      ok: true,
      payload: { localAgentId: LOCAL_ID, card: { displayName: "Planner", fetched: true } },
    });
    h.rosterRefresh.mockRejectedValue(new Error("agents.list failed"));
    press();

    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalled());
    expect(h.toastError).not.toHaveBeenCalled();
  });

  it("cannot be pressed twice while one is in flight", async () => {
    let release: (value: unknown) => void = () => {};
    h.request.mockReturnValue(new Promise((resolve) => (release = resolve)));
    render(<ImportedProfileRefresh localAgentId={LOCAL_ID} />);
    const button = screen.getByRole("button", { name: /Refresh card/ });

    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    fireEvent.click(button);
    expect(h.request).toHaveBeenCalledTimes(1);

    release({ ok: true, payload: { localAgentId: LOCAL_ID, card: { displayName: "Planner", fetched: true } } });
    await waitFor(() => expect(button).not.toBeDisabled());
  });
});
