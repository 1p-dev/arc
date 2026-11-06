import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { RawChatMessage } from "@/lib/message-converter";
import { remoteSpeakerKey } from "@/lib/remoteContacts";

/**
 * Who speaks in a chat who is not the operator, read for ANY chat that has
 * somebody, not only a shared one (private-repo/1p/plans/easy-mcp/PLAN.md, "The UI"): a
 * coding harness writes into the operator's own chats, and is drawn there by
 * its contact's name and face. A chat nobody else has spoken in asks the
 * gateway nothing.
 */

const participantsRead = vi.hoisted(() => ({
  request: vi.fn(),
  participants: [] as unknown[],
  handlers: new Map<string, Set<(payload: unknown) => void>>(),
}));

vi.mock("@/gateway/hooks", () => {
  const gateway = {
    status: "connected",
    onStatus: () => () => {},
    request: participantsRead.request,
    on: (event: string, handler: (payload: unknown) => void) => {
      const set = participantsRead.handlers.get(event) ?? new Set();
      set.add(handler);
      participantsRead.handlers.set(event, set);
      return () => set.delete(handler);
    },
  };
  return { useGateway: () => gateway };
});

function emit(event: string, payload: unknown) {
  for (const handler of participantsRead.handlers.get(event) ?? []) handler(payload);
}

import { useSessionSpeakers } from "@/hooks/useSessionSpeakers";

const CHAT = "agent:wanda:aa:0123";
const HARNESS = { kind: "agent", displayName: "Claude Code (laptop)", peerId: "mcp:ak_laptop" } as const;
const HARNESS_ROW = { role: "user", remotePeer: { author: HARNESS } } as unknown as RawChatMessage;
const OPERATOR_ROW = { role: "user" } as unknown as RawChatMessage;
const AGENT_ROW = { role: "assistant" } as unknown as RawChatMessage;

function participantCalls() {
  return participantsRead.request.mock.calls.filter(([method]) => method === "session.participants.get");
}

function chat(initial: RawChatMessage[]) {
  return renderHook(
    ({ messages }: { messages: RawChatMessage[] }) =>
      useSessionSpeakers({ enabled: true, sessionKey: CHAT, messages, readOnOpen: false }),
    { initialProps: { messages: initial } },
  );
}

beforeEach(() => {
  participantsRead.handlers.clear();
  participantsRead.request.mockReset();
  participantsRead.participants = [];
  participantsRead.request.mockImplementation(async (method: string) =>
    method === "session.participants.get"
      ? { ok: true, payload: { participants: participantsRead.participants } }
      : { ok: false, error: { code: "unexpected", message: method } },
  );
});

describe("an ordinary chat's speakers", () => {
  it("asks nothing while only the operator and the agent have spoken", async () => {
    chat([OPERATOR_ROW, AGENT_ROW]);
    await Promise.resolve();
    expect(participantCalls()).toHaveLength(0);
  });

  it("reads the participants once a harness speaks, and draws it by its contact", async () => {
    participantsRead.participants = [
      {
        ...HARNESS,
        conversation: "c0ffee",
        contact: { id: "contact_laptop", listId: "list_connections", displayName: "Laptop harness", isAgent: true, verified: true },
      },
    ];
    const { result, rerender } = chat([OPERATOR_ROW, AGENT_ROW]);
    await Promise.resolve();
    expect(participantCalls()).toHaveLength(0);

    rerender({ messages: [OPERATOR_ROW, AGENT_ROW, HARNESS_ROW] });

    await waitFor(() =>
      expect(result.current.contacts.get(remoteSpeakerKey(HARNESS))?.displayName).toBe("Laptop harness"),
    );
    // Further rows from a speaker it knows cost nothing.
    rerender({ messages: [OPERATOR_ROW, AGENT_ROW, HARNESS_ROW, HARNESS_ROW] });
    await Promise.resolve();
    expect(participantCalls()).toEqual([["session.participants.get", { sessionKey: CHAT }]]);
  });

  it("reads nothing when it is not asked to", async () => {
    renderHook(() => useSessionSpeakers({ enabled: false, sessionKey: CHAT, messages: [HARNESS_ROW], readOnOpen: false }));
    await Promise.resolve();
    expect(participantCalls()).toHaveLength(0);
  });
});

describe("a drawn contact changing anywhere", () => {
  const LAPTOP = { id: "contact_laptop", listId: "list_connections", displayName: "Laptop harness", isAgent: true, verified: true };

  it("reads the participants again when contacts.changed names a contact the chat draws, and not for anybody else", async () => {
    participantsRead.participants = [{ ...HARNESS, conversation: "c0ffee", contact: LAPTOP }];
    const { result } = chat([OPERATOR_ROW, HARNESS_ROW]);
    await waitFor(() =>
      expect(result.current.contacts.get(remoteSpeakerKey(HARNESS))?.displayName).toBe("Laptop harness"),
    );
    expect(participantCalls()).toHaveLength(1);

    // Somebody the chat does not draw: nothing is read.
    act(() => emit("contacts.changed", { ids: ["contact_someone_else"] }));
    await Promise.resolve();
    expect(participantCalls()).toHaveLength(1);

    // Renamed on the Contacts page: one more read, and the chat draws the new name.
    participantsRead.participants = [{ ...HARNESS, conversation: "c0ffee", contact: { ...LAPTOP, displayName: "Work laptop" } }];
    act(() => emit("contacts.changed", { ids: ["contact_someone_else", "contact_laptop"] }));
    await waitFor(() =>
      expect(result.current.contacts.get(remoteSpeakerKey(HARNESS))?.displayName).toBe("Work laptop"),
    );
    expect(participantCalls()).toHaveLength(2);
  });
});
