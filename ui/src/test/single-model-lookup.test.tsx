/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { useSingleModelLookup } from "@/monitors/hooks";

afterEach(cleanup);

describe("useSingleModelLookup", () => {
  it("reports current-key readiness without exposing the previous model", async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    let resolveSecond: ((value: unknown) => void) | undefined;
    const request = vi
      .fn()
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveFirst = resolve; }),
      )
      .mockImplementationOnce(
        () => new Promise((resolve) => { resolveSecond = resolve; }),
      );
    const gateway = {
      status: "connected",
      request,
      onStatus: () => () => {},
    } as unknown as GatewayClient;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <GatewayContext.Provider value={gateway}>{children}</GatewayContext.Provider>
    );

    const { result, rerender } = renderHook(
      ({ modelId }) => useSingleModelLookup("test-provider", modelId),
      { initialProps: { modelId: "reload-model-one" }, wrapper },
    );

    expect(result.current).toEqual({ model: null, settled: false });

    await act(async () => {
      resolveFirst?.({
        ok: true,
        payload: { model: { provider: "test-provider", id: "reload-model-one", name: "Model One" } },
      });
      await Promise.resolve();
    });
    expect(result.current.model?.name).toBe("Model One");
    expect(result.current.settled).toBe(true);

    rerender({ modelId: "reload-model-two" });
    expect(result.current).toEqual({ model: null, settled: false });

    await act(async () => {
      resolveSecond?.({
        ok: true,
        payload: { model: { provider: "test-provider", id: "reload-model-two", name: "Model Two" } },
      });
      await Promise.resolve();
    });
    expect(result.current.model?.name).toBe("Model Two");
    expect(result.current.settled).toBe(true);
  });
});
