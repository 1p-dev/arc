import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionAcpMeta, SessionEntry } from "../../config/sessions/types.js";

const upsertAcpSessionMeta = vi.hoisted(() => vi.fn());
const sessionIndexSetHarnessMode = vi.hoisted(() => vi.fn());
vi.mock("../runtime/session-meta.js", () => ({ upsertAcpSessionMeta }));
vi.mock("../../chat-catalog/session-index.js", () => ({ sessionIndexSetHarnessMode }));

import { upsertAcpSessionMetaAndKind } from "./harness-chat-kind.js";

/**
 * A harness chat's kind depends on how it was started, so the manager's write
 * of the ACP meta also records the mode on the catalogue row, once, the moment
 * it first changes (operator, 2026-11-13: a chat the operator can type into is
 * listed as a chat).
 */
const KEY = "agent:claude:acp:one";

function meta(mode: "persistent" | "oneshot"): SessionAcpMeta {
  return { backend: "acpx", agent: "claude", runtimeSessionName: "s", mode, state: "idle", lastActivityAt: 1 };
}

/** The session store: runs the caller's mutation against `current`, and returns the entry it leaves. */
function storeHolding(current: SessionAcpMeta | undefined) {
  upsertAcpSessionMeta.mockImplementation(
    async (params: {
      mutate: (
        current: SessionAcpMeta | undefined,
        entry: SessionEntry | undefined,
      ) => SessionAcpMeta | null | undefined;
    }) => {
      const next = params.mutate(current, undefined);
      return next === undefined ? { acp: current } : next === null ? {} : { acp: next };
    },
  );
}

beforeEach(() => {
  upsertAcpSessionMeta.mockReset();
  sessionIndexSetHarnessMode.mockReset();
});

describe("the ACP meta write that records a harness chat's mode", () => {
  it("records a persistent mode when the session first gets one", async () => {
    storeHolding(undefined);

    await upsertAcpSessionMetaAndKind({ sessionKey: KEY, mutate: () => meta("persistent") });

    expect(sessionIndexSetHarnessMode).toHaveBeenCalledWith(KEY, "persistent");
  });

  it("records a one-shot mode too: the row then knows it is not a chat to type into", async () => {
    storeHolding(undefined);

    await upsertAcpSessionMetaAndKind({ sessionKey: KEY, mutate: () => meta("oneshot") });

    expect(sessionIndexSetHarnessMode).toHaveBeenCalledWith(KEY, "oneshot");
  });

  it("writes nothing to the catalogue for the turn-by-turn updates that leave the mode as it was", async () => {
    storeHolding(meta("persistent"));

    await upsertAcpSessionMetaAndKind({ sessionKey: KEY, mutate: (current) => ({ ...current!, state: "running" }) });
    await upsertAcpSessionMetaAndKind({ sessionKey: KEY, mutate: () => undefined });

    expect(sessionIndexSetHarnessMode).not.toHaveBeenCalled();
  });

  it("leaves a closed harness chat as it was: clearing the meta clears no mode", async () => {
    storeHolding(meta("persistent"));

    await upsertAcpSessionMetaAndKind({ sessionKey: KEY, mutate: () => null });

    expect(sessionIndexSetHarnessMode).not.toHaveBeenCalled();
  });

  it("returns the store's answer, and survives a catalogue that will not write", async () => {
    storeHolding(undefined);
    sessionIndexSetHarnessMode.mockImplementation(() => {
      throw new Error("catalogue unavailable");
    });

    const entry = await upsertAcpSessionMetaAndKind({ sessionKey: KEY, mutate: () => meta("persistent") });

    expect(entry).toMatchObject({ acp: { mode: "persistent" } });
  });
});
