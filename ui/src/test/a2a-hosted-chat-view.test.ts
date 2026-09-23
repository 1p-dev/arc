import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { A2aPeerListResult } from "@/lib/a2a-connections";
import type { RawChatMessage } from "@/lib/message-converter";
import { remoteSpeakerKey } from "@/lib/remoteContacts";

/**
 * What a shared chat calls the other side, when the other side sent no name.
 *
 * The asking instance no longer sends a label: the one it sent was its
 * person's word for THIS instance, and stored as its own name it left the two
 * test instances calling each other "Test" (2026-09-22). So a connection that
 * asked us has no label until our person gives it one, and the chat names it by
 * the host its grant calls back, the rule the Connections page already uses.
 */

const peerList = vi.hoisted(() => ({ result: { peers: [], grants: [] } as A2aPeerListResult }));

const participantsRead = vi.hoisted(() => ({ request: vi.fn(), participants: [] as unknown[] }));

/** What the gateway's `on` was given, so a test can send the runtime's event. */
const gatewayEvents = vi.hoisted(() => ({ handlers: new Map<string, Set<(payload: unknown) => void>>() }));

vi.mock("@/gateway/hooks", () => {
  const gateway = {
    status: "connected",
    onStatus: () => () => {},
    request: participantsRead.request,
    on: (event: string, handler: (payload: unknown) => void) => {
      const set = gatewayEvents.handlers.get(event) ?? new Set<(payload: unknown) => void>();
      set.add(handler);
      gatewayEvents.handlers.set(event, set);
      return () => set.delete(handler);
    },
  };
  return { useGateway: () => gateway };
});

function sendGatewayEvent(event: string, payload: unknown): void {
  for (const handler of gatewayEvents.handlers.get(event) ?? []) handler(payload);
}

vi.mock("@/gateway/a2aApi", () => ({
  a2aPeerList: async () => peerList.result,
}));

import { useHostedChatView } from "@/hooks/useHostedChatView";

const PEER = "peer_asker";
const SESSION = "agent:wanda:a2a:0123456789abcdef";

/** A row from the other side, which is how the chat knows which connection it is. */
const THEIR_ROW = { role: "user", remotePeer: { author: { peerId: PEER } } } as unknown as RawChatMessage;

/** The grant this instance approved for the asker, with or without the address it asked to be called back at. */
function grant(withAddress = true): A2aPeerListResult["grants"][number] {
  return {
    grantId: "grant_1",
    direction: "export",
    granteePeerId: PEER,
    granteeKind: "peer",
    publicationId: "pub_1",
    state: "active",
    createdAtMs: 0,
    ...(withAddress ? { returnOrigin: "https://asker.example" } : {}),
  };
}

function view() {
  return renderHook(() =>
    useHostedChatView({
      hostedChat: true,
      sessionKey: SESSION,
      messages: [THEIR_ROW],
      agentName: "wanda",
      agentSandboxed: false,
      ownerRefusal: null,
    }),
  );
}

beforeEach(() => {
  peerList.result = { peers: [], grants: [] };
  participantsRead.participants = [];
  participantsRead.request.mockReset();
  participantsRead.request.mockImplementation(async (method: string) =>
    method === "session.participants.get"
      ? { ok: true, payload: { participants: participantsRead.participants } }
      : { ok: false, error: { code: "unexpected", message: method } },
  );
});

describe("the other side of a shared chat, by name", () => {
  it("is the host its grant calls back when nobody here has named it", async () => {
    peerList.result = {
      peers: [{ peerId: PEER, keyId: "k".repeat(40), isSelf: false, createdAtMs: 0 }],
      grants: [grant()],
    };

    const { result } = view();

    await waitFor(() => expect(result.current?.otherSideName).toBe("asker.example"));
    expect(result.current?.connectionLabels.get(PEER)).toBe("asker.example");
  });

  it("is our person's own word for it once they have given one", async () => {
    peerList.result = {
      peers: [{ peerId: PEER, keyId: "k".repeat(40), label: "Acme Ltd", isSelf: false, createdAtMs: 0 }],
      grants: [grant()],
    };

    const { result } = view();

    await waitFor(() => expect(result.current?.otherSideName).toBe("Acme Ltd"));
  });

  it("is plain words, never the start of its key, when it gave no address", async () => {
    peerList.result = {
      peers: [{ peerId: PEER, keyId: "abcdef0123456789", isSelf: false, createdAtMs: 0 }],
      grants: [grant(false)],
    };

    const { result } = view();

    // The label, which exists only once the list has answered: the fallback
    // before it would pass this for the wrong reason.
    await waitFor(() => expect(result.current?.connectionLabels.get(PEER)).toBe("Another installation"));
    expect(result.current?.otherSideName).toBe("Another installation");
    expect(result.current?.otherSideName).not.toContain("abcdef");
  });
});

describe("who each remote speaker is, as a contact", () => {
  const betsy = { kind: "human", displayName: "Betsy", peerId: PEER } as const;
  const betsyRow = { role: "user", remotePeer: { author: betsy } } as unknown as RawChatMessage;
  const stranger = { kind: "agent", displayName: "Helper", peerId: PEER } as const;
  const strangerRow = { role: "user", remotePeer: { author: stranger } } as unknown as RawChatMessage;

  function participantCalls() {
    return participantsRead.request.mock.calls.filter(([method]) => method === "session.participants.get");
  }

  function chat(hostedChat = true) {
    return renderHook(
      ({ messages }: { messages: RawChatMessage[] }) =>
        useHostedChatView({
          hostedChat,
          sessionKey: SESSION,
          messages,
          agentName: "wanda",
          agentSandboxed: false,
          ownerRefusal: null,
        }),
      { initialProps: { messages: [betsyRow] } },
    );
  }

  it("reads the participants once when the chat opens, and draws each by the contact's current name", async () => {
    participantsRead.participants = [
      {
        ...betsy,
        contact: { id: "c_betsy", listId: "list_connections", displayName: "Betsy Smith", isAgent: false, verified: true },
      },
    ];
    const { result, rerender } = chat();

    await waitFor(() =>
      expect(result.current?.speakerContacts.get(remoteSpeakerKey(betsy))).toEqual({
        id: "c_betsy",
        listId: "list_connections",
        displayName: "Betsy Smith",
        isAgent: false,
        verified: true,
      }),
    );
    // Streaming and further rows from somebody it knows cost nothing.
    rerender({ messages: [betsyRow, betsyRow] });
    rerender({ messages: [betsyRow, betsyRow, betsyRow] });
    await Promise.resolve();
    expect(participantCalls()).toEqual([["session.participants.get", { sessionKey: SESSION }]]);
  });

  it("counts the other sides from the participants' conversations: one for two voices of one, two for two", async () => {
    const { result } = chat();
    // Before anything is read, one other side.
    expect(result.current?.otherSideCount).toBe(1);
    const contact = (id: string) => ({ id, listId: "list_connections", displayName: id, isAgent: false, verified: false });
    participantsRead.participants = [
      { ...betsy, conversation: "conv-a", contact: contact("c_betsy") },
      { ...stranger, conversation: "conv-a", contact: contact("c_helper") },
    ];
    act(() => sendGatewayEvent("session.participants.changed", { sessionKey: SESSION }));
    await waitFor(() => {
      expect(result.current?.speakerContacts.get(remoteSpeakerKey(betsy))?.id).toBe("c_betsy");
      expect(result.current?.speakerContacts.get(remoteSpeakerKey(stranger))?.id).toBe("c_helper");
    });
    // Two voices of one conversation are one other side.
    expect(result.current?.otherSideCount).toBe(1);

    participantsRead.participants = [
      { ...betsy, conversation: "conv-a" },
      { kind: "human", displayName: "Dana", peerId: "peer_other", conversation: "conv-b" },
    ];
    act(() => sendGatewayEvent("session.participants.changed", { sessionKey: SESSION }));
    await waitFor(() => expect(result.current?.otherSideCount).toBe(2));
  });

  it("reads once more when somebody it has no participant for speaks, and not again for them", async () => {
    participantsRead.participants = [{ ...betsy }];
    const { result, rerender } = chat();
    await waitFor(() => expect(result.current).not.toBeNull());
    await waitFor(() => expect(participantCalls()).toHaveLength(1));

    participantsRead.participants = [
      { ...betsy },
      {
        ...stranger,
        contact: { id: "c_helper", listId: "list_connections", displayName: "Helper (of Max)", isAgent: true, verified: false },
      },
    ];
    rerender({ messages: [betsyRow, strangerRow] });
    await waitFor(() =>
      expect(result.current?.speakerContacts.get(remoteSpeakerKey(stranger))?.displayName).toBe("Helper (of Max)"),
    );
    rerender({ messages: [betsyRow, strangerRow, strangerRow] });
    await Promise.resolve();
    expect(participantCalls()).toHaveLength(2);
  });

  it("does not ask again for a speaker who was on screen when it asked, even with no participant for them", async () => {
    const { result, rerender } = chat();
    await waitFor(() => expect(participantCalls()).toHaveLength(1));
    await waitFor(() => expect(result.current?.speakerContacts.size).toBe(0));
    rerender({ messages: [betsyRow, betsyRow] });
    await Promise.resolve();
    expect(participantCalls()).toHaveLength(1);
  });

  it("reads again when the runtime says who is in this chat changed, and not for another chat", async () => {
    participantsRead.participants = [{ ...betsy }];
    const { result } = chat();
    await waitFor(() => expect(participantCalls()).toHaveLength(1));

    // Somebody joined the room: nobody has spoken yet, so only the event can say so.
    participantsRead.participants = [
      { ...betsy },
      {
        ...stranger,
        contact: { id: "c_helper", listId: "list_connections", displayName: "Helper (of Max)", isAgent: true, verified: false },
      },
    ];
    act(() => sendGatewayEvent("session.participants.changed", { sessionKey: "agent:wanda:a2a:ffffffffffffffff" }));
    await Promise.resolve();
    expect(participantCalls()).toHaveLength(1);

    act(() => sendGatewayEvent("session.participants.changed", { sessionKey: SESSION }));
    await waitFor(() => expect(participantCalls()).toHaveLength(2));
    await waitFor(() =>
      expect(result.current?.speakerContacts.get(remoteSpeakerKey(stranger))?.displayName).toBe("Helper (of Max)"),
    );
  });

  it("reads nothing for a chat that is not shared", async () => {
    const { result } = chat(false);
    expect(result.current).toBeNull();
    await Promise.resolve();
    expect(participantCalls()).toHaveLength(0);
  });
});
