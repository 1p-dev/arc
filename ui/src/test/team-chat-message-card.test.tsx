/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { TeamChatMessageCard } from "@/components/chat/TeamChatMessageCard";
import type { UiTeamChatRecord } from "@/lib/message-converter";

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    {
      id: "main",
      isDefault: true,
      identity: { name: "Eira", avatarUrl: "/eira.png" },
      sessions: { count: 1 },
    },
    {
      id: "yuna",
      isDefault: false,
      identity: { name: "Yuna", avatarUrl: "/yuna.png" },
      sessions: { count: 1 },
    },
  ],
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main" }),
}));

vi.mock("@/components/assistant-ui/thread/message-parts", () => ({
  MessageCopyButton: ({ text }: { text: string }) => (
    <button type="button" data-copy-text={text}>Copy</button>
  ),
  MessageOverflowMenu: () => <button type="button">More</button>,
  MessageTime: () => <span>Now</span>,
}));

vi.mock("@/components/assistant-ui/thread/smart-text", () => ({
  SmartText: ({ text }: { text: string }) => <span>{text}</span>,
}));

const outgoing: UiTeamChatRecord = {
  threadId: "thread-1",
  fromAgentId: "main",
  fromSessionKey: "agent:main:aa:source",
  toAgentId: "yuna",
  toSessionKey: "agent:yuna:subagent:target",
  deliveryMode: "wake",
  direction: "outgoing",
};

function RouteProbe() {
  return <output data-testid="current-route">{useLocation().pathname}</output>;
}

function renderCard(teamChat: UiTeamChatRecord, text: string) {
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <TeamChatMessageCard teamChat={teamChat} text={text} />
      <RouteProbe />
    </MemoryRouter>,
  );
}

describe("TeamChatMessageCard", () => {
  it("shows the sending agent leading to the destination agent on outgoing messages", () => {
    renderCard(outgoing, "Could you check the launch copy?");

    const sourceAvatar = screen.getByAltText("Eira");
    const destinationAvatar = screen.getByAltText("Yuna avatar");
    const messageBody = screen.getByText("Could you check the launch copy?");
    expect(sourceAvatar.getAttribute("src")).toBe("/eira.png");
    expect(destinationAvatar.getAttribute("src")).toBe("/yuna.png");
    expect(sourceAvatar).toHaveClass("h-8", "w-8");
    // The avatar is wrapped in an agent-page link; the button carries the
    // layout offset the bare img used to have.
    const sourceAvatarButton = sourceAvatar.closest("button");
    expect(sourceAvatarButton).toHaveClass("mt-3", "shrink-0");
    expect(destinationAvatar).toHaveClass("h-8", "w-8");
    expect(sourceAvatarButton?.nextElementSibling).toContainElement(destinationAvatar);
    expect(sourceAvatarButton?.nextElementSibling).toContainElement(messageBody);
    expect(screen.getByText("Eira").parentElement?.nextElementSibling).toContainElement(
      messageBody,
    );
    expect(messageBody.parentElement).toHaveClass("bg-muted/60");
    expect(screen.getByText("Eira")).toBeInTheDocument();
    expect(screen.getByText("to")).toHaveClass("sr-only");
    expect(screen.getByText("Yuna")).toBeInTheDocument();
    expect(screen.getByText("Could you check the launch copy?")).toBeInTheDocument();
  });

  it("opens the agent page from the outgoing target avatar", () => {
    renderCard(outgoing, "Could you check the launch copy?");

    // Both the avatar (aria-label) and the name (title) advertise the agent
    // page; pick the avatar button.
    const targetAvatarButton = screen
      .getAllByRole("button", { name: "Open Yuna's page" })
      .find((el) => el.getAttribute("aria-label") === "Open Yuna's page")!;
    expect(targetAvatarButton).toHaveClass("relative", "shrink-0");
    expect(targetAvatarButton.querySelector("span")).toHaveClass("absolute", "-inset-1.5");
    fireEvent.click(targetAvatarButton);
    expect(screen.getByTestId("current-route")).toHaveTextContent("/agents/yuna");
  });

  it("routes to the target session from the footer link", () => {
    renderCard(outgoing, "Could you check the launch copy?");

    fireEvent.click(screen.getByRole("button", { name: "to conversation" }));
    expect(screen.getByTestId("current-route")).toHaveTextContent(
      "/chat/agent/yuna/subagent/target",
    );
  });

  it("hides the model-facing prefix from the card and copy action", () => {
    renderCard(
      {
        ...outgoing,
        direction: "incoming",
        fromAgentId: "yuna",
        fromSessionKey: "agent:yuna:subagent:target",
        toAgentId: "main",
        toSessionKey: "agent:main:aa:source",
      },
      "[Team Chat Message]: Hi Eira — Yuna here.",
    );

    const sourceAvatar = screen.getByAltText("Yuna");
    const messageBody = screen.getByText("Hi Eira — Yuna here.");
    expect(screen.queryByText(/\[Team Chat Message\]/i)).not.toBeInTheDocument();
    expect(messageBody).toBeInTheDocument();
    expect(sourceAvatar).toHaveClass("h-8", "w-8");
    expect(sourceAvatar.closest("button")).toHaveClass("mt-3", "shrink-0");
    expect(sourceAvatar.closest("button")?.nextElementSibling).toContainElement(messageBody);
    expect(messageBody.parentElement).toHaveClass("bg-muted/60");
    expect(screen.getByRole("button", { name: "Copy" })).toHaveAttribute(
      "data-copy-text",
      "Hi Eira — Yuna here.",
    );
    expect(screen.getAllByRole("img")).toHaveLength(1);
  });
});
