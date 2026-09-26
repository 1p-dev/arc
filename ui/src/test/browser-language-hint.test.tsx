/** @vitest-environment jsdom */

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BrowserLanguageHint } from "@/components/BrowserLanguageHint";
import { GatewayContext } from "@/gateway/store";

/**
 * The browser's language reaches the gateway as a HINT, once per connection
 * (operator, 2026-09-26: while the card has no language, voice notes are
 * transcribed in the browser's). Never as a write to the operator's card.
 */

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function browserLanguages(tags: string[]) {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(tags);
  vi.spyOn(navigator, "language", "get").mockReturnValue(tags[0] ?? "");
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
      <BrowserLanguageHint />
    </GatewayContext.Provider>
  );
}

async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
}

describe("the browser's language hint", () => {
  it("is sent once on connect with the browser's first language, not again on a re-render", async () => {
    browserLanguages(["en-GB", "mt"]);
    const client = gateway("connected");
    const view = render(<Tree client={client} />);
    await settle();
    view.rerender(<Tree client={client} />);
    await settle();

    expect(client.request).toHaveBeenCalledTimes(1);
    expect(client.request).toHaveBeenCalledWith("contacts.operator.languageHint.set", { language: "en-GB" });
    // A hint only: nothing writes the card.
    expect(client.request).not.toHaveBeenCalledWith("contacts.update", expect.anything());
  });

  it("waits for the connection, and sends again after a reconnect", async () => {
    browserLanguages(["mt"]);
    const client = gateway("disconnected");
    render(<Tree client={client} />);
    await settle();
    expect(client.request).not.toHaveBeenCalled();

    act(() => client.setStatus("connected"));
    await settle();
    act(() => client.setStatus("disconnected"));
    act(() => client.setStatus("connected"));
    await settle();
    expect(client.request).toHaveBeenCalledTimes(2);
    expect(client.request).toHaveBeenLastCalledWith("contacts.operator.languageHint.set", { language: "mt" });
  });
});
