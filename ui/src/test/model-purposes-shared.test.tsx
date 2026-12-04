/** @vitest-environment jsdom */

import { createElement, type ReactNode } from "react";
import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { PURPOSES_CONFIG_COALESCE_MS } from "@/gateway/modelPurposesShared";

/**
 * Thirteen surfaces read `models.purposes`. Mounted together they share one
 * request, a burst of config writes is one read, and nothing is read while no
 * reader is mounted (whole-scan audit row 14, 1 Dec 2026).
 */
function fakeGateway() {
  const handlers = new Map<string, Set<(payload: unknown) => void>>();
  let generation = 0;
  return {
    status: "connected",
    error: null,
    request: vi.fn(async (method: string) => {
      if (method !== "models.purposes") throw new Error(`unexpected ${method}`);
      generation += 1;
      return { ok: true, payload: { generation } };
    }),
    onStatus: vi.fn(() => () => undefined),
    on(event: string, handler: (payload: unknown) => void) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(handler);
      return () => handlers.get(event)?.delete(handler);
    },
    emit(event: string, payload: unknown = {}) {
      for (const handler of handlers.get(event) ?? []) handler(payload);
    },
    listeners(event: string) {
      return handlers.get(event)?.size ?? 0;
    },
  };
}

function Reader({ id }: { id: string }) {
  const { purposes } = useModelPurposes();
  const generation = (purposes as unknown as { generation?: number } | null)?.generation;
  return createElement("output", { "data-testid": id }, generation ?? "none");
}

function mount(gateway: ReturnType<typeof fakeGateway>, count: number) {
  const wrap = (children: ReactNode) => createElement(GatewayContext.Provider, { value: gateway as never }, children);
  return render(wrap(Array.from({ length: count }, (_, i) => createElement(Reader, { key: i, id: `r${i}` }))));
}

const calls = (gateway: ReturnType<typeof fakeGateway>) => gateway.request.mock.calls.length;

describe("the shared models.purposes copy", () => {
  it("serves thirteen readers mounted together with one request", async () => {
    const gateway = fakeGateway();
    const view = mount(gateway, 13);
    await waitFor(() => expect(view.getByTestId("r12")).toHaveTextContent("1"));
    expect(calls(gateway)).toBe(1);
    expect(view.getByTestId("r0")).toHaveTextContent("1");
    // One config subscription for all of them.
    expect(gateway.listeners("config.changed")).toBe(1);
  });

  it("folds a burst of config writes into one read, which every reader sees", async () => {
    const gateway = fakeGateway();
    const view = mount(gateway, 5);
    await waitFor(() => expect(view.getByTestId("r4")).toHaveTextContent("1"));

    act(() => {
      for (let i = 0; i < 25; i += 1) gateway.emit("config.changed", { reasons: ["models.providers.x"] });
    });
    await waitFor(() => expect(view.getByTestId("r0")).toHaveTextContent("2"), {
      timeout: PURPOSES_CONFIG_COALESCE_MS * 4,
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, PURPOSES_CONFIG_COALESCE_MS * 2)));
    expect(calls(gateway)).toBe(2);
    expect(view.getByTestId("r4")).toHaveTextContent("2");
  });

  it("reads nothing while no reader is mounted, and asks afresh when one mounts again", async () => {
    const gateway = fakeGateway();
    const first = mount(gateway, 2);
    await waitFor(() => expect(first.getByTestId("r1")).toHaveTextContent("1"));
    first.unmount();
    expect(gateway.listeners("config.changed")).toBe(0);

    gateway.emit("config.changed", {});
    await act(() => new Promise((resolve) => setTimeout(resolve, PURPOSES_CONFIG_COALESCE_MS * 2)));
    expect(calls(gateway)).toBe(1);

    const again = mount(gateway, 1);
    // The kept answer paints at once while the fresh one is asked for.
    expect(again.getByTestId("r0")).toHaveTextContent("1");
    await waitFor(() => expect(again.getByTestId("r0")).toHaveTextContent("2"));
    expect(calls(gateway)).toBe(2);
  });
});
