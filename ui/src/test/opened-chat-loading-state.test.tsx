/** @vitest-environment jsdom */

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

  it("waits one second before showing the large Easy loader", () => {
    const startedAt = Date.now();
    const { container } = render(
      <ChatPageLoadingState openedChat startedAt={startedAt} />,
    );

    expect(container.querySelector("[data-opened-chat-loading]")).toHaveAttribute(
      "data-loader-visible",
      "false",
    );
    expect(container.querySelector(".easy-loader")).toBeInTheDocument();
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
});
