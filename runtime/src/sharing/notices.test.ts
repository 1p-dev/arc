/**
 * Share notices and request cards reach a chat without its session lane
 * (private-repo/1p/plans/shared-documents/details/build-log.md, the ruling of 2026-10-26 22:50).
 *
 * The share tool writes these from inside the chat's own turn. Through the lane
 * append, the write queued behind that turn, which was waiting on the tool, and
 * `share end` hung on mai. The first case holds the chat's real lane the way a
 * running turn does and proves the notice comes back anyway.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSessionLane } from "../agents/pi-embedded-runner/lanes.js";
import type { PassiveEntryDeps } from "../agents/session-input/passive-entry.js";
import { enqueueCommandInLane } from "../process/command-queue.js";
import {
  appendShareNotice,
  appendShareRequestEntry,
  composeShareNoticeText,
  setShareNoticeDepsForTests,
} from "./notices.js";

const SESSION_KEY = "agent:main:dashboard:share-notice-chat";
const resolveSessionId: PassiveEntryDeps["resolveSessionId"] = () => ({
  sessionId: "sess-share-notice",
  canonicalKey: SESSION_KEY,
});

function notice() {
  return appendShareNotice({
    sessionKey: SESSION_KEY,
    event: "share-ended",
    shareId: "00000000-0000-4000-8000-000000000001",
    shareName: "Agreement",
    by: "agent",
    idempotencyKey: "share-notice:00000000-0000-4000-8000-000000000001:ended",
  });
}

/** Rejects instead of hanging, so a regression fails with a reason. */
function within<T>(work: Promise<T>, ms = 2_000): Promise<T> {
  return Promise.race([
    work,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms)),
  ]);
}

afterEach(() => {
  setShareNoticeDepsForTests(null);
});

describe("a share notice never waits behind the chat's running turn", () => {
  it("returns at once and lands as steered while the chat's turn holds its lane", async () => {
    let endTurn: () => void = () => {};
    const turn = enqueueCommandInLane(
      resolveSessionLane(SESSION_KEY),
      () =>
        new Promise<void>((resolve) => {
          endTurn = resolve;
        }),
    );
    const steer = vi.fn(() => true);
    const append = vi.fn(async () => ({ ok: true }));
    setShareNoticeDepsForTests({ steer, append, resolveSessionId });
    try {
      await expect(within(notice())).resolves.toBe("steered");
      expect(steer).toHaveBeenCalledWith(
        "sess-share-notice",
        expect.objectContaining({ type: "share-notice", data: expect.objectContaining({ event: "share-ended" }) }),
        expect.objectContaining({ sessionKey: SESSION_KEY }),
      );
      expect(append).not.toHaveBeenCalled();
    } finally {
      endTurn();
      await turn;
    }
  });

  it("is recorded with no turn when the chat is idle", async () => {
    const steer = vi.fn((_id: string, _input: unknown, opts: { onRejected?: (reason: string) => void }) => {
      opts.onRejected?.("no_active_run");
      return false;
    });
    const append = vi.fn(async () => ({ ok: true }));
    setShareNoticeDepsForTests({ steer: steer as never, append, resolveSessionId });
    await expect(within(notice())).resolves.toBe("appended");
    await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(1));
    expect(append).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: SESSION_KEY, type: "share-notice", idempotencyKey: expect.any(String) }),
    );
  });

  it("keeps a request card's fold by request id when it is steered", async () => {
    const steer = vi.fn(() => true);
    setShareNoticeDepsForTests({ steer, append: vi.fn(async () => ({ ok: true })), resolveSessionId });
    await expect(
      appendShareRequestEntry({
        sessionKey: SESSION_KEY,
        data: {
          event: "approved",
          requestId: "00000000-0000-4000-8000-0000000000aa",
          shareId: "00000000-0000-4000-8000-000000000001",
          shareName: "Agreement",
          asker: {
            displayName: "Jake",
            installation: "Horizon",
            agentName: "Mai",
            host: "https://member.example",
            keyFingerprint: "ab:cd",
            claimedSender: null,
            avatarUrl: null,
          },
          requestedAt: 1,
          expiresAt: null,
          answeredAt: 2,
        },
      }),
    ).resolves.toBe("steered");
    expect(steer).toHaveBeenCalledWith(
      "sess-share-notice",
      expect.objectContaining({
        type: "share-request",
        rollupKey: "share-request:00000000-0000-4000-8000-0000000000aa",
        modelContextLimit: 1,
      }),
      expect.anything(),
    );
  });

  it("writes nothing for a share with no chat", async () => {
    const steer = vi.fn(() => true);
    setShareNoticeDepsForTests({ steer, append: vi.fn(async () => ({ ok: true })), resolveSessionId });
    await expect(
      appendShareNotice({
        sessionKey: null,
        event: "share-ended",
        shareId: "00000000-0000-4000-8000-000000000001",
        shareName: "Agreement",
        by: "system",
        idempotencyKey: "k",
      }),
    ).resolves.toBe("skipped");
    expect(steer).not.toHaveBeenCalled();
  });
});

describe("a notice before the share's name is known (the second live journey, O2)", () => {
  const shareId = "00000000-0000-4000-8000-000000000001";

  it("the ask names the share by its id alone, never as an empty quoted name", () => {
    const text = composeShareNoticeText({
      event: "asked",
      shareId,
      shareName: "",
      by: "operator",
      detail: 'waiting for "instance.example.com"',
    });
    expect(text).toBe(
      `Asked to join a share; waiting for the owner: share (id ${shareId}); waiting for "instance.example.com"; by operator.`,
    );
  });

  it("a leave of that ask does too", () => {
    expect(composeShareNoticeText({ event: "left", shareId, shareName: "", by: "operator" })).toBe(
      `Left the share: share (id ${shareId}); by operator.`,
    );
  });

  it("a known name is still quoted as data", () => {
    expect(composeShareNoticeText({ event: "left", shareId, shareName: 'Agree "ment"', by: "operator" })).toBe(
      `Left the share: share "Agree \\"ment\\"" (id ${shareId}); by operator.`,
    );
  });
});
