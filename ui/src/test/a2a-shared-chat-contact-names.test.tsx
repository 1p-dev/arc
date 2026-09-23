/** @vitest-environment jsdom */

// A remote speaker in a shared chat, by their CONTACT's name.
//
// Everybody who speaks here from another installation or a public link is filed
// as a contact, and the chat's participants carry the contact's id. The chat
// reads the participants once, joined with the contacts' current names
// (`session.participants.get`, `HostedChatView.speakerContacts`), so a person
// the operator renamed on the Contacts page is drawn by the new name in every
// chat, with a tick when one of their channels is verified, and their name opens
// the contact. A row the chat has no contact for keeps the name it was stored
// with, as it did before contacts existed.
//
// Rendered through the real `UserMessage` and the real `TeamChatMessageCard`,
// with the mocks of `a2a-shared-chat-rows.test.tsx`.

import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div data-message-root>{children}</div>,
    Content: () => <span data-message-content />,
  },
  useMessage: () => testState.message,
}));

// The operator's name and picture come from their contact card (`OperatorIdentityContext`).
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "wanda", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "wanda", identity: { name: "Wanda" } },
    { id: "otto", identity: { name: "Otto" } },
  ],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";
import { HostedChatContext, type HostedChatView } from "@/components/chat/hosted-chat-context";

import { PERSON_AVATAR_URL, getAgentAvatarUrl } from "@/lib/agentAvatar";
import { remoteAuthorAvatarSubject } from "@/lib/remoteAuthorPresentation";
import { remoteSpeakerKey, speakerContactIndex, type RemoteSpeakerContact } from "@/lib/remoteContacts";

afterEach(() => cleanup());

const HOSTED_KEY = "agent:wanda:a2a:6b1f0c2d9e8a7b3c";

const BETSY_AUTHOR = { kind: "human", displayName: "Betsy", peerId: "peer-1" } as const;

const BETSY: RemoteSpeakerContact = {
  id: "contact_betsy",
  listId: "list_connections",
  displayName: "Betsy Smith",
  handle: "c-7kq2",
  isAgent: false,
  verified: false,
};

function hostedWith(contacts: Array<[typeof BETSY_AUTHOR | Record<string, string>, RemoteSpeakerContact]>): HostedChatView {
  return {
    agentName: "Wanda",
    otherSideName: "Acme Ltd",
    otherSideCount: 1,
    connectionLabels: new Map([["peer-1", "Acme Ltd"]]),
    speakerContacts: new Map(
      contacts.map(([author, contact]) => [
        remoteSpeakerKey(author as { peerId: string; kind: string; displayName: string }),
        contact,
      ]),
    ),
    agentSandboxed: false,
    ownerRefusal: null,
  };
}

function Where() {
  const location = useLocation();
  return <div data-testid="where">{`${location.pathname}${location.search}`}</div>;
}

function renderRow(message: Record<string, unknown>, hosted: HostedChatView | null) {
  testState.message = message;
  return render(
    <MemoryRouter initialEntries={["/chat"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <HostedChatContext.Provider value={hosted}>
        <Routes>
          <Route path="/chat" element={<UserMessage />} />
          <Route path="*" element={<Where />} />
        </Routes>
      </HostedChatContext.Provider>
    </MemoryRouter>,
  );
}

const fromPeer = (author: Record<string, unknown>) => ({
  role: "user",
  content: [{ type: "text", text: "Could you look at the numbers?" }],
  createdAt: new Date("2026-09-23T10:00:00.000Z"),
  metadata: { custom: { remotePeer: { author } } },
});

const sendToTheirSide = (remoteRecipient: Record<string, unknown>) => ({
  role: "user",
  content: [{ type: "text", text: "The numbers are ready." }],
  createdAt: new Date("2026-09-23T10:00:05.000Z"),
  metadata: {
    custom: {
      teamChat: {
        threadId: HOSTED_KEY,
        replyId: "reply-1",
        fromAgentId: "wanda",
        fromSessionKey: HOSTED_KEY,
        toAgentId: "wanda",
        toSessionKey: HOSTED_KEY,
        deliveryMode: "wake",
        direction: "outgoing",
        remoteRecipient,
      },
    },
  },
});

describe("a remote speaker filed as a contact", () => {
  it("is drawn by the contact's current name, which opens the contact, with the handle in its tooltip", () => {
    renderRow(fromPeer(BETSY_AUTHOR), hostedWith([[BETSY_AUTHOR, BETSY]]));

    const name = screen.getByRole("button", { name: "Open Betsy Smith's contact (c-7kq2)" });
    expect(name).toHaveTextContent("Betsy Smith");
    expect(name).toHaveAttribute("title", "Open Betsy Smith's contact (c-7kq2)");
    expect(screen.queryByText("Betsy")).toBeNull();
    // The connection's mark still sits beside the name.
    expect(document.querySelector("[data-connection-label]")).toHaveTextContent("Acme Ltd");
    // Not verified: no tick.
    expect(screen.queryByRole("img", { name: "Verified" })).toBeNull();

    fireEvent.click(name);
    expect(screen.getByTestId("where")).toHaveTextContent(
      "/manage/contacts?list=list_connections&contact=contact_betsy",
    );
  });

  it("carries a tick only when a channel of theirs is verified", () => {
    renderRow(fromPeer(BETSY_AUTHOR), hostedWith([[BETSY_AUTHOR, { ...BETSY, verified: true }]]));
    expect(screen.getByRole("img", { name: "Verified" })).toBeInTheDocument();
  });

  it("follows a rename: the same row, read again after the contact changed, shows the new name", () => {
    const view = renderRow(fromPeer(BETSY_AUTHOR), hostedWith([[BETSY_AUTHOR, BETSY]]));
    expect(screen.getByText("Betsy Smith")).toBeInTheDocument();
    testState.message = fromPeer(BETSY_AUTHOR);
    view.rerender(
      <MemoryRouter initialEntries={["/chat"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <HostedChatContext.Provider value={hostedWith([[BETSY_AUTHOR, { ...BETSY, displayName: "Rebecca" }]])}>
          <Routes>
            <Route path="/chat" element={<UserMessage />} />
          </Routes>
        </HostedChatContext.Provider>
      </MemoryRouter>,
    );
    expect(screen.getByText("Rebecca")).toBeInTheDocument();
    expect(screen.queryByText("Betsy Smith")).toBeNull();
  });

  it("keeps the stored name, with no link and no tick, for a speaker the chat has no contact for", () => {
    renderRow(fromPeer({ kind: "human", displayName: "Old Row", peerId: "peer-1" }), hostedWith([[BETSY_AUTHOR, BETSY]]));
    expect(screen.getByText("Old Row")).toBeInTheDocument();
    expect(document.querySelector("[data-remote-contact]")).toBeNull();
    expect(screen.queryByRole("img", { name: "Verified" })).toBeNull();
  });

  it("matches on the connection too: the same name over another connection is somebody else", () => {
    renderRow(fromPeer({ ...BETSY_AUTHOR, peerId: "peer-2" }), hostedWith([[BETSY_AUTHOR, BETSY]]));
    expect(screen.getByText("Betsy")).toBeInTheDocument();
    expect(screen.queryByText("Betsy Smith")).toBeNull();
  });

  it("names the recipient of the agent's send by their contact, with the tick", () => {
    renderRow(sendToTheirSide(BETSY_AUTHOR), hostedWith([[BETSY_AUTHOR, { ...BETSY, verified: true }]]));
    const recipient = document.querySelector("[data-a2a-peer-send-to]");
    expect(recipient).toHaveTextContent("Betsy Smith");
    expect(recipient?.querySelector("[data-remote-contact='contact_betsy']")).not.toBeNull();
    expect(recipient?.querySelector("[data-remote-verified]")).not.toBeNull();
  });

  it("names two voices of ONE conversation each by their own contact, as the runtime now keeps both", () => {
    const HELPER_AUTHOR = { kind: "agent", displayName: "Helper", peerId: "peer-1" };
    const helper = { ...BETSY, id: "contact_helper", displayName: "Helper (of Max)", handle: "c-9a01", isAgent: true };
    // What `session.participants.get` answers for one conversation both spoke in.
    const { contacts } = speakerContactIndex([
      { ...BETSY_AUTHOR, conversation: "conv-a", contact: { ...BETSY, verified: true } },
      { ...HELPER_AUTHOR, conversation: "conv-a", contact: helper },
    ]);
    const hosted: HostedChatView = { ...hostedWith([]), speakerContacts: contacts };

    renderRow(fromPeer(BETSY_AUTHOR), hosted);
    expect(screen.getByRole("button", { name: "Open Betsy Smith's contact (c-7kq2)" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Verified" })).toBeInTheDocument();
    cleanup();

    renderRow(fromPeer(HELPER_AUTHOR), hosted);
    expect(screen.getByRole("button", { name: "Open Helper (of Max)'s contact (c-9a01)" })).toBeInTheDocument();
    expect(screen.queryByText("Betsy Smith")).toBeNull();
    expect(screen.queryByRole("img", { name: "Verified" })).toBeNull();
  });

  it("names two same-named people on one connection each by the contact their row names, with each tick", () => {
    // Two Betsys on one connection: one author key, two contacts, so the key
    // alone draws neither. Each row names the contact that wrote it.
    const other = { ...BETSY, id: "contact_betsy_lee", displayName: "Betsy Lee", handle: "c-3m4n", verified: true };
    const { contacts } = speakerContactIndex([
      { ...BETSY_AUTHOR, conversation: "conv-a", contact: { ...BETSY, verified: true } },
      { ...BETSY_AUTHOR, conversation: "conv-a", contact: other },
    ]);
    const hosted: HostedChatView = { ...hostedWith([]), speakerContacts: contacts };

    renderRow(fromPeer({ ...BETSY_AUTHOR, contactId: "contact_betsy" }), hosted);
    expect(screen.getByRole("button", { name: "Open Betsy Smith's contact (c-7kq2)" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Verified" })).toBeInTheDocument();
    cleanup();

    renderRow(fromPeer({ ...BETSY_AUTHOR, contactId: "contact_betsy_lee" }), hosted);
    expect(screen.getByRole("button", { name: "Open Betsy Lee's contact (c-3m4n)" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Verified" })).toBeInTheDocument();
    cleanup();

    // A row from before rows carried a contact keeps the stored name.
    renderRow(fromPeer(BETSY_AUTHOR), hosted);
    expect(screen.getByText("Betsy")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /contact/ })).toBeNull();
  });

  it("names a remote agent by its contact rather than the name it arrived with", () => {
    const agent = { kind: "agent", displayName: "Helper", peerId: "peer-1" };
    renderRow(
      fromPeer(agent),
      hostedWith([[agent, { ...BETSY, id: "contact_helper", displayName: "Helper (of Max)", isAgent: true }]]),
    );
    expect(screen.getByRole("button", { name: "Open Helper (of Max)'s contact (c-7kq2)" })).toBeInTheDocument();
  });
});

describe("a filed speaker's face", () => {
  const HELPER_AUTHOR = { kind: "agent", displayName: "Helper", peerId: "peer-1" } as const;
  const HELPER: RemoteSpeakerContact = {
    ...BETSY,
    id: "contact_helper",
    displayName: "Helper (of Max)",
    isAgent: true,
  };
  const CONTACT_FACE = "/__avatars__/shared/peer-contact?v=2";
  const ROW_FACE = "/__avatars__/shared/peer-row?v=1";

  function faces(alt: string): string[] {
    return screen.getAllByAltText(alt).map((image) => image.getAttribute("src") ?? "");
  }

  it("is the contact's picture, over the one the row carries", () => {
    renderRow(
      fromPeer({ ...HELPER_AUTHOR, avatarRef: ROW_FACE }),
      hostedWith([[HELPER_AUTHOR, { ...HELPER, avatarRef: CONTACT_FACE }]]),
    );
    const drawn = faces("Helper (of Max)");
    expect(drawn.length).toBeGreaterThan(0);
    for (const src of drawn) expect(src).toBe(CONTACT_FACE);
  });

  it("keeps the row's own picture when the contact has none", () => {
    renderRow(fromPeer({ ...HELPER_AUTHOR, avatarRef: ROW_FACE }), hostedWith([[HELPER_AUTHOR, HELPER]]));
    for (const src of faces("Helper (of Max)")) expect(src).toBe(ROW_FACE);
  });

  it("is a generated face for an agent nobody has a picture of, and the anonymous person for a person", () => {
    renderRow(fromPeer(HELPER_AUTHOR), hostedWith([[HELPER_AUTHOR, HELPER]]));
    // Seeded on the contact, as the People & agents tab seeds it: one agent, one face.
    const generated = getAgentAvatarUrl({ id: `contact:${HELPER.id}` });
    expect(generated).not.toBe(getAgentAvatarUrl({ id: remoteAuthorAvatarSubject(HELPER_AUTHOR).id }));
    for (const src of faces("Helper (of Max)")) {
      expect(src).toBe(generated);
      expect(src).not.toBe(PERSON_AVATAR_URL);
    }
    cleanup();

    renderRow(fromPeer(BETSY_AUTHOR), hostedWith([[BETSY_AUTHOR, BETSY]]));
    for (const src of faces("Betsy Smith")) expect(src).toBe(PERSON_AVATAR_URL);
    cleanup();

    renderRow(fromPeer(BETSY_AUTHOR), hostedWith([[BETSY_AUTHOR, { ...BETSY, avatarRef: CONTACT_FACE }]]));
    for (const src of faces("Betsy Smith")) expect(src).toBe(CONTACT_FACE);
  });

  it("never draws a contact picture that is not a path of ours", () => {
    renderRow(
      fromPeer(HELPER_AUTHOR),
      hostedWith([[HELPER_AUTHOR, { ...HELPER, avatarRef: "https://peer.example/helper.png" }]]),
    );
    for (const src of faces("Helper (of Max)")) expect(src).not.toContain("peer.example");
    // And the participants reader drops it before it reaches the chat.
    const { contacts } = speakerContactIndex([
      { ...HELPER_AUTHOR, contact: { ...HELPER, avatarRef: "//peer.example/helper.png" } },
      { ...BETSY_AUTHOR, contact: { ...BETSY, avatarRef: CONTACT_FACE } },
    ]);
    expect(contacts.get(remoteSpeakerKey(HELPER_AUTHOR))).not.toHaveProperty("avatarRef");
    expect(contacts.get(remoteSpeakerKey(BETSY_AUTHOR))?.avatarRef).toBe(CONTACT_FACE);
  });

  it("is on the recipient of the agent's send too", () => {
    renderRow(sendToTheirSide(HELPER_AUTHOR), hostedWith([[HELPER_AUTHOR, { ...HELPER, avatarRef: CONTACT_FACE }]]));
    expect(screen.getByAltText("Helper (of Max) avatar").getAttribute("src")).toBe(CONTACT_FACE);
  });
});
