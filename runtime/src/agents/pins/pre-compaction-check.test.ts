import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import { resolveSystemEntryToolDisable } from "../../engram/runtime-policy.js";
import type { SessionPin } from "../../sessions/session-pins.js";
import {
  RUNTIME_WRITTEN_SYSTEM_ENTRY_TYPES,
  SYSTEM_ENTRY_MEMORY_POLICY,
  SYSTEM_ENTRY_TYPE_VALUES,
} from "../../sessions/system-entry.js";
import {
  formatPreCompactionCheckPrompt,
  formatPreCompactionNoticeText,
  inspectPreCompactionCheckForSession,
  MAX_PRE_COMPACTION_CHECK_TURNS,
  PRE_COMPACTION_CHECK_NOTICE_SOURCE,
  PRE_COMPACTION_CHECK_TIMEOUT_MS,
  runPreCompactionCheck,
} from "./pre-compaction-check.js";

const PRE_PIN: SessionPin = {
  id: "text:aaaa1111",
  kind: "text",
  value: "Save durable learnings to memory and update journal before compacting.",
  by: { operator: true },
  at: 1_000,
  triggers: ["pre-compaction"],
};

const FILE_PIN: SessionPin = {
  id: "file:bbbb2222",
  kind: "file",
  value: "arc/WORKING.md",
  by: { operator: true },
  at: 2_000,
  triggers: ["pre-compaction"],
};

describe("pre-compaction check", () => {
  let tempRoot: string;
  let storePath: string;
  let cfg: PlayerOneConfig;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pre-compaction-check-"));
    storePath = path.join(tempRoot, "sessions.json");
    cfg = { session: { store: storePath } } as PlayerOneConfig;
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  async function seedSession(sessionKey: string, extra: Record<string, unknown> = {}) {
    await SessionStore.update(storePath, sessionKey, async () => ({
      sessionId: "sess-1",
      updatedAt: Date.now(),
      ...extra,
    }));
  }

  it("uses a single check turn capped at 60 seconds", () => {
    expect(MAX_PRE_COMPACTION_CHECK_TURNS).toBe(1);
    expect(PRE_COMPACTION_CHECK_TIMEOUT_MS).toBe(60_000);
    expect(PRE_COMPACTION_CHECK_NOTICE_SOURCE).toBe("pre-compaction-check");
  });

  it("returns none when the session has no pre-compaction pins", async () => {
    const key = "agent:main:aa:chat-1";
    await seedSession(key, {
      pins: [{ ...PRE_PIN, triggers: ["post-compaction"] }],
    });

    expect(inspectPreCompactionCheckForSession({ cfg, sessionKey: key })).toEqual({ state: "none" });
  });

  it("treats ordinary, hosted, and a2a sessions with pre-compaction pins as eligible", async () => {
    const keys = ["agent:main:main", "agent:main:aa:hosted-session-1", "agent:arc-coder:subagent:a2a-worker-1"];
    for (const key of keys) {
      await seedSession(key, {
        pins: [PRE_PIN],
        loadedTools: ["journal"],
      });
      const inspection = inspectPreCompactionCheckForSession({ cfg, sessionKey: key });
      expect(inspection).toEqual({
        state: "eligible",
        pins: [PRE_PIN],
        loadedTools: ["journal"],
      });
    }
  });

  it("skips acp, engram, and sandboxed sessions with explicit reasons", async () => {
    const acpKey = "agent:claude-code:acp:harness-1";
    await seedSession(acpKey, { pins: [PRE_PIN] });
    expect(inspectPreCompactionCheckForSession({ cfg, sessionKey: acpKey })).toEqual({
      state: "skipped",
      pins: [PRE_PIN],
      reason: "acp",
    });

    const engramKey = "agent:engram:main";
    await seedSession(engramKey, { pins: [PRE_PIN] });
    expect(inspectPreCompactionCheckForSession({ cfg, sessionKey: engramKey })).toEqual({
      state: "skipped",
      pins: [PRE_PIN],
      reason: "engram",
    });

    const sandboxedKey = "agent:main:subagent:boxed-1";
    const sandboxCfg = {
      session: { store: storePath },
      agents: { defaults: { sandbox: { mode: "all" } } },
    } as PlayerOneConfig;
    await seedSession(sandboxedKey, { pins: [PRE_PIN] });
    expect(inspectPreCompactionCheckForSession({ cfg: sandboxCfg, sessionKey: sandboxedKey })).toEqual({
      state: "skipped",
      pins: [PRE_PIN],
      reason: "sandboxed",
    });
  });

  it("formats plain operator notice copy for started and every skip reason", () => {
    const started = formatPreCompactionNoticeText({ event: "started", pinCount: 2 });
    expect(started).toMatch(/pinned saves/i);
    expect(started).toMatch(/1 minute/i);
    expect(started).toMatch(/compact/i);

    for (const reason of [
      "acp",
      "engram",
      "sandboxed",
      "no_last_turn",
      "last_turn_stale",
      "last_turn_refused",
    ] as const) {
      const skipped = formatPreCompactionNoticeText({ event: "skipped", reason, pinCount: 1 });
      expect(skipped).toMatch(/skipped pre-compaction/i);
      expect(skipped).toMatch(/compacting now/i);
    }
  });

  it("includes tools_load hint for oc_subagents only when not already loaded", () => {
    const withoutTool = formatPreCompactionCheckPrompt({
      pins: [PRE_PIN, FILE_PIN],
      loadedTools: ["journal"],
    });
    expect(withoutTool).toContain(PRE_PIN.id);
    expect(withoutTool).toContain(FILE_PIN.id);
    expect(withoutTool).toContain('tools_load({ tools: ["oc_subagents"] })');
    expect(withoutTool).toContain("oc_subagents");

    const withTool = formatPreCompactionCheckPrompt({
      pins: [PRE_PIN],
      loadedTools: ["oc_subagents"],
    });
    expect(withTool).toContain(PRE_PIN.id);
    expect(withTool).not.toContain('tools_load({ tools: ["oc_subagents"] })');
  });

  it("runs a single hidden pre-compaction-check turn and returns confirmed pin ids", async () => {
    let calls = 0;
    let seenEntryType: string | undefined;
    let seenIdempotencyKey: string | undefined;

    const outcome = await runPreCompactionCheck({
      sessionKey: "agent:main:aa:chat-1",
      episodeId: "cmp-1",
      pins: [PRE_PIN, FILE_PIN],
      loadedTools: [],
      runCheckTurn: async ({ inputSystemEntry, onConfirmed }) => {
        calls += 1;
        seenEntryType = inputSystemEntry.type;
        seenIdempotencyKey = inputSystemEntry.idempotencyKey;
        onConfirmed([PRE_PIN.id, FILE_PIN.id]);
      },
    });

    expect(calls).toBe(1);
    expect(seenEntryType).toBe("pre-compaction-check");
    expect(seenIdempotencyKey).toBe("pre-compaction-check:cmp-1");
    expect(outcome).toEqual({
      status: "confirmed",
      confirmedPins: [PRE_PIN.id, FILE_PIN.id],
    });
  });

  it("runs at most one turn and escapes cleanly when the turn finishes without confirming", async () => {
    let calls = 0;
    const outcome = await runPreCompactionCheck({
      sessionKey: "agent:main:aa:chat-1",
      episodeId: "cmp-2",
      pins: [PRE_PIN],
      loadedTools: ["oc_subagents"],
      runCheckTurn: async () => {
        calls += 1;
      },
    });

    expect(calls).toBe(1);
    expect(outcome).toEqual({
      status: "escaped",
      reason: "unconfirmed",
      confirmedPins: [],
    });
  });

  it("aborts and escapes cleanly when the check turn hits its timeout cap", async () => {
    let aborted = false;
    const outcome = await runPreCompactionCheck({
      sessionKey: "agent:main:aa:chat-1",
      episodeId: "cmp-3",
      pins: [PRE_PIN],
      timeoutMs: 25,
      runCheckTurn: async ({ abortSignal }) => {
        abortSignal.addEventListener("abort", () => {
          aborted = true;
        });
        await new Promise<void>(() => {
          // Intentionally never settles so the timeout cap must escape.
        });
      },
    });

    expect(aborted).toBe(true);
    expect(outcome).toEqual({
      status: "escaped",
      reason: "timeout",
      confirmedPins: [],
    });
  });

  it("fails open when the check turn throws", async () => {
    const outcome = await runPreCompactionCheck({
      sessionKey: "agent:main:aa:chat-1",
      episodeId: "cmp-4",
      pins: [PRE_PIN],
      runCheckTurn: async () => {
        throw new Error("provider transient failure");
      },
    });

    expect(outcome).toEqual({
      status: "escaped",
      reason: "failed",
      confirmedPins: [],
    });
  });

  it("registers pre-compaction-check as runtime-written, memory-omitted, and tool-capable", () => {
    expect(SYSTEM_ENTRY_TYPE_VALUES).toContain("pre-compaction-check");
    expect(RUNTIME_WRITTEN_SYSTEM_ENTRY_TYPES).toContain("pre-compaction-check");
    expect(SYSTEM_ENTRY_MEMORY_POLICY["pre-compaction-check"]).toBe("omit");
    expect(
      resolveSystemEntryToolDisable({
        agentId: "main",
        lane: undefined,
        inputType: "pre-compaction-check",
        inputDataKind: undefined,
        admission: undefined,
      }),
    ).toBeUndefined();
  });
});
