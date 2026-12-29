// Which no-answer card still has a waiting message, read from rows as the page converts them. A button that comes back
// after a press must not stand above a newer message (T-1224).

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  FAILURE_NOTICE_TYPES,
  findWaitingCard,
  PASSIVE_NOTICE_TYPES,
} from "@/components/assistant-ui/thread/waiting-card";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

type Row = Record<string, unknown>;
const system = (type: string, data: Row = {}): Row => ({
  role: "user",
  content: "[system] Something happened.",
  provenance: { kind: "internal_system" },
  playerOneSystem: { type, severity: "warn", data },
});
const card = (extra: Row = {}): Row =>
  system("rate-limit", {
    modelFailure: {
      reason: "rate_limit",
      title: "Limit reached",
      message: "Limit reached.",
      action: { label: "Review providers", path: "/admin/accounts" },
      attempts: [],
      noAnswer: {
        accounts: [{ provider: "OpenAI", reason: "usage_limit" }],
        mayHaveActed: false,
        ownMessage: true,
        ...extra,
      },
    },
  });
const CARD = card();
const MESSAGE: Row = { role: "user", content: "Is the studio open?" };
const REPLY: Row = { role: "assistant", content: [{ type: "text", text: "It is." }], stopReason: "stop" };
const marker = (kind: string, more: Row = {}): Row => ({ role: "system", content: "", __playerOne: { kind, ...more } });

/** The rows as the thread holds them; row n has the entry id `row-n`. */
const waiting = (...rows: Row[]) =>
  findWaitingCard(
    convertToThreadMessages(
      mapRawChatMessages(
        rows.map((row, index) => ({
          ...row,
          timestamp: 1_700_000_000_000 + index * 1_000,
          __playerOne: { id: `row-${index + 1}`, seq: index + 1, ...(row.__playerOne as Row | undefined) },
        })),
      ),
    ),
  );

function readRuntimeSet(source: string, name: string): string[] {
  const match = new RegExp(`const ${name}[^=]*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\)`).exec(source);
  expect(match, `${name} not found in runtime notices.ts`).toBeTruthy();
  return [...(match?.[1] ?? "").matchAll(/"([^"]+)"/g)].map((item) => item[1]);
}

describe("the no-answer card whose message still waits", () => {
  it("is the last thing in the chat, under the message or on its own", () => {
    expect(waiting(MESSAGE, CARD)).toBe("row-2");
    expect(waiting(CARD)).toBe("row-1");
  });

  it("still waits below settings and passive notices", () => {
    const switched = marker("model_change", { provider: "openai", modelId: "sample-2" });
    const effort = marker("thinking_level_change", { thinkingLevel: "high" });
    expect(waiting(MESSAGE, CARD, switched, effort)).toBe("row-2");
    for (const type of PASSIVE_NOTICE_TYPES) {
      expect(waiting(MESSAGE, CARD, system(type)), type).toBe("row-2");
    }
    expect(waiting(MESSAGE, CARD, system("system-notice", { source: "memory-reminder" }))).toBe("row-2");
    expect(waiting(MESSAGE, CARD, system("rider-mode-changed"))).toBe("row-2");
  });

  it.each([
    ["a new message", { ...MESSAGE, content: "Hello?" }],
    ["a reply", REPLY],
    ["a compaction boundary", marker("compaction")],
    ["a gateway restart notice", system("gateway-restart")],
    ["an api error notice", system("api-error")],
    ["a run-incomplete notice", system("run-incomplete")],
    ["a person's timer callback", system("timer-callback", { setBy: "person" })],
    ["an agent's timer callback", system("timer-callback")],
    ["a voice request", system("voice-request")],
    ["a job completion", system("job-completion")],
    ["another system notice", system("system-notice", { source: "account-pools" })],
    ["a summary status notice", system("compaction", { source: "compaction", event: "status", state: "failed" })],
  ])("is none after %s", (_name, entry) => {
    expect(waiting(MESSAGE, CARD, entry)).toBeNull();
  });

  it("is none when there is no card", () => {
    expect(waiting(MESSAGE, REPLY)).toBeNull();
    expect(waiting()).toBeNull();
  });

  const pressed = { choice: "use", name: "Sample Two", account: "Personal", at: 1, runId: "run-2", notSent: "open" };
  const PRESSED_CARD = card({ pressed, unsentRuns: ["run-1"] });

  it.each([
    ["its run's failure", system("api-error", { runId: "run-2" })],
    ["its run's refusal by a restart", system("gateway-restart", { runId: "run-2" })],
    ["an earlier unsent press's failure", system("auth", { runId: "run-1" })],
    ["how its run's summary is going", system("compaction", { source: "compaction", runId: "run-2" })],
    ["its run's failed summary status", system("compaction", { source: "compaction", event: "status", state: "failed", runId: "run-2" })],
    ["the memory reminder", system("system-notice", { source: "memory-reminder" })],
  ])("still waits on a pressed card behind %s", (_name, entry) => {
    expect(waiting(MESSAGE, PRESSED_CARD, entry)).toBe("row-2");
  });

  it("still waits on a standalone pressed card behind its own runs' notices", () => {
    expect(
      waiting(
        PRESSED_CARD,
        system("auth", { runId: "run-1" }),
        system("gateway-restart", { runId: "run-2" }),
      ),
    ).toBe("row-1");
  });

  it.each([
    ["another run's failure", system("api-error", { runId: "run-9" })],
    ["another run's restart refusal", system("gateway-restart", { runId: "run-9" })],
    ["a restart notice without a run id", system("gateway-restart")],
    ["another run's summary status", system("compaction", { source: "compaction", runId: "run-9" })],
    ["another notice of Arc's", system("system-notice", { source: "account-pools" })],
    ["work its run started", system("job-completion", { runId: "run-2" })],
    ["a timer carrying its run id", system("timer-callback", { setBy: "person", runId: "run-2" })],
  ])("is none on a pressed card after %s", (_name, entry) => {
    expect(waiting(MESSAGE, PRESSED_CARD, entry)).toBeNull();
  });

  it("is none on a pressed card after a summary that actually compacted", () => {
    expect(
      waiting(
        MESSAGE,
        PRESSED_CARD,
        system("compaction", { source: "compaction", event: "status", state: "requested", operationId: "op-1", runId: "run-2" }),
        marker("compaction"),
        system("compaction", { source: "compaction", event: "status", state: "completed", operationId: "op-1", runId: "run-2" }),
      ),
    ).toBeNull();
  });

  it("is the newer of two", () => {
    expect(waiting(MESSAGE, CARD, CARD)).toBe("row-3");
    expect(waiting(MESSAGE, PRESSED_CARD, card())).toBe("row-3");
  });

  it("keeps its notice lists in step with the runtime's answer-failed/notices.ts", () => {
    const source = readFileSync("../runtime/src/gateway/answer-failed/notices.ts", "utf8");
    expect([...PASSIVE_NOTICE_TYPES].slice().sort()).toEqual(readRuntimeSet(source, "PASSIVE_NOTICE_TYPES").slice().sort());
    expect([...FAILURE_NOTICE_TYPES].slice().sort()).toEqual(readRuntimeSet(source, "FAILURE_NOTICE_TYPES").slice().sort());
    expect(source).toContain('type === "system-notice" && data?.source === "memory-reminder"');
  });
});
