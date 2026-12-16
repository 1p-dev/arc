import { describe, expect, it } from "vitest";
import { convertToThreadMessages, mapRawChatMessages, type RawChatMessage } from "@/lib/message-converter";

// The converter's share rules (private-repo/1p/plans/shared-documents/ D5, D23, A26 and B1):
// what a member sent is for the model only, a join request's card folds to its
// latest state, and the wake that starts a turn is a row drawn as nothing.

function systemRow(seq: number, type: string, data: Record<string, unknown> = {}) {
  return {
    role: "user",
    content: `[system] ${type}`,
    provenance: { kind: "internal_system" },
    playerOneSystem: { type, severity: "info", forwardToModel: true, data },
    __playerOne: { seq },
  };
}

function reply(seq: number, text: string) {
  return { role: "assistant", content: [{ type: "text", text }], __playerOne: { seq } };
}

describe("the share converter rules", () => {
  it("an Always wake, the member's input marked share-wake, draws no row; the member's own words still do (operator, 2026-10-27)", () => {
    const author = { kind: "agent", displayName: "Tester (Player One, instance.example.com)", peerId: "share:s-1:p-1" };
    const fromMember = (seq: number, text: string, sourceTool: string) => ({
      role: "user",
      content: text,
      provenance: { kind: "remote_peer", sourceChannel: "share", sourceTool, remoteAuthor: author },
      __playerOne: { seq },
    });
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        fromMember(1, "Here is my edit.", "share"),
        fromMember(2, "A member this chat always wakes for left something for you.", "share-wake"),
        reply(3, "Taken in."),
      ]),
    );
    const text = JSON.stringify(messages);
    expect(text).toContain("Here is my edit.");
    expect(text).not.toContain("always wakes for left something");
  });

  it("a steered share-announcement never splits a reply into two rows", () => {
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Look at the lease", __playerOne: { seq: 1 } },
        reply(2, "Reading it."),
        systemRow(3, "share-announcement", { source: "share-announcement", event: "arrived", filename: "lease.md" }),
        reply(4, "Done."),
      ]),
    );
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(1);
    expect(JSON.stringify(messages)).not.toContain("share-announcement");
  });

  it("share-request entries fold to the latest state per request id", () => {
    const entry = (seq: number, event: string, requestId: string): RawChatMessage => ({
      role: "user",
      content: `[system] share request ${event}`,
      transcriptSeqs: [seq],
      system: { type: "share-request", severity: "info", data: { source: "share-request", event, requestId } },
    });
    const output = convertToThreadMessages([
      entry(10, "requested", "r1"),
      entry(11, "requested", "r2"),
      entry(12, "approved", "r1"),
    ]);
    const systems = output.map((m) => m.metadata?.custom?.system as { data?: Record<string, unknown> } | undefined);
    expect(systems.map((s) => [s?.data?.requestId, s?.data?.event])).toEqual([
      ["r2", "requested"],
      ["r1", "approved"],
    ]);
  });

  it("a share-wake row keeps the reply it starts apart from the one before", () => {
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        { role: "user", content: "Hello", __playerOne: { seq: 1 } },
        reply(2, "First reply."),
        systemRow(3, "share-wake", { reason: "wake_now" }),
        reply(4, "Second reply, to the wake."),
      ]),
    );
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(2);
  });

  it("a remote_peer row on the share channel keeps its remotePeer author", () => {
    const rows = mapRawChatMessages([
      {
        role: "user",
        content: "Can you check clause 4?",
        provenance: {
          kind: "remote_peer",
          sourceChannel: "share",
          sourceTool: "share",
          remoteAuthor: {
            kind: "agent",
            displayName: "Jake's agent",
            peerId: "share:11111111-1111-4111-8111-111111111111:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          },
        },
        __playerOne: { seq: 1 },
      },
    ]);
    expect(rows[0].remotePeer?.sourceChannel).toBe("share");
    expect(rows[0].remotePeer?.author?.peerId).toMatch(/^share:/);
  });
});
