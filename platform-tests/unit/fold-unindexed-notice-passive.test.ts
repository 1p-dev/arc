/**
 * The Fold notice is a line in the operator's chat, never a model turn.
 *
 * Measured on mai (2026-09-12, build 348e21b86): the notice arrived through
 * `deliverSystemSessionInput`, which starts a typed turn. `fold-unindexed` is
 * not in ORDINARY_TOOL_CAPABLE_SYSTEM_ENTRY_TYPES, so that turn had no tools,
 * and the operator's agent answered "No tools again this turn, so I still can't
 * look at any of it ... nine consecutive turns". Beside every one of them:
 * `[diagnostic] steer batch failed ... sessionKey=agent:main:main
 * reason=no_active_run`.
 *
 * So these cases pin the delivery itself: the passive append is called, the
 * turn queue is NOT, the idempotency and rollup keys survive the change, and a
 * refused append throws so the sweep records nothing it could not write.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const appendSystemEntryInSessionLane = vi.fn(async (_params: Record<string, unknown>) => ({
  ok: true,
  messageId: "msg-1",
}));
const deliverSystemSessionInput = vi.fn(async () => ({ ok: true }));

vi.mock("../../runtime/src/gateway/system-entry.js", async () => {
  const actual = await vi.importActual<typeof import("../../runtime/src/gateway/system-entry.js")>(
    "../../runtime/src/gateway/system-entry.js",
  );
  return { ...actual, appendSystemEntryInSessionLane };
});

vi.mock("../../runtime/src/agents/session-input/system-delivery.js", () => ({
  deliverSystemSessionInput,
  cancelSystemSessionInput: vi.fn(async () => ({ cancelled: false as const, reason: "missing" as const })),
}));

vi.mock("../../runtime/src/config/io.js", async () => {
  const actual = await vi.importActual<typeof import("../../runtime/src/config/io.js")>(
    "../../runtime/src/config/io.js",
  );
  return { ...actual, loadConfig: () => ({}) };
});

vi.mock("../../runtime/src/knowledge/fold-runtime/service.js", async () => {
  const actual = await vi.importActual<typeof import("../../runtime/src/knowledge/fold-runtime/service.js")>(
    "../../runtime/src/knowledge/fold-runtime/service.js",
  );
  return { ...actual, getFoldRuntimeService: () => ({ sweepTargets: async () => [] }) };
});

const { deliverFoldUnindexedNoticePassively } = await import("../../runtime/src/knowledge/fold-unindexed-sweep.js");

function entry(runtimeId: string, actionable: number) {
  return {
    runtimeId,
    project: { id: `${runtimeId}-project`, slug: `${runtimeId}-slug`, name: `Index ${runtimeId}` },
    block: { actionable, summary: `${actionable} files not indexed in Index ${runtimeId}.` },
  } as never;
}

describe("the fold notice delivery", () => {
  beforeEach(() => {
    appendSystemEntryInSessionLane.mockClear();
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: true, messageId: "msg-1" });
    deliverSystemSessionInput.mockClear();
  });

  it("appends a passive transcript line and starts no turn", async () => {
    await deliverFoldUnindexedNoticePassively({
      entries: [entry("rt-player-one", 1168)],
      text: '1 file not indexed in Player One. Say "prepare them" and I will split, exclude or retry them.',
    });

    // The whole point: the turn queue is never touched, so nothing steers and
    // no `steer batch failed ... reason=no_active_run` can follow.
    expect(deliverSystemSessionInput).not.toHaveBeenCalled();
    expect(appendSystemEntryInSessionLane).toHaveBeenCalledTimes(1);

    const params = appendSystemEntryInSessionLane.mock.calls[0][0] as Record<string, unknown>;
    expect(params.sessionKey).toBe("agent:main:main");
    expect(params.type).toBe("fold-unindexed");
    expect(params.severity).toBe("warn");
    expect(params.text).toContain("prepare them");
  });

  it("keeps the idempotency and rollup keys, so a repeat is discarded", async () => {
    const entries = [entry("rt-player-one", 1168), entry("rt-tala", 3)];
    const text = "Fold could not index files in 2 search indexes.";
    await deliverFoldUnindexedNoticePassively({ entries, text });
    await deliverFoldUnindexedNoticePassively({ entries, text });

    const first = appendSystemEntryInSessionLane.mock.calls[0][0] as Record<string, unknown>;
    const second = appendSystemEntryInSessionLane.mock.calls[1][0] as Record<string, unknown>;
    expect(first.rollupKey).toBe("fold-unindexed");
    expect(first.modelContextLimit).toBe(1);
    expect(String(first.idempotencyKey)).toMatch(/^fold-unindexed:[0-9a-f]{16}$/u);
    // Same sources, same counts, same key: the transcript discards the second.
    expect(second.idempotencyKey).toBe(first.idempotencyKey);

    // A changed count is a different notice and must not be swallowed.
    await deliverFoldUnindexedNoticePassively({ entries: [entry("rt-player-one", 1169), entry("rt-tala", 3)], text });
    const third = appendSystemEntryInSessionLane.mock.calls[2][0] as Record<string, unknown>;
    expect(third.idempotencyKey).not.toBe(first.idempotencyKey);
  });

  it("carries the sources in the entry data, so the chat card can name them", async () => {
    await deliverFoldUnindexedNoticePassively({ entries: [entry("rt-player-one", 7)], text: "seven" });
    const params = appendSystemEntryInSessionLane.mock.calls[0][0] as { data?: Record<string, unknown> };
    expect(params.data?.source).toBe("fold-unindexed-sweep");
    expect(params.data?.sources).toEqual([
      { runtime_id: "rt-player-one", project: "rt-player-one-slug", name: "Index rt-player-one", unindexed: 7 },
    ]);
  });

  it("throws when the append is refused, so the pass records nothing it could not write", async () => {
    appendSystemEntryInSessionLane.mockResolvedValue({ ok: false, error: "transcript file not found" } as never);
    await expect(
      deliverFoldUnindexedNoticePassively({ entries: [entry("rt-player-one", 1)], text: "one" }),
    ).rejects.toThrow("transcript file not found");
  });
});
