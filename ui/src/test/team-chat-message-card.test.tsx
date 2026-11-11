/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import { TeamChatMessageCard } from "@/components/chat/TeamChatMessageCard";
import type { GatewayClient } from "@/gateway/client";
import { GatewayContext } from "@/gateway/store";
import { rememberSessions } from "@/hooks/useKnownSession";
import { useSessionTeam, type SessionTeamRow } from "@/hooks/useSessionTeam";
import { PERSON_AVATAR_URL } from "@/lib/agentAvatar";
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
      name: "Eira",
      identity: { avatarUrl: "/eira.png" },
      sessions: { count: 1 },
    },
    {
      id: "yuna",
      isDefault: false,
      name: "Yuna",
      identity: { avatarUrl: "/yuna.png" },
      sessions: { count: 1 },
    },
    // An agent imported from a paired instance. Its turns run there, which is
    // what `executionKind` says and what the badge reports.
    {
      id: "a2a:peer_1:planner",
      isDefault: false,
      name: "Planner",
      identity: { avatarUrl: "/planner.png" },
      sessions: { count: 1 },
      executionKind: "a2a",
    },
  ],
}));

// The team hook's event subscription wants the live stream; its request is what the last test is about.
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main" }),
}));

vi.mock("@/components/assistant-ui/thread/message-parts", () => ({
  MessageCopyButton: ({ text, className }: { text: string; className?: string }) => (
    <button type="button" data-copy-text={text} className={className}>Copy</button>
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

    const [desktopSourceAvatar, mobileSourceAvatar] = screen.getAllByAltText("Eira");
    const destinationAvatar = screen.getByAltText("Yuna avatar");
    const messageBody = screen.getByText("Could you check the launch copy?");
    expect(desktopSourceAvatar.getAttribute("src")).toBe("/eira.png");
    expect(mobileSourceAvatar.getAttribute("src")).toBe("/eira.png");
    expect(destinationAvatar.getAttribute("src")).toBe("/yuna.png");
    expect(desktopSourceAvatar).toHaveClass("h-8", "w-8");
    const desktopSourceAvatarButton = desktopSourceAvatar.closest("button");
    const mobileSourceAvatarButton = mobileSourceAvatar.closest("button");
    expect(desktopSourceAvatarButton).toHaveClass("hidden", "md:block", "mt-3", "-ml-11");
    expect(mobileSourceAvatarButton).toHaveClass("md:hidden");
    expect(destinationAvatar).toHaveClass("h-8", "w-8");
    expect(desktopSourceAvatarButton?.nextElementSibling).toContainElement(destinationAvatar);
    expect(desktopSourceAvatarButton?.nextElementSibling).toContainElement(messageBody);
    expect(mobileSourceAvatarButton?.parentElement?.parentElement).toContainElement(messageBody);
    expect(screen.getByText("Eira").closest("div")?.nextElementSibling).toContainElement(
      messageBody,
    );
    expect(messageBody.closest("[data-team-chat-body]")).toHaveClass("bg-[color-mix(in_srgb,hsl(var(--muted))_60%,hsl(var(--background)))]");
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

    const [desktopSourceAvatar, mobileSourceAvatar] = screen.getAllByAltText("Yuna");
    const messageBody = screen.getByText("Hi Eira — Yuna here.");
    expect(screen.queryByText(/\[Team Chat Message\]/i)).not.toBeInTheDocument();
    expect(messageBody).toBeInTheDocument();
    expect(desktopSourceAvatar).toHaveClass("h-8", "w-8");
    expect(desktopSourceAvatar.closest("button")).toHaveClass("hidden", "md:block", "mt-3", "-ml-11");
    expect(mobileSourceAvatar.closest("button")).toHaveClass("md:hidden");
    expect(desktopSourceAvatar.closest("button")?.nextElementSibling).toContainElement(messageBody);
    expect(mobileSourceAvatar.closest("button")?.parentElement?.parentElement).toContainElement(messageBody);
    expect(messageBody.closest("[data-team-chat-body]")).toHaveClass("bg-[color-mix(in_srgb,hsl(var(--muted))_60%,hsl(var(--background)))]");
    const copyButton = screen.getByRole("button", { name: "Copy" });
    expect(copyButton).toHaveAttribute(
      "data-copy-text",
      "Hi Eira — Yuna here.",
    );
    // On a solid fill of its own with a shadow, so the icon never merges with the words under it.
    expect(copyButton).toHaveClass("absolute", "right-2", "top-[10px]", "bg-card", "shadow-surface");
    expect(copyButton.className).not.toContain("bg-transparent");
    expect(copyButton.parentElement).toBe(messageBody.closest("[data-team-chat-body]"));
    expect(screen.getAllByRole("img")).toHaveLength(2);
  });
});

describe("TeamChatMessageCard and a sender on another instance", () => {
  // `fromAgentId` is always this instance's canonical id: a peer's spellings
  // never enter the local agent namespace. So the author block is the only
  // thing that can say a PERSON spoke, and the roster row is the only thing
  // that knows the agent runs elsewhere.
  const fromRemote: UiTeamChatRecord = {
    threadId: "thread-2",
    fromAgentId: "a2a:peer_1:planner",
    fromSessionKey: "agent:a2a:peer_1:planner:aa:remote",
    toAgentId: "main",
    toSessionKey: "agent:main:aa:source",
    deliveryMode: "wake",
    direction: "incoming",
  };

  it("renders a remote human under their own name, on the left, with no agent page", () => {
    renderCard(
      {
        ...fromRemote,
        remoteAuthor: { kind: "human", displayName: "Robin", peerId: "peer_1" },
      },
      "Morning -- can you look at the copy?",
    );

    // Their own name, not the imported agent's, and not the viewing operator's:
    // "you" is only ever the person reading the chat.
    expect(screen.getAllByAltText("Robin").length).toBeGreaterThan(0);
    expect(screen.getByText("Robin")).toBeInTheDocument();
    expect(screen.queryByText("Planner")).not.toBeInTheDocument();
    // A person has no page on this instance, so nothing offers one.
    expect(screen.queryByRole("button", { name: /Open Robin's page/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Open Planner's page/ })).not.toBeInTheDocument();
    // And "Shared with you" is a statement about an agent's controls; it says
    // nothing true about a human.
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
    // The words are in the card body -- the left-hand teammate presentation --
    // and not in an operator bubble.
    expect(screen.getByText("Morning -- can you look at the copy?").closest("[data-team-chat-body]")).toHaveClass(
      "bg-[color-mix(in_srgb,hsl(var(--muted))_60%,hsl(var(--background)))]",
    );
  });

  it("draws a remote person with no picture as the anonymous person, and a visitor too", () => {
    for (const kind of ["human", "visitor"] as const) {
      const { unmount } = renderCard(
        { ...fromRemote, remoteAuthor: { kind, displayName: "Robin", peerId: "peer_1" } },
        "Hello",
      );
      for (const image of screen.getAllByAltText("Robin")) {
        expect(image.getAttribute("src"), kind).toBe(PERSON_AVATAR_URL);
      }
      unmount();
    }
  });

  it("never puts a peer-supplied avatar URL in front of the browser", () => {
    renderCard(
      {
        ...fromRemote,
        remoteAuthor: {
          kind: "human",
          displayName: "Robin",
          peerId: "peer_1",
          avatarRef: "https://peer.example/robin.png",
        },
      },
      "Hello",
    );

    for (const image of screen.getAllByAltText("Robin")) {
      expect(image.getAttribute("src")).not.toContain("peer.example");
    }
  });

  it("renders a remote agent as the imported agent, badged", () => {
    renderCard(
      {
        ...fromRemote,
        remoteAuthor: { kind: "agent", displayName: "Planner", peerId: "peer_1" },
      },
      "Here is the draft.",
    );

    expect(screen.getByText("Planner")).toBeInTheDocument();
    expect(screen.getAllByAltText("Planner")[0].getAttribute("src")).toBe("/planner.png");
    expect(document.querySelector("[data-remote-agent-badge]")).not.toBeNull();
    // It is the operator's own imported agent, so its page still opens.
    expect(screen.getAllByRole("button", { name: /Open Planner's page/ }).length).toBeGreaterThan(0);
  });

  it("gives a message with no authorship the honest remote-agent attribution", () => {
    // An envelope this build cannot read degrades to no block at all. The
    // roster's execution kind still knows the sender runs elsewhere, so the
    // message is attributed to the remote agent rather than looking local.
    renderCard(fromRemote, "Here is the draft.");

    expect(screen.getByText("Planner")).toBeInTheDocument();
    expect(document.querySelector("[data-remote-agent-badge]")).not.toBeNull();
  });

  it("renders a peer's row with no thread record on the left, under the author", () => {
    // The conversational-input path: the peer's words are persisted with their
    // provenance before anything builds a thread record for them. The author
    // block rides the provenance, so the card has everything it needs.
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <TeamChatMessageCard
          remotePeer
          remoteAuthor={{ kind: "human", displayName: "Robin", peerId: "peer_1" }}
          text="Any chance you could look at this?"
        />
        <RouteProbe />
      </MemoryRouter>,
    );

    expect(screen.getByText("Robin")).toBeInTheDocument();
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
    expect(screen.getByText("Any chance you could look at this?").closest("[data-team-chat-body]")).toHaveClass(
      "bg-[color-mix(in_srgb,hsl(var(--muted))_60%,hsl(var(--background)))]",
    );
  });

  it("says nothing about a conversation it cannot link to (operator 2026-10-13)", () => {
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <TeamChatMessageCard
          remotePeer
          remoteAuthor={{ kind: "human", displayName: "Robin", peerId: "peer_1" }}
          text="No session behind this one."
          createdAt={new Date("2026-10-13T10:00:00Z")}
        />
      </MemoryRouter>,
    );
    expect(screen.queryByText(/(from|to) conversation/)).toBeNull();
    // And no dangling separator after the time.
    expect(document.body.textContent ?? "").not.toMatch(/·\s*$/);
  });

  it("names an unreadable author honestly, and never as the chat's own agent", () => {
    // The residual case: the runtime's conversion is total, so this is a stored
    // block that lost a field. Still remote, still not local, still not the
    // reader.
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <TeamChatMessageCard remotePeer text="A message with no attribution." />
        <RouteProbe />
      </MemoryRouter>,
    );

    expect(screen.getByText("Shared agent")).toBeInTheDocument();
    expect(screen.queryByText("Eira")).not.toBeInTheDocument();
    expect(document.querySelector("[data-remote-agent-badge]")).not.toBeNull();
  });

  it("leaves an ordinary local teammate message unbadged", () => {
    renderCard(
      {
        ...outgoing,
        direction: "incoming",
        fromAgentId: "yuna",
        fromSessionKey: "agent:yuna:subagent:target",
        toAgentId: "main",
        toSessionKey: "agent:main:aa:source",
      },
      "Local reply.",
    );

    expect(screen.getByText("Yuna")).toBeInTheDocument();
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
  });
});

describe("TeamChatMessageCard says which sessions a message is between", () => {
  // One agent on both sides, as in an arc: a manager session writing to one of its workers.
  const MANAGER = "agent:main:subagent:lead";
  const WORKER = "agent:main:subagent:w1";
  const between: UiTeamChatRecord = {
    ...outgoing,
    fromSessionKey: MANAGER,
    toAgentId: "main",
    toSessionKey: WORKER,
  };
  const session = (key: string, facts: Partial<SessionTeamRow>): SessionTeamRow => ({
    key,
    agentId: "main",
    childKeys: [],
    role: "child",
    depth: 1,
    rootKey: null,
    lastActiveAt: null,
    messageCount: 0,
    ...facts,
  });
  const manager = session(MANAGER, {
    displayName: "Running the guide team",
    label: "arc1-guide-lead",
    arcRole: "manager",
    arcTeam: "team-7c41",
    arcTeamsLed: ["team-a1b2"],
  });
  const FULL =
    "Finishes the T-fd7c check of the repair café outreach pack from the partial verdict a timed-out checker left.";

  /** The card in a chat whose team reads have returned these rows. */
  function renderBetween(rows: SessionTeamRow[], teamChat: UiTeamChatRecord = between) {
    const gw = {} as GatewayClient;
    rememberSessions(gw, rows);
    return render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <GatewayContext.Provider value={gw}>
          <TeamChatMessageCard teamChat={teamChat} text="Stop any running checker." />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
  }

  it("a manager and a worker show their roles beside their names", () => {
    const { container } = renderBetween([manager, session(WORKER, { arcRole: "worker", arcTeam: "team-a1b2" })]);
    expect([...container.querySelectorAll("[data-session-role]")].map((badge) => badge.textContent)).toEqual([
      "Manager",
      "Worker",
    ]);
  });

  it("a session with no role shows nothing extra, and a card between sessions nothing has described is as it was", () => {
    const titled = renderBetween([session(MANAGER, { displayName: "Planning the launch" })]);
    expect(titled.container.querySelector("[data-session-role]")).toBeNull();
    expect(screen.queryByText(/team-/)).toBeNull();
    titled.unmount();

    // Nothing has described these two: the header is the two names and the arrow, as before.
    const unknown = renderBetween([]);
    expect(unknown.container.querySelector("[data-session-role]")).toBeNull();
    expect(screen.getAllByText("Eira")[0]!.closest("div")?.textContent).toBe("EiratoEira");
  });

  it("the main chat, which only leads a team, is marked Main beside its name", () => {
    const { container } = renderBetween([
      session(MANAGER, { displayName: "Repair café launch pack", arcTeamsLed: ["team-7c41"] }),
      session(WORKER, { arcRole: "manager", arcTeam: "team-7c41", arcTeamsLed: ["team-a1b2"] }),
    ]);
    expect([...container.querySelectorAll("[data-session-role]")].map((badge) => badge.textContent)).toEqual([
      "Main",
      "Manager",
    ]);
  });

  it("a chat outside an arc has no pill: no role is not what makes a main chat", () => {
    // Titled, described and labelled, and in no team and leading none.
    const { container } = renderBetween([
      session(MANAGER, { displayName: "Planning the launch", description: FULL, label: "team-chat-main-9535a455" }),
      session(WORKER, { displayName: "Looking up the venue's address", arcTeamsLed: [] }),
    ]);
    expect(container.querySelector("[data-session-role]")).toBeNull();
    expect(screen.queryByText("Main")).toBeNull();
  });

  it("a title is shown as each side's short line", () => {
    renderBetween([manager, session(WORKER, { displayName: "Finishing the outreach pack check", arcRole: "worker" })]);
    expect(screen.getByText("Running the guide team")).toBeInTheDocument();
    expect(screen.getByText("Finishing the outreach pack check")).toBeInTheDocument();
    // A title with nothing more behind it is plain words, not a link to an empty popup.
    expect(screen.queryByRole("button", { name: "Finishing the outreach pack check" })).toBeNull();
  });

  it("a missing title falls back to a description link that opens the full text", () => {
    renderBetween([manager, session(WORKER, { description: FULL, arcRole: "worker", arcTeam: "team-a1b2" })]);
    const link = screen.getByRole("button", { name: FULL });
    expect(link).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(link);
    expect(link).toHaveAttribute("aria-expanded", "true");
    expect(within(screen.getByRole("dialog", { name: "About this session" })).getByText(FULL)).toBeInTheDocument();
  });

  it("a title with a description behind it opens the description, the label and the teams", () => {
    renderBetween([manager, session(WORKER, { displayName: "Finishing the outreach pack check", description: FULL })]);
    fireEvent.click(screen.getByRole("button", { name: "Running the guide team" }));
    expect(screen.getByRole("dialog").textContent).toContain("arc1-guide-lead · in team-7c41 · leads team-a1b2");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Finishing the outreach pack check" }));
    expect(within(screen.getByRole("dialog")).getByText(FULL)).toBeInTheDocument();
  });

  it("a speaker on another instance is not a session here, whatever its key says", () => {
    renderBetween([manager], {
      ...between,
      direction: "incoming",
      remoteAuthor: { kind: "human", displayName: "Robin", peerId: "peer_1" },
    });
    expect(screen.queryByText("Running the guide team")).toBeNull();
    expect(screen.queryByText("Manager")).toBeNull();
  });

  it("the strip's own team read is what tells the card: no request beside session_team.get", async () => {
    // The real path: the hook the strip, the sidebar and the map share answers
    // from the gateway, and the card in the same chat reads what it returned.
    const request = vi.fn(async (_method: string, _params?: unknown) => ({
      ok: true,
      payload: {
        team: {
          rootKey: MANAGER,
          depthMax: 1,
          leads: [],
          current: manager,
          helpers: { active: [session(WORKER, { displayName: "Finishing the outreach pack check", arcRole: "worker" })], moreCount: 0 },
          totalHelpers: 1,
        },
      },
    }));
    const gw = { status: "connected", request } as unknown as GatewayClient;
    function Strip() {
      useSessionTeam(MANAGER);
      return null;
    }
    render(
      <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
          <GatewayContext.Provider value={gw}>
            <Strip />
            <TeamChatMessageCard teamChat={between} text="Stop any running checker." />
          </GatewayContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByText("Finishing the outreach pack check")).toBeInTheDocument();
    expect(screen.getByText("Manager")).toBeInTheDocument();
    expect(screen.getByText("Worker")).toBeInTheDocument();
    expect(request.mock.calls.map(([method]) => method)).toEqual(["session_team.get"]);
  });
});
