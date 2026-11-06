/** @vitest-environment jsdom */

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ChatPageLoadingState,
  OpenedChatLoadingState,
  OPENED_CHAT_LOADER_DELAY_MS,
} from "@/components/chat/OpenedChatLoadingState";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("opened chat loading state", () => {
  it("reserves the new-chat skeleton for a new-chat route", () => {
    render(<ChatPageLoadingState openedChat={false} />);

    expect(screen.getByRole("status", { name: "Loading new chat" })).toBeInTheDocument();
    expect(screen.queryByRole("status", { name: "Loading chat" })).not.toBeInTheDocument();
  });

  it("waits one second before showing the large Player One loader", () => {
    const startedAt = Date.now();
    const { container } = render(
      <ChatPageLoadingState openedChat startedAt={startedAt} />,
    );

    expect(container.querySelector("[data-opened-chat-loading]")).toHaveAttribute(
      "data-loader-visible",
      "false",
    );
    expect(container.querySelector(".player-one-loader")).toBeInTheDocument();
    expect(container.querySelector("[data-opened-chat-loader-visual]")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    expect(screen.queryByRole("status", { name: "Loading chat" })).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(OPENED_CHAT_LOADER_DELAY_MS - 1));
    expect(screen.queryByRole("status", { name: "Loading chat" })).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    const loader = screen.getByRole("status", { name: "Loading chat" });
    expect(loader).toBeInTheDocument();
    expect(loader).toHaveStyle({ "--eh": "clamp(3.5rem, 11vw, 6rem)" });
    expect(container.querySelector("[data-opened-chat-loader-visual]")).not.toHaveAttribute(
      "aria-hidden",
    );
  });

  it("preserves elapsed delay when the route fallback hands off to the thread", () => {
    const startedAt = Date.now();
    const route = render(
      <ChatPageLoadingState openedChat startedAt={startedAt} />,
    );

    act(() => vi.advanceTimersByTime(700));
    route.unmount();
    render(<OpenedChatLoadingState overlay startedAt={startedAt} />);

    act(() => vi.advanceTimersByTime(299));
    expect(screen.queryByRole("status", { name: "Loading chat" })).not.toBeInTheDocument();

    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("status", { name: "Loading chat" })).toBeInTheDocument();
  });

  // The operator's "container behind the chat-input" (private-repo/1p/plans/ui-shell/, 2026-10-12): an opaque overlay over the
  // transcript hid the page's wash there and left it showing only in the composer's row, a strip behind the input.
  it("paints no fill of its own as the overlay, and the page tone as the route's fallback", () => {
    const { container, unmount } = render(<OpenedChatLoadingState overlay />);
    const overlay = container.querySelector("[data-opened-chat-loading]")!;
    expect(overlay).toHaveClass("absolute", "inset-0", "z-[50]");
    expect(overlay.className).not.toMatch(/(^|\s)bg-/);
    unmount();

    const route = render(<OpenedChatLoadingState />).container.querySelector("[data-opened-chat-loading]")!;
    expect(route).toHaveClass("bg-background");
  });

  it("is matched by Thread hiding the transcript's viewport until the thread is revealed", () => {
    const thread = readFileSync(path.resolve(__dirname, "../components/assistant-ui/thread/Thread.tsx"), "utf8");
    expect(thread).toContain('openedChatPending && "invisible",');
    expect(thread).toMatch(/<OpenedChatLoadingState\s+overlay/);
  });

  // The operator, 2026-10-13: every chat moved down 4px as it appeared. The overlay's clearance from the composer's
  // halo was a margin under the whole transcript region, dropped at the reveal, so the viewport grew 4px in the
  // reveal frame and the browser clamped its scrollTop by 4. The clearance is the overlay's own inset now, and
  // nothing that lays out the region depends on the loading state.
  it("keeps the transcript region one height from the first frame to the reveal", () => {
    const thread = readFileSync(path.resolve(__dirname, "../components/assistant-ui/thread/Thread.tsx"), "utf8");
    const region = thread.slice(thread.indexOf("data-chat-transcript-region"), thread.indexOf("{openedChatPending && ("));
    expect(region).not.toContain("openedChatPending");
    expect(thread).toMatch(/\{openedChatPending && \([\s\S]{0,700}?<div className="absolute inset-x-0 top-0 bottom-1 z-\[50\]">\s*<OpenedChatLoadingState/);
  });

  it("gives the transcript's viewport no transition, so a change of layout is instant (private-repo/1p/plans/panels/ B7)", () => {
    // Animated, its padding swept the content width across the outboard-avatar
    // threshold after a tabs toggle, and a cold load could reveal mid-sweep.
    const thread = readFileSync(path.resolve(__dirname, "../components/assistant-ui/thread/Thread.tsx"), "utf8");
    const viewport = thread.slice(thread.indexOf("<ThreadPrimitive.Viewport"), thread.indexOf("[overflow-anchor:none]") + 40);
    expect(viewport).toContain('"flex min-h-0 flex-col [overflow-anchor:none]"');
    expect(viewport).not.toMatch(/transition-(all|\[padding)/);
  });
});
