import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../config/config.js";
import { SessionStore } from "../../../config/sessions.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import { resolveSystemEntryToolDisable } from "../../../engram/runtime-policy.js";
import { resolveGatewaySessionStoreTarget } from "../../../gateway/session-utils.js";
import { RUNTIME_WRITTEN_SYSTEM_ENTRY_TYPES, SYSTEM_ENTRY_MEMORY_POLICY } from "../../../sessions/system-entry.js";
import { armPostCompactionHold, confirmPostCompactionHold } from "../../pins/post-compaction-hold.js";
import { runPostCompactionCheckPreTurns } from "./post-compaction-check.js";

const MAIN = "agent:main:main";

let tempRoot: string;
let cfg: PlayerOneConfig;
let prevStateDir: string | undefined;

function row(key: string): SessionEntry | undefined {
  const { storePath } = resolveGatewaySessionStoreTarget({ cfg, key });
  return SessionStore.get(storePath, key);
}

async function seedWithPostCompactionPin(extra: Partial<SessionEntry> = {}): Promise<void> {
  const { storePath } = resolveGatewaySessionStoreTarget({ cfg, key: MAIN });
  await SessionStore.upsert(storePath, MAIN, {
    sessionId: "sid-main",
    updatedAt: Date.now(),
    pins: [
      {
        id: "text:deadbeef",
        kind: "text",
        value: "Read working note after compaction.",
        triggers: ["post-compaction"],
        by: { sessionKey: MAIN },
        at: 1,
      },
    ],
    ...extra,
  } as SessionEntry);
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "post-compaction-check-"));
  prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = tempRoot;
  cfg = {
    agents: {
      defaults: { workspace: path.join(tempRoot, "workspace") },
      list: [{ id: "main", default: true, workspace: path.join(tempRoot, "workspace") }],
    },
    session: { store: path.join(tempRoot, "sessions-{agentId}.json") },
  } as PlayerOneConfig;
  fs.mkdirSync(path.join(tempRoot, "workspace"), { recursive: true });
});

afterEach(() => {
  if (prevStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("runPostCompactionCheckPreTurns", () => {
  it("returns not_held immediately without running any attempt when no hold is active", async () => {
    await seedWithPostCompactionPin();
    const runCheckAttempt = vi.fn();

    const res = await runPostCompactionCheckPreTurns({
      cfg,
      sessionKey: MAIN,
      agentId: "main",
      runCheckAttempt,
    });

    expect(res).toEqual({ ranTurns: 0, outcome: "not_held" });
    expect(runCheckAttempt).not.toHaveBeenCalled();
  });

  it("runs a hidden post-compaction-check attempt and releases immediately once confirmed", async () => {
    await seedWithPostCompactionPin({ loadedTools: ["pins"] });
    await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-1" });

    const seenEntries: Array<{ type: string; text: string; idempotencyKey: string }> = [];
    const runCheckAttempt = vi.fn(async ({ inputSystemEntry }) => {
      seenEntries.push(inputSystemEntry);
      await confirmPostCompactionHold({ cfg, sessionKey: MAIN, confirmedPins: ["text:deadbeef"] });
      return { aborted: false };
    });

    const res = await runPostCompactionCheckPreTurns({
      cfg,
      sessionKey: MAIN,
      agentId: "main",
      runCheckAttempt,
    });

    expect(res).toEqual({ ranTurns: 1, outcome: "confirmed" });
    expect(runCheckAttempt).toHaveBeenCalledOnce();
    expect(seenEntries[0]?.type).toBe("post-compaction-check");
    expect(seenEntries[0]?.idempotencyKey).toBe("post-compaction-check:op-1:1");
    expect(seenEntries[0]?.text).toContain("text:deadbeef");
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();
  });

  it("runs a sharper second check turn if attempt 1 skips confirm, then succeeds on attempt 2", async () => {
    await seedWithPostCompactionPin();
    await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-2" });

    let calls = 0;
    const seenTexts: string[] = [];
    const runCheckAttempt = vi.fn(async ({ inputSystemEntry }) => {
      calls += 1;
      seenTexts.push(inputSystemEntry.text);
      if (calls === 2) {
        await confirmPostCompactionHold({ cfg, sessionKey: MAIN, confirmedPins: ["text:deadbeef"] });
      }
      return { aborted: false };
    });

    const res = await runPostCompactionCheckPreTurns({
      cfg,
      sessionKey: MAIN,
      agentId: "main",
      runCheckAttempt,
    });

    expect(res).toEqual({ ranTurns: 2, outcome: "confirmed" });
    expect(seenTexts[1]).toContain("final check turn");
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();
  });

  it("escapes after 2 check turns without confirm, clears the hold, and lets the waiting message deliver", async () => {
    await seedWithPostCompactionPin();
    await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-escape" });

    const runCheckAttempt = vi.fn(async () => ({ aborted: false }));

    const res = await runPostCompactionCheckPreTurns({
      cfg,
      sessionKey: MAIN,
      agentId: "main",
      runCheckAttempt,
    });

    expect(res).toEqual({ ranTurns: 2, outcome: "escaped_cap" });
    expect(runCheckAttempt).toHaveBeenCalledTimes(2);
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();
  });

  it("caps check turns per waiting message even if compaction re-arms inside a check turn", async () => {
    await seedWithPostCompactionPin();
    await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-initial" });

    let rearmIndex = 0;
    const runCheckAttempt = vi.fn(async () => {
      rearmIndex += 1;
      await armPostCompactionHold({
        cfg,
        sessionKey: MAIN,
        operationId: `op-rearmed-${rearmIndex}`,
      });
      return { aborted: false };
    });

    const res = await runPostCompactionCheckPreTurns({
      cfg,
      sessionKey: MAIN,
      agentId: "main",
      runCheckAttempt,
    });

    expect(res).toEqual({ ranTurns: 2, outcome: "escaped_cap" });
    expect(runCheckAttempt).toHaveBeenCalledTimes(2);
    expect(row(MAIN)?.postCompactionHold).toBeUndefined();
  });

  it("propagates abortSignal without clearing the hold or delivering the waiting message", async () => {
    await seedWithPostCompactionPin();
    await armPostCompactionHold({ cfg, sessionKey: MAIN, operationId: "op-abort" });

    const controller = new AbortController();
    const runCheckAttempt = vi.fn(async () => {
      controller.abort();
      return { aborted: true };
    });

    const res = await runPostCompactionCheckPreTurns({
      cfg,
      sessionKey: MAIN,
      agentId: "main",
      abortSignal: controller.signal,
      runCheckAttempt,
    });

    expect(res).toEqual({ ranTurns: 1, outcome: "aborted" });
    expect(row(MAIN)?.postCompactionHold?.operationId).toBe("op-abort");
  });

  it("marks post-compaction-check runtime-written, memory-omitted, and tool-capable", () => {
    expect(RUNTIME_WRITTEN_SYSTEM_ENTRY_TYPES).toContain("post-compaction-check");
    expect(SYSTEM_ENTRY_MEMORY_POLICY["post-compaction-check"]).toBe("omit");
    expect(
      resolveSystemEntryToolDisable({
        agentId: "main",
        lane: undefined,
        inputType: "post-compaction-check",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBeUndefined();
  });
});
