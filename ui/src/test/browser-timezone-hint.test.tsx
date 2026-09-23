/** @vitest-environment jsdom */

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BrowserTimezoneHint } from "@/components/BrowserTimezoneHint";
import { GatewayContext } from "@/gateway/store";

/**
 * The browser's timezone reaches the gateway as a HINT, once per connection
 * (operator, 2026-09-23: "if the ui is suplying it in some way we should use
 * that as a hint? because the system timezone is cloud hosted usually"). Not
 * on every render, and never as a write to the operator's card.
 */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function browserZone(zone: string) {
  const real = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...real.call(this), timeZone: zone };
  });
}

function gateway(initial: "connected" | "disconnected") {
  let listener: ((status: string, error?: string) => void) | null = null;
  const client = {
    status: initial,
    error: null,
    request: vi.fn(() => Promise.resolve({ ok: true, payload: {} })),
    onStatus: (fn: (status: string, error?: string) => void) => {
      listener = fn;
      return () => { listener = null; };
    },
    setStatus(status: "connected" | "disconnected") {
      client.status = status;
      listener?.(status);
    },
  };
  return client;
}

function Tree({ client }: { client: ReturnType<typeof gateway> }) {
  return (
    <GatewayContext.Provider value={client as never}>
      <BrowserTimezoneHint />
    </GatewayContext.Provider>
  );
}

async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe("the browser's timezone hint", () => {
  it("is sent once on connect with this browser's zone, not again on a re-render", async () => {
    browserZone("Europe/Malta");
    const client = gateway("connected");
    const view = render(<Tree client={client} />);
    await settle();
    view.rerender(<Tree client={client} />);
    view.rerender(<Tree client={client} />);
    await settle();

    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request).toHaveBeenCalledWith("contacts.operator.timezoneHint.set", { timezone: "Europe/Malta" });
    // A hint only: nothing writes the card.
    expect(client.request).not.toHaveBeenCalledWith("contacts.update", expect.anything());
  });

  it("waits for the connection, and sends again after a reconnect", async () => {
    browserZone("America/New_York");
    const client = gateway("disconnected");
    render(<Tree client={client} />);
    await settle();
    expect(client.request).not.toHaveBeenCalled();

    act(() => client.setStatus("connected"));
    await settle();
    expect(client.request).toHaveBeenCalledTimes(1);

    act(() => client.setStatus("disconnected"));
    act(() => client.setStatus("connected"));
    await settle();
    expect(client.request).toHaveBeenCalledTimes(2);
    expect(client.request).toHaveBeenLastCalledWith("contacts.operator.timezoneHint.set", { timezone: "America/New_York" });
  });

  it("sends another name for UTC as UTC", async () => {
    browserZone("Etc/UTC");
    const client = gateway("connected");
    render(<Tree client={client} />);
    await settle();
    expect(client.request).toHaveBeenCalledWith("contacts.operator.timezoneHint.set", { timezone: "UTC" });
  });
});
