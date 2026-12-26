/** @vitest-environment jsdom */

/** What the new-chat picker asks the runtime per model: a few at a time, once each, and only for the rows in view. */
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Reply = { ok: boolean; payload?: unknown };

const state = vi.hoisted(() => ({ gateway: { status: "connected", request: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));
vi.mock("@/hooks/useModelEffortState", () => ({ useModelCatalogRevision: () => 0 }));

import { NO_MODEL, useHarnessAnswers } from "@/components/chat/model-picker/useHarnessAnswers";
import { useRowsOnScreen } from "@/components/chat/model-picker/useRowsOnScreen";

const RUNS: Reply = { ok: true, payload: { harnesses: [{ harness: "claude", eligible: true }] } };

let waiting: { params: Record<string, string>; answer: (reply: Reply) => void }[];

beforeEach(() => {
  waiting = [];
  state.gateway.request.mockReset();
  state.gateway.request.mockImplementation(
    (_method: string, params: Record<string, string>) =>
      new Promise<Reply>((resolve) => waiting.push({ params, answer: resolve })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useHarnessAnswers", () => {
  it("has at most four requests out, and sends the next one when an answer comes back", async () => {
    const wanted = Array.from({ length: 6 }, (_, i) => `openai/m${i}`);
    renderHook(() => useHarnessAnswers({ wanted }));
    expect(waiting.map((w) => w.params.entry)).toEqual(wanted.slice(0, 4));

    await act(async () => waiting[0].answer(RUNS));
    await waitFor(() => expect(waiting.map((w) => w.params.entry)).toEqual(wanted.slice(0, 5)));
  });

  it("keeps an answer when its model leaves the list and returns, and asks again for another pool", async () => {
    const { result, rerender } = renderHook((props: { wanted: string[]; poolId: string }) => useHarnessAnswers(props), {
      initialProps: { wanted: ["openai/m0"], poolId: "a" },
    });
    await act(async () => waiting[0].answer(RUNS));
    await waitFor(() => expect(result.current("openai/m0")?.ok).toBe(true));

    rerender({ wanted: [], poolId: "a" });
    rerender({ wanted: ["openai/m0"], poolId: "a" });
    expect(waiting).toHaveLength(1);

    rerender({ wanted: ["openai/m0"], poolId: "b" });
    expect(result.current("openai/m0")).toBeUndefined();
    expect(waiting.map((w) => w.params.poolId)).toEqual(["a", "b"]);
  });

  it("leaves the model out of the question for NO_MODEL, and reports a failed request as one", async () => {
    const { result } = renderHook(() => useHarnessAnswers({ wanted: [NO_MODEL], agentId: "main" }));
    expect(waiting[0].params).toEqual({ agentId: "main" });
    await act(async () => waiting[0].answer({ ok: false }));
    await waitFor(() => expect(result.current(NO_MODEL)).toEqual({ ok: false }));
    expect(waiting).toHaveLength(1);
  });
});

describe("useRowsOnScreen", () => {
  it("gives only the rows the list shows, and follows a scroll", () => {
    let report: (entries: { target: Element; isIntersecting: boolean }[]) => void = () => {};
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: typeof report) {
          report = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    let seen: readonly string[] = [];
    function List() {
      const ref = useRef<HTMLDivElement>(null);
      seen = useRowsOnScreen(ref, true);
      return (
        <div ref={ref}>
          <div data-model-row="openai/top" />
          <div data-model-row="openai/bottom" />
        </div>
      );
    }
    const { container } = render(<List />);
    const [top, bottom] = [...container.querySelectorAll("[data-model-row]")];
    expect(seen).toEqual([]);
    act(() => report([{ target: top, isIntersecting: true }, { target: bottom, isIntersecting: false }]));
    expect(seen).toEqual(["openai/top"]);
    act(() => report([{ target: top, isIntersecting: false }, { target: bottom, isIntersecting: true }]));
    expect(seen).toEqual(["openai/bottom"]);
  });
});
