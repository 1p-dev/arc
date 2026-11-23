import { describe, expect, it, vi } from "vitest";

import { offeredTranscriptActions } from "@/components/assistant-ui/thread/contexts";

/**
 * The transcript actions a chat with an agent on another installation offers.
 *
 * Rewind, try again and edit-and-resend are not broken there, they are untrue:
 * they change only this side while the other installation keeps its memory, and
 * the resend crosses as the same words again in a new turn. Fork and delete are
 * honest local operations and stay. A message hides an action whose callback is
 * absent (`message-parts.tsx`), so withholding the callback is the whole of it.
 */

const ARC_CHAT = "agent:main:aa:6f1c3a52-0f7a-4d9e-9f0a-6b1f1b1d2c33";

const actions = () => ({
  onForkAtMessage: vi.fn(),
  onDeleteMessage: vi.fn(),
  onRewindToMessage: vi.fn(),
  onReplayMessage: vi.fn(),
});

describe("transcript actions", () => {
  it("withholds rewind and try again in a chat with a remote agent, and keeps fork and delete", () => {
    const all = actions();
    const offered = offeredTranscriptActions(all, { readOnly: false, remoteAgent: true, sessionKey: ARC_CHAT });
    expect(offered.onRewindToMessage).toBeUndefined();
    expect(offered.onReplayMessage).toBeUndefined();
    expect(offered.onForkAtMessage).toBe(all.onForkAtMessage);
    expect(offered.onDeleteMessage).toBe(all.onDeleteMessage);
  });

  it("control: a local agent's chat offers all four", () => {
    const all = actions();
    expect(offeredTranscriptActions(all, { readOnly: false, remoteAgent: false, sessionKey: ARC_CHAT })).toEqual(all);
  });

  it("offers none in a read-only transcript, remote or not", () => {
    expect(offeredTranscriptActions(actions(), { readOnly: true, remoteAgent: false, sessionKey: ARC_CHAT })).toEqual({});
    expect(offeredTranscriptActions(actions(), { readOnly: true, remoteAgent: true, sessionKey: ARC_CHAT })).toEqual({});
  });
});
