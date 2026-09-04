/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The calls table on its own: the table semantics, the words in each cell,
 * and the three ways the next page is asked for (the sentinel scrolling into
 * view, the post-render geometry check on a short page, the Load more button).
 */

const state = vi.hoisted(() => ({
  intersectionCallback: null as IntersectionObserverCallback | null,
}));

import { PhoneCallsTable } from "@/components/phone-lines/PhoneCallsTable";
import type { PhoneCallSummary } from "@/lib/phone-lines";

const NOW = new Date(2026, 8, 4, 14, 30, 0);

function call(index: number, overrides: Partial<PhoneCallSummary> = {}): PhoneCallSummary {
  return {
    id: `call_${index}`,
    lineId: "line_aaaaaaaaaaaa",
    lineName: "Front desk",
    direction: "inbound",
    from: `+4477009000${String(index).padStart(2, "0")}`,
    to: "+442079460000",
    startedAt: NOW.getTime() - (index + 1) * 3_600_000,
    durationMs: 60_000 * (index + 1),
    outcome: "caller-hung-up",
    sessionKey: `agent:main:telephony:line_aaaaaaaaaaaa:direct:+4477009000${String(index).padStart(2, "0")}`,
    live: false,
    ...overrides,
  };
}

function renderTable(props: Partial<Parameters<typeof PhoneCallsTable>[0]> = {}) {
  const onLoadMore = vi.fn();
  const onHangUp = vi.fn();
  const utils = render(
    <MemoryRouter>
      <PhoneCallsTable
        calls={props.calls ?? []}
        hasMore={props.hasMore ?? false}
        loadingMore={props.loadingMore ?? false}
        onLoadMore={props.onLoadMore ?? onLoadMore}
        now={NOW}
        hangingUp={props.hangingUp ?? new Set()}
        onHangUp={props.onHangUp ?? onHangUp}
      />
    </MemoryRouter>,
  );
  return { ...utils, onLoadMore, onHangUp };
}

beforeEach(() => {
  state.intersectionCallback = null;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        state.intersectionCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
      root = null;
      rootMargin = "0px";
      thresholds = [0];
    },
  );
  // The geometry check runs in a frame; make it synchronous so a test can
  // tell "asked by itself" from "asked on the button".
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PhoneCallsTable", () => {
  it("is a table with the five columns and one row per call, in the ended card's words", () => {
    renderTable({ calls: [call(0), call(1), call(2)] });
    const table = screen.getByRole("table", { name: "Recent calls" });
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(within(rows[0]).getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual([
      "When",
      "Call",
      "Length",
      "Outcome",
      "Actions",
    ]);
    expect(within(rows[1]).getAllByRole("cell")).toHaveLength(5);
    expect(rows[1]).toHaveTextContent("The caller hung up");
    expect(within(rows[1]).getByText("1:00")).toBeInTheDocument();
    expect(within(rows[1]).getByText("Today 13:30")).toBeInTheDocument();
    expect(rows[1]).toHaveTextContent("via Front desk");
    expect(screen.getByRole("status")).toHaveTextContent("3 calls shown.");
    expect(screen.queryByRole("button", { name: "Load more calls" })).not.toBeInTheDocument();
  });

  it("asks for the next page by itself when a short page leaves the sentinel in view", () => {
    const { onLoadMore } = renderTable({ calls: [call(0)], hasMore: true });
    // jsdom lays nothing out, so the sentinel reads as on screen: the geometry check fires once.
    expect(onLoadMore).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("1 call shown, more available.");
  });

  it("asks again when the sentinel scrolls into view, and from the Load more button", () => {
    const { onLoadMore } = renderTable({ calls: [call(0)], hasMore: true });
    const before = onLoadMore.mock.calls.length;
    expect(state.intersectionCallback).not.toBeNull();
    act(() => {
      state.intersectionCallback?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    });
    expect(onLoadMore).toHaveBeenCalledTimes(before + 1);
    fireEvent.click(screen.getByRole("button", { name: "Load more calls" }));
    expect(onLoadMore).toHaveBeenCalledTimes(before + 2);
  });

  it("asks for nothing while a page is out, and says it is loading", () => {
    const { onLoadMore } = renderTable({ calls: [call(0)], hasMore: true, loadingMore: true });
    expect(onLoadMore).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Loading…" })).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Loading more calls.");
  });

  it("gives the live row its badge, a ticking length and a Hang up that names the call", () => {
    const live = call(0, {
      id: "call_live",
      startedAt: NOW.getTime() - 95_000,
      durationMs: undefined,
      outcome: undefined,
      live: true,
    });
    const { onHangUp } = renderTable({ calls: [live, call(1)] });
    const rows = within(screen.getByRole("table")).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveAttribute("data-live");
    expect(within(rows[0]).getByText("Live")).toBeInTheDocument();
    expect(within(rows[0]).getByText("1:35")).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent("In progress");
    fireEvent.click(within(rows[0]).getByRole("button", { name: /hang up.*\+447700900000/i }));
    expect(onHangUp).toHaveBeenCalledWith(live);
    expect(within(rows[1]).queryByRole("button", { name: /hang up/i })).not.toBeInTheDocument();
    expect(within(rows[1]).getByRole("link", { name: /open chat.*\+447700900001/i })).toHaveAttribute(
      "href",
      "/chat/agent/main/telephony/line_aaaaaaaaaaaa/direct/%2B447700900001",
    );
  });

  it("keeps the Hang up down while its request is out", () => {
    const live = call(0, { id: "call_live", durationMs: undefined, outcome: undefined, live: true });
    renderTable({ calls: [live], hangingUp: new Set(["call_live"]) });
    expect(screen.getByRole("button", { name: /hanging up/i })).toBeDisabled();
  });

  it("shows an open row the registry has let go of as not ended, with no length", () => {
    const open = call(0, { id: "call_open", durationMs: undefined, outcome: undefined, live: false });
    renderTable({ calls: [open] });
    const row = within(screen.getByRole("table")).getAllByRole("row")[1];
    expect(row).toHaveTextContent("Not ended yet");
    expect(within(row).getByText("—")).toBeInTheDocument();
    expect(within(row).queryByRole("button", { name: /hang up/i })).not.toBeInTheDocument();
  });
});
