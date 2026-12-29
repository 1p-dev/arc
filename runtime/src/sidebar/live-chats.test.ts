import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __testing as acpTesting } from "../acp/control-plane/manager.js";
import { QUEUED_RUNS } from "../agents/pi-embedded-runner/queued-runs.js";
import { holdWaitingTurn } from "../agents/pi-embedded-runner/runs.js";
import { setSessionWaitingForComputer } from "../agents/session-input/computer-wait.js";
import { timerState } from "../gateway/session-cooldown-wake.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { listChatsAtWork } from "./live-chats.js";

const waiting = vi.hoisted(() => ({ turns: [] as Array<{ sessionKey?: string }> }));

vi.mock("../process/turn-budget.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTurnBudgetSnapshot: () => ({ waiting: waiting.turns }),
}));

vi.mock("../agents/pi-embedded-runner/runs.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listActiveEmbeddedRuns: () => [
    { sessionId: "s1", sessionKey: "agent:main:aa:Running", agentId: "main" },
    { sessionId: "probe-1", agentId: "probe" },
  ],
}));

const NOW = 1_000_000;

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
  acpTesting.setAcpSessionManagerForTests({
    liveSessionKeys: () => ["agent:coder:acp:turn", "agent:coder:acp:open-but-idle"],
    hasLiveTurn: (key: string) => key === "agent:coder:acp:turn",
  });
});

afterEach(() => {
  waiting.turns = [];
  QUEUED_RUNS.clear();
  timerState().bySession.clear();
  acpTesting.resetAcpSessionManagerForTests();
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

function queueMessage(sessionKey: string, availableAt: number, cooldownUntil: number | null): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO session_input_queue
         (delivery_id, session_key, idempotency_key, input_kind, payload_json, available_at, created_at, updated_at,
          cooldown_until)
       VALUES (?, ?, ?, 'user', '{}', ?, 1, 1, ?)`,
    )
    .run(sessionKey, sessionKey, sessionKey, availableAt, cooldownUntil);
}

describe("listChatsAtWork", () => {
  it("names running chats once, in the catalogue's spelling, and no idle harness", () => {
    waiting.turns = [{ sessionKey: "agent:main:aa:running" }, {}];
    expect(listChatsAtWork(getPlayerOneDb(), NOW)).toEqual(["agent:main:aa:running", "agent:coder:acp:turn"]);
  });

  it("names every chat that waits: for a lane, a slot, another try, a limit's reset, or its computer", () => {
    const release = holdWaitingTurn("s2", { sessionKey: "agent:main:aa:retry", runId: "r2", stop: () => {} } as never);
    QUEUED_RUNS.set("r3", { sessionKey: "agent:main:aa:lane" } as never);
    waiting.turns = [{ sessionKey: "agent:main:aa:slot" }];
    timerState().bySession.set("agent:main:aa:reset", {} as never);
    queueMessage("agent:main:aa:parked", NOW + 1, NOW + 1);
    queueMessage("agent:main:aa:outage", NOW + 1, 0);
    queueMessage("agent:main:aa:parked-before", NOW - 1, NOW - 1);
    queueMessage("agent:main:aa:not-parked", NOW + 1, null);
    setSessionWaitingForComputer("agent:main:aa:computer", true);
    const listed = listChatsAtWork(getPlayerOneDb(), NOW);
    setSessionWaitingForComputer("agent:main:aa:computer", false);
    release();
    expect(listed.filter((key) => key.startsWith("agent:main:aa:")).toSorted()).toEqual([
      "agent:main:aa:computer",
      "agent:main:aa:lane",
      "agent:main:aa:outage",
      "agent:main:aa:parked",
      "agent:main:aa:reset",
      "agent:main:aa:retry",
      "agent:main:aa:running",
      "agent:main:aa:slot",
    ]);
  });
});
