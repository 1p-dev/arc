/** @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useAlertAttention } from "@/hooks/use-alert-attention";

type HookProps = {
  activeAlertKeys: string[];
  ready: boolean;
  selected: boolean;
};

describe("useAlertAttention", () => {
  it("acknowledges a fresh alert when selected and stays still until the alert changes", () => {
    const { result, rerender } = renderHook(
      ({ activeAlertKeys, ready, selected }: HookProps) =>
        useAlertAttention(activeAlertKeys, { ready, selected }),
      {
        initialProps: { activeAlertKeys: [], ready: true, selected: false },
      },
    );

    rerender({ activeAlertKeys: ["provider:usage-red"], ready: true, selected: false });
    expect(result.current.shouldAnimate).toBe(true);

    rerender({ activeAlertKeys: ["provider:usage-red"], ready: true, selected: true });
    expect(result.current.shouldAnimate).toBe(false);

    rerender({ activeAlertKeys: ["provider:usage-red"], ready: true, selected: false });
    expect(result.current.shouldAnimate).toBe(false);

    rerender({ activeAlertKeys: ["provider:error"], ready: true, selected: false });
    expect(result.current.shouldAnimate).toBe(true);

    act(() => result.current.acknowledge());
    expect(result.current.shouldAnimate).toBe(false);
  });

  it("does not animate alerts that were already present at initial load", () => {
    const { result } = renderHook(() =>
      useAlertAttention(["provider:usage-red"], { ready: true, selected: false }),
    );

    expect(result.current.shouldAnimate).toBe(false);
  });
});
