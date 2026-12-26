import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForAgentJob } from "../../gateway/server-methods/agent-job.js";
import { emitAgentEvent } from "../../infra/agent-events.js";
import { requireNodeSqlite } from "../../infra/node-sqlite.js";
import { migratePlayerOneDb } from "../../player-one-db/schema.js";
import { noticeSessionEnd, sessionEndIdempotencyKey } from "../session-end-notice.js";
import { createSessionInputQueueStore } from "./store.js";
import type { DeliverSessionInputParams } from "./types.js";

/**
 * A teammate's message whose turn waits out an overloaded provider (`pi-embedded-runner/run/router-rest-wait.ts`), seen
 * from the queue that started it: the real queue, transcript check and run events; only the run itself is played.
 */

const mocks = vi.hoisted(() => ({
  sessionsDir: "",
  halted: new Set<string>(),
  append: vi.fn(async (_params: { sessionKey: string; type: string; text: string; idempotencyKey?: string }) => ({
    ok: true,
  })),
}));

vi.mock("../../gateway/session-utils.js", () => ({
  loadSessionEntry: (sessionKey: string) => ({
    cfg: { agents: { list: [{ id: "main", default: true }] } },
    entry: {
      sessionId: sessionKey.replaceAll(":", "-"),
      ...(mocks.halted.has(sessionKey) ? { haltedAt: 1 } : {}),
    },
    canonicalKey: sessionKey,
    storePath: path.join(mocks.sessionsDir, "sessions.json"),
  }),
}));
vi.mock("../../gateway/system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/system-entry.js")>()),
  appendSystemEntryInSessionLane: mocks.append,
}));
vi.mock("../steering.js", () => ({
  steerSystemEntryIntoActiveRun: vi.fn(() => false),
  steerIntoActiveRun: vi.fn(() => false),
}));
vi.mock("../team-chat/reply-tool.js", () => ({
  giveTeamChatReplyTool: vi.fn(async () => {}),
  teamChatReplyTool: () => "teammate",
}));

import { createGatewaySessionInputDeliveryService } from "./gateway.js";

const SENDER = "agent:main:subagent:sender";
const TARGET = "agent:main:subagent:target";
const LEAD = "agent:main:subagent:lead";
/** A chat with no lead, which does not wait for an account's reset. */
const OWN_CHAT = "agent:main:dashboard:own-chat";
const T0 = Date.parse("2026-12-22T03:00:00.000Z");

type Db = InstanceType<ReturnType<typeof requireNodeSqlite>["DatabaseSync"]>;
type Started = { runId: string; sessionKey: string; clientMessageId: string; text: string; type?: string };

let db: Db;
let services: Array<{ stop: () => void }>;

function transcriptPath(sessionKey: string): string {
  return path.join(mocks.sessionsDir, `${sessionKey.replaceAll(":", "-")}.jsonl`);
}

/** The queue as one gateway process runs it, with every turn it starts. */
function boot() {
  const store = createSessionInputQueueStore(db);
  const started: Started[] = [];
  const answered = new Map<string, () => void>();
  const service = createGatewaySessionInputDeliveryService({
    store,
    logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    processStartedAt: Date.now(),
    subagent: {
      // As `agent.wait` answers: the run's own result, or its events, whichever comes first.
      waitForRun: async ({ runId, timeoutMs }) => {
        const result = new Promise<"ok">((resolve) => answered.set(runId, () => resolve("ok")));
        const ended = await Promise.race([result, waitForAgentJob({ runId, timeoutMs: timeoutMs ?? 30_000 })]);
        if (ended === "ok") {
          return { status: "ok" as const };
        }
        return ended
          ? { status: ended.status, waitExpired: false, ...(ended.error ? { error: ended.error } : {}) }
          : { status: "timeout" as const, waitExpired: true };
      },
    },
    runFromStoredAuthority: async (params) => {
      const run: Started = {
        runId: params.idempotencyKey ?? "",
        sessionKey: params.sessionKey,
        clientMessageId: params.clientMessageId ?? "",
        text: params.message,
        ...(params.inputSystemEntry ? { type: params.inputSystemEntry.type } : {}),
      };
      started.push(run);
      // The turn writes its message, with the reply guidance, before it calls the model.
      const lines = [run.clientMessageId, `${run.clientMessageId}:team-chat-guidance`].map((id) => ({
        type: "message",
        timestamp: new Date().toISOString(),
        message: { role: "user", content: params.message, clientMessageId: id },
      }));
      fs.appendFileSync(transcriptPath(params.sessionKey), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
      lifecycle(run.runId, { phase: "start" });
      return { runId: run.runId };
    },
  });
  service.start();
  services.push(service);
  return {
    service,
    store,
    started,
    /** The run ends and its result is in, as an error reply's is too. */
    end: async (run: Started | undefined, data: Record<string, unknown>) => {
      lifecycle(run?.runId ?? "", data);
      answered.get(run?.runId ?? "")?.();
      await vi.advanceTimersByTimeAsync(2_000);
    },
  };
}

function lifecycle(runId: string, data: Record<string, unknown>): void {
  emitAgentEvent({ runId, stream: "lifecycle", data });
}

function teammateMessage(key: string, headline: string, target = TARGET): DeliverSessionInputParams {
  return {
    sessionKey: target,
    idempotencyKey: key,
    steerMode: "interrupt",
    input: {
      kind: "user",
      text: `Please check ${headline}.`,
      inputProvenance: { kind: "inter_session", sourceSessionKey: SENDER, sourceTool: "teammate", origin: "operator" },
      teamChat: {
        record: {
          threadId: "thread-1",
          replyId: key,
          headline,
          fromAgentId: "main",
          fromSessionKey: SENDER,
          toAgentId: "main",
          toSessionKey: target,
          deliveryMode: "wake",
          direction: "incoming",
        },
      },
    },
  };
}

type LeaseRow = { lease_owner: string | null; lease_expires_at: number | null };

function leaseOf(deliveryId: string): LeaseRow | undefined {
  return db
    .prepare("SELECT lease_owner, lease_expires_at FROM session_input_queue WHERE delivery_id = ?")
    .get(deliveryId) as LeaseRow | undefined;
}

const waits = (run: Started | undefined): void => {
  // An attempt's own failure is no end of the run.
  lifecycle(run?.runId ?? "", { phase: "attempt_error", error: "Overloaded" });
  lifecycle(run?.runId ?? "", { phase: "provider_wait", text: "Claude is overloaded." });
};
const failed = { phase: "error", error: "Claude is still overloaded after a second try." };
const partway = { phase: "error", error: "Overloaded", overloadedEnd: "partway" };
const atOnce = { phase: "error", error: "Overloaded", overloadedEnd: "at-once" };

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  mocks.halted.clear();
  mocks.append.mockClear();
  mocks.sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-input-overload-"));
  for (const key of [SENDER, TARGET, LEAD, OWN_CHAT]) {
    fs.writeFileSync(transcriptPath(key), `${JSON.stringify({ type: "session", id: key.replaceAll(":", "-") })}\n`);
  }
  db = new (requireNodeSqlite().DatabaseSync)(":memory:");
  migratePlayerOneDb(db);
  services = [];
});

afterEach(() => {
  for (const service of services) {
    service.stop();
  }
  db.close();
  vi.useRealTimers();
  fs.rmSync(mocks.sessionsDir, { recursive: true, force: true });
});

describe("a teammate's message whose turn waits out an overloaded provider", () => {
  it("keeps its lease through the wait, and the next message stays behind it", async () => {
    const gateway = boot();
    const first = await gateway.service.deliver(teammateMessage("m-1", "the build"));
    await vi.advanceTimersByTimeAsync(2_000);
    const second = await gateway.service.deliver(teammateMessage("m-2", "the tests"));
    waits(gateway.started[0]);

    for (let waited = 0; waited < 95_000; waited += 5_000) {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(leaseOf(first.deliveryId)?.lease_owner).toBeTruthy();
      expect(leaseOf(first.deliveryId)?.lease_expires_at ?? 0).toBeGreaterThan(Date.now());
      // Nothing another process could claim either.
      expect(gateway.store.countReadyHeads({ now: Date.now() })).toBe(0);
    }
    expect(gateway.started.map((run) => run.clientMessageId)).toEqual(["m-1"]);

    await gateway.end(gateway.started[0], { phase: "end" });
    expect(leaseOf(first.deliveryId)).toBeUndefined();
    expect(gateway.started.map((run) => run.clientMessageId)).toEqual(["m-1", "m-2"]);
    await gateway.end(gateway.started[1], { phase: "end" });
    expect(leaseOf(second.deliveryId)).toBeUndefined();
    // Both answered: each ran once, and the sender heard nothing.
    expect(gateway.started).toHaveLength(2);
  });

  it("tells the sender once when the second try fails too, and does not run the message again", async () => {
    const gateway = boot();
    await gateway.service.deliver(teammateMessage("m-1", "the build"));
    await vi.advanceTimersByTimeAsync(2_000);
    waits(gateway.started[0]);
    await vi.advanceTimersByTimeAsync(60_000);
    await gateway.end(gateway.started[0], failed);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(gateway.started.map((run) => [run.sessionKey, run.type])).toEqual([
      [TARGET, undefined],
      [SENDER, "team-chat-undelivered"],
    ]);
    // The notice's own turn fails in the same way, and sends no notice of its own.
    waits(gateway.started[1]);
    await gateway.end(gateway.started[1], failed);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gateway.started).toHaveLength(2);
  });

  it("tells the sender of each message that fails, since each run has its own notice", async () => {
    const gateway = boot();
    for (const key of ["m-1", "m-2"]) {
      await gateway.service.deliver(teammateMessage(key, "the build"));
      await vi.advanceTimersByTimeAsync(2_000);
      waits(gateway.started.at(-1));
      await gateway.end(gateway.started.at(-1), failed);
      expect(gateway.started.at(-1)?.type).toBe("team-chat-undelivered");
      await gateway.end(gateway.started.at(-1), { phase: "end" });
    }

    expect(gateway.started.map((run) => run.sessionKey)).toEqual([TARGET, SENDER, TARGET, SENDER]);
  });

  it.each([
    ["stopped partway", partway, "its turn stopped partway: the AI provider was overloaded. Arc"],
    ["had done nothing yet", atOnce, "got no answer: the AI provider was overloaded. Arc"],
  ] as const)("tells the sender once when the turn %s, with no wait", async (_what, ending, words) => {
    const gateway = boot();
    await gateway.service.deliver(teammateMessage("m-1", "the build"));
    await vi.advanceTimersByTimeAsync(2_000);
    await gateway.end(gateway.started[0], { ...ending });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(gateway.started.map((run) => [run.sessionKey, run.type])).toEqual([
      [TARGET, undefined],
      [SENDER, "team-chat-undelivered"],
    ]);
    expect(gateway.started[1]?.text).toContain(words);
  });

  it.each([
    ["had begun its work", partway],
    ["had done nothing", atOnce],
  ] as const)("tells it of the failed second try alone when that try %s", async (_what, ending) => {
    const gateway = boot();
    await gateway.service.deliver(teammateMessage("m-1", "the build"));
    await vi.advanceTimersByTimeAsync(2_000);
    waits(gateway.started[0]);
    await gateway.end(gateway.started[0], { ...ending });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(gateway.started.slice(1).map((run) => run.text)).toEqual([expect.stringContaining("a second try")]);
  });

  // The lead's line, as `gateway/session-end-notices.ts` queues it when the run dies.
  describe.each([
    ["after a wait", true, failed],
    ["partway", false, partway],
    ["before it did anything", false, atOnce],
  ] as const)("a turn that an overload ended %s", (_end, waited, ending) => {
    it.each([
      ["a sender that leads the target gets one notice, the line about the run when that is first", SENDER, true, 1],
      ["a sender that leads the target gets one notice, this one when it is first", SENDER, false, 1],
      ["a sender that does not lead the target gets this one beside the lead's line", LEAD, true, 2],
    ] as const)("%s", async (_name, lead, lineFirst, notices) => {
      const gateway = boot();
      await gateway.service.deliver(teammateMessage("m-1", "the build"));
      await vi.advanceTimersByTimeAsync(2_000);
      const run = gateway.started[0];
      if (waited) {
        waits(run);
      }
      const line: DeliverSessionInputParams = {
        sessionKey: lead,
        idempotencyKey: sessionEndIdempotencyKey({
          sessionKey: TARGET,
          runId: run?.runId ?? "",
          outcome: "died",
          at: Date.now(),
        }),
        input: { kind: "system", type: "session-end", text: "The session died: its run failed." },
      };
      if (lineFirst) {
        await gateway.service.deliver(line);
      }
      await gateway.end(run, { ...ending });
      if (!lineFirst) {
        // No throw: the lead's line counts as told, and what follows it goes on (`noticeGatewaySessionEnd`).
        expect((await gateway.service.deliver(line)).status).toBe("duplicate");
      }
      await vi.advanceTimersByTimeAsync(5_000);

      const told = gateway.started.slice(1);
      expect(told).toHaveLength(notices);
      expect(told.filter((turn) => turn.sessionKey === SENDER).map((turn) => turn.type)).toEqual([
        lead === SENDER && lineFirst ? "session-end" : "team-chat-undelivered",
      ]);
    });
  });

  // The target messaged its lead in the run that then failed: for any other death, its lead's line starts no turn.
  describe("a lead whose own message got no answer, from a target that had reported to it in that run", () => {
    /** The target's end as the gateway tells it, with a line that starts no turn written straight to the transcript. */
    async function targetDied(gateway: ReturnType<typeof boot>, runId: string, unanswered: boolean) {
      const told = new Set<string>();
      return await noticeSessionEnd(
        {
          sessionKey: TARGET,
          outcome: "died",
          died: "run-failed",
          at: Date.now(),
          runId,
          startedBy: { sessionKey: SENDER, ...(unanswered ? { unanswered: true as const } : {}) },
        },
        {
          readRow: (key) =>
            key === TARGET ? { parentSessionKey: SENDER, startedAt: T0, lastReportedAt: Date.now() } : {},
          toldElsewhere: () => false,
          pendingWork: async () => [],
          claimOnce: (key) => !told.has(key) && Boolean(told.add(key)),
          releaseClaim: (key) => {
            told.delete(key);
          },
          wake: async (notice) => {
            await gateway.service.deliver({
              sessionKey: notice.leadKey,
              idempotencyKey: notice.idempotencyKey,
              input: { kind: "system", type: "session-end", text: notice.text, data: notice.data },
            });
          },
          write: async (notice) => {
            const message = { role: "user", content: notice.text, idempotencyKey: notice.idempotencyKey };
            const line = { type: "message", timestamp: new Date().toISOString(), message };
            fs.appendFileSync(transcriptPath(notice.leadKey), `${JSON.stringify(line)}\n`);
          },
        },
      );
    }

    const turnsOfLead = (gateway: ReturnType<typeof boot>) =>
      gateway.started.filter((run) => run.sessionKey === SENDER).map((run) => run.type);

    it.each([
      ["the line about its run is first", true, "session-end"],
      ["the notice is first", false, "team-chat-undelivered"],
    ] as const)("is woken once when %s", async (_order, lineFirst, type) => {
      const gateway = boot();
      await gateway.service.deliver(teammateMessage("m-1", "the build"));
      await vi.advanceTimersByTimeAsync(2_000);
      const run = gateway.started[0];
      const runId = run?.runId ?? "";
      waits(run);
      if (lineFirst) {
        expect((await targetDied(gateway, runId, true)).tell).toBe(true);
      }
      await gateway.end(run, failed);
      if (!lineFirst) {
        await targetDied(gateway, runId, true);
      }
      await vi.advanceTimersByTimeAsync(60_000);

      expect(turnsOfLead(gateway)).toEqual([type]);
    });

    it("gets a line and no turn when the target died of something else", async () => {
      const gateway = boot();
      await gateway.service.deliver(teammateMessage("m-1", "the build"));
      await vi.advanceTimersByTimeAsync(2_000);
      const run = gateway.started[0];
      await targetDied(gateway, run?.runId ?? "", false);
      await gateway.end(run, { phase: "error", error: "Bad request" });
      await vi.advanceTimersByTimeAsync(60_000);

      expect(turnsOfLead(gateway)).toEqual([]);
      expect(fs.readFileSync(transcriptPath(SENDER), "utf-8")).toContain("its run failed");
    });
  });

  it.each([
    ["after a wait", true, failed, "its turn did not finish"],
    ["with no wait", false, atOnce, "got no answer"],
  ] as const)(
    "writes the notice once into a halted sender's chat, and starts no turn, %s",
    async (_when, waited, end, words) => {
      const gateway = boot();
      await gateway.service.deliver(teammateMessage("m-1", "the build"));
      await vi.advanceTimersByTimeAsync(2_000);
      mocks.halted.add(SENDER);
      if (waited) {
        waits(gateway.started[0]);
      }
      await gateway.end(gateway.started[0], { ...end });
      await vi.advanceTimersByTimeAsync(60_000);

      expect(gateway.started.map((run) => run.sessionKey)).toEqual([TARGET]);
      expect(mocks.append).toHaveBeenCalledOnce();
      expect(mocks.append.mock.calls[0]?.[0]).toMatchObject({
        sessionKey: SENDER,
        type: "team-chat-undelivered",
        text: expect.stringContaining(words),
      });

      // Resumed: nothing is left in the queue to tell it a second time.
      mocks.halted.clear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(gateway.started).toHaveLength(1);
      expect(mocks.append).toHaveBeenCalledOnce();
    },
  );

  it.each([
    [
      "tells nobody when the second try found every account cooling and the session waits for the reset",
      TARGET,
      60,
      [],
    ],
    ["tells the sender of the same failure in a chat that does not wait for it", OWN_CHAT, 60, [SENDER]],
    ["tells the sender when the reset it names has passed", TARGET, 0, [SENDER]],
  ] as const)("%s", async (_name, target, resetInMinutes, told) => {
    const gateway = boot();
    await gateway.service.deliver(teammateMessage("m-1", "the build", target));
    await vi.advanceTimersByTimeAsync(2_000);
    waits(gateway.started[0]);
    await gateway.end(gateway.started[0], { ...failed, cooldownResetAt: Date.now() + resetInMinutes * 60_000 });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(gateway.started.map((run) => run.sessionKey)).toEqual([target, ...told]);
  });

  it("runs the target's next message while a halted sender's notice still waits for that chat", async () => {
    mocks.append.mockImplementationOnce(() => new Promise(() => {}));
    const gateway = boot();
    await gateway.service.deliver(teammateMessage("m-1", "the build"));
    await vi.advanceTimersByTimeAsync(2_000);
    await gateway.service.deliver(teammateMessage("m-2", "the tests"));
    mocks.halted.add(SENDER);
    await gateway.end(gateway.started[0], { ...atOnce });

    expect(mocks.append).toHaveBeenCalledOnce();
    expect(gateway.started.map((run) => run.clientMessageId)).toEqual(["m-1", "m-2"]);
  });

  it.each([
    ["it was answered", true, { phase: "end" }],
    ["someone stopped the turn", true, { phase: "end", aborted: true }],
    ["the turn failed without a wait", false, { phase: "error", error: "Bad request" }],
  ] as const)("tells nobody when %s", async (_why, waited, end) => {
    const gateway = boot();
    await gateway.service.deliver(teammateMessage("m-1", "the build"));
    await vi.advanceTimersByTimeAsync(2_000);
    if (waited) {
      waits(gateway.started[0]);
    }
    await gateway.end(gateway.started[0], { ...end });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(gateway.started.map((run) => run.sessionKey)).toEqual([TARGET]);
  });

  it("is not run again by the queue after a restart during the wait: the restart's own entry continues it", async () => {
    const before = boot();
    const sent = await before.service.deliver(teammateMessage("m-1", "the build"));
    await vi.advanceTimersByTimeAsync(2_000);
    waits(before.started[0]);
    await vi.advanceTimersByTimeAsync(20_000);
    before.service.stop();

    const after = boot();
    // As `gateway/active-runs.ts` queues it at boot, for the run it found cut short.
    await after.service.deliver({
      sessionKey: TARGET,
      idempotencyKey: "gateway-restart-1",
      consumeOnClaim: true,
      input: { kind: "system", type: "gateway-restart", text: "The gateway restarted." },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(after.started.filter((run) => run.type === "gateway-restart")).toHaveLength(1);
    await after.end(
      after.started.find((run) => run.type === "gateway-restart"),
      { phase: "end" },
    );
    await vi.advanceTimersByTimeAsync(60_000);

    expect(after.started.map((run) => run.type)).toEqual(["gateway-restart"]);
    expect(leaseOf(sent.deliveryId)).toBeUndefined();
    const written = fs.readFileSync(transcriptPath(TARGET), "utf-8").split("Please check the build.").length - 1;
    // Its message and that message's guidance line, both from the one turn.
    expect(written).toBe(2);
  });
});
