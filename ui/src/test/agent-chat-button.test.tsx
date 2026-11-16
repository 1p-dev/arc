/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  resetChat: vi.fn(),
}));

vi.mock("@/contexts/SessionContext", () => ({
  useSession: () => ({ resetChat: state.resetChat }),
}));

import { AgentChatButton } from "@/components/AgentChatButton";

function Location() {
  return <output aria-label="Location">{useLocation().pathname}</output>;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AgentChatButton", () => {
  it("opens a blank chat for an agent without requiring a stored session", () => {
    render(
      <MemoryRouter initialEntries={["/agents/eira"]}>
        <AgentChatButton agentId="eira" agentName="Eira" />
        <Location />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Chat with Eira" }));

    expect(state.resetChat).toHaveBeenCalledWith("eira");
    expect(screen.getByLabelText("Location")).toHaveTextContent("/chat/eira");
  });

  it("sits as a small badge on the avatar's bottom-right corner on the detail page", () => {
    render(
      <MemoryRouter>
        <AgentChatButton agentId="eira" agentName="Eira" />
      </MemoryRouter>,
    );

    const button = screen.getByRole("button", { name: "Chat with Eira" });
    expect(button).toHaveClass("absolute", "-bottom-1.5", "-right-1.5", "h-7", "w-7");
  });

  it("keeps the gallery action visible with a touch-sized target", () => {
    render(
      <MemoryRouter>
        <AgentChatButton agentId="eira" agentName="Eira" appearance="overlay" />
      </MemoryRouter>,
    );

    const button = screen.getByRole("button", { name: "Chat with Eira" });
    expect(button).toHaveClass("h-11", "w-11");
    expect(button).not.toHaveClass("opacity-0");
  });

  it("does not render a chat action for Engram", () => {
    render(
      <MemoryRouter>
        <AgentChatButton agentId="engram" agentName="Engram" />
      </MemoryRouter>,
    );

    expect(screen.queryByRole("button", { name: "Chat with Engram" })).not.toBeInTheDocument();
  });
});
