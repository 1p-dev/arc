// A restart empties the in-memory process registry, so `process list` showed
// nothing for a background command whose exit is still owed -- and nothing for
// one that was parked after three failed attempts. Both are now listed, because
// "no running or recent sessions" and "this chat is still owed an exit" are not
// the same answer.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetProcessRegistryForTests } from "./bash-process-registry.js";
import { createProcessTool } from "./bash-tools.process.js";
import {
  claimDurableWakeAttempt,
  MAX_DURABLE_WAKE_ATTEMPTS,
  registerDurableWake,
  resetDurableWakeLedgerForTests,
  setDurableWakeLedgerPathForTests,
} from "./durable-wake-ledger.js";

let tmpDir: string;

function seedWake(idempotencyKey: string, label: string, scopeKey: string) {
  registerDurableWake({
    kind: "exec-exit",
    idempotencyKey,
    sessionKey: scopeKey,
    agentId: "ops",
    payload: { label, scopeKey },
  });
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "process-wakes-"));
  resetProcessRegistryForTests();
  resetDurableWakeLedgerForTests();
  setDurableWakeLedgerPathForTests(path.join(tmpDir, "wake-ledger.json"));
});

afterEach(() => {
  resetDurableWakeLedgerForTests();
  resetProcessRegistryForTests();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("process list and the durable wake ledger", () => {
  it("lists an exit still owed to this chat, with the attempt it is on", async () => {
    seedWake("exec-completion:abc123", "abc123ff sleep 600", "agent:ops:main");
    const tool = createProcessTool({ scopeKey: "agent:ops:main" });

    const text = textOf(await tool.execute("call-1", { action: "list" }));

    expect(text).toContain("unresolved background commands:");
    expect(text).toContain("exit-pending");
    expect(text).toContain("abc123ff sleep 600");
    expect(text).toContain(`[attempt 0/${MAX_DURABLE_WAKE_ATTEMPTS}]`);
  });

  it("lists a parked record as parked, so nothing is silently lost", async () => {
    seedWake("exec-completion:abc123", "abc123ff sleep 600", "agent:ops:main");
    for (let i = 0; i <= MAX_DURABLE_WAKE_ATTEMPTS; i += 1) {
      claimDurableWakeAttempt("exec-completion:abc123");
    }
    const tool = createProcessTool({ scopeKey: "agent:ops:main" });

    const result = await tool.execute("call-1", { action: "list" });

    expect(textOf(result)).toContain("parked, no further wakes");
    expect((result.details as { unresolvedWakes: Array<{ state: string }> }).unresolvedWakes[0].state).toBe("parked");
  });

  it("never shows another chat's unresolved commands", async () => {
    seedWake("exec-completion:mine", "mine     sleep 1", "agent:ops:main");
    seedWake("exec-completion:theirs", "theirs   sleep 2", "agent:other:main");
    const tool = createProcessTool({ scopeKey: "agent:ops:main" });

    const text = textOf(await tool.execute("call-1", { action: "list" }));

    expect(text).toContain("mine     sleep 1");
    expect(text).not.toContain("theirs   sleep 2");
  });

  it("says nothing extra when the ledger is empty", async () => {
    const tool = createProcessTool({ scopeKey: "agent:ops:main" });

    const text = textOf(await tool.execute("call-1", { action: "list" }));

    expect(text).toBe("No running or recent sessions.");
  });
});
