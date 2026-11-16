import { describe, expect, it } from "vitest";
import { ARC, arcServiceDeps, memoryJournal } from "./journal.test-helpers.js";
import { isPlacedTeammate, taskEventOf, writeLifecycleTaskEvent } from "./lifecycle-events.js";
import { queryJournal } from "./service.js";

/**
 * The system-written task events: a teammate's run starting, finishing, being
 * handed off or getting stuck is on the journal's record without the agent
 * writing it, as an event at scale task, routine, and notable for stuck.
 */

const END = (data: Record<string, unknown> = {}) => ({ data: { phase: "end", ...data } });

describe("what a run's lifecycle means for the task", () => {
  it.each([
    ["a start", { data: { phase: "start" } }, "Started a task.", "routine", "active"],
    ["a clean end", END(), "Finished the task.", "routine", "completed"],
    [
      "a yield",
      END({ aborted: true, abortReason: "sessions_yield" }),
      "Handed off: paused for another task.",
      "routine",
      "waiting",
    ],
    ["a manager's stop", END({ aborted: true, abortReason: "manager_stop" }), "Stopped.", "routine", "stopped"],
    [
      "a timeout",
      END({ aborted: true, abortReason: "request_timeout" }),
      "Stuck: the run timed out.",
      "notable",
      "blocked",
    ],
    ["an error", { data: { phase: "error" } }, "Stuck: the run failed.", "notable", "failed"],
    ["an abort nothing named", END({ aborted: true }), "Stuck: the run timed out.", "notable", "blocked"],
    ["a stop reported by its stop reason alone", END({ stopReason: "aborted" }), "Stopped.", "routine", "stopped"],
  ])("%s", (_name, event, note, urgency, status) => {
    expect(taskEventOf(event)).toEqual({ note, urgency, status });
  });

  it.each(["superseded", "connection_lost", "disk_safeguard", "engram_safety", "voice_call_ended"])(
    "records nothing for a run ended by %s, which is not the task being stuck",
    (abortReason) => {
      expect(taskEventOf(END({ aborted: true, abortReason }))).toBeNull();
    },
  );

  it("records nothing for any other phase", () => {
    for (const phase of ["fallback", "attempt_error", "attempt_timeout", undefined]) {
      expect(taskEventOf({ data: { phase } })).toBeNull();
    }
  });
});

describe("writing the event", () => {
  const placed = { arcTeam: "team-build", role: "worker" };

  it("records an event at scale task, with the writer's identity, team and arc from its row", async () => {
    const { store } = memoryJournal();
    const deps = arcServiceDeps(store);
    await writeLifecycleTaskEvent(
      { sessionKey: ARC.worker1.sessionKey, entry: placed, event: { data: { phase: "start" } } },
      deps,
    );
    await writeLifecycleTaskEvent(
      {
        sessionKey: ARC.worker1.sessionKey,
        entry: placed,
        event: END({ aborted: true, abortReason: "request_timeout" }),
      },
      deps,
    );
    const result = queryJournal({ readerSessionKey: null, raw: {}, maxBytes: 100_000 }, deps);
    expect(
      result.ok && result.page.entries.map((e) => [e.kind, e.scale, e.urgency, e.status, e.who, e.arc, e.teams]),
    ).toEqual([
      ["event", "task", "notable", "blocked", "worker-one", ARC.worker1.arc, ["team-build"]],
      ["event", "task", "routine", "active", "worker-one", ARC.worker1.arc, ["team-build"]],
    ]);
  });

  it("writes nothing for the main chat, a helper or an ordinary chat, so the main chat never reads as a heartbeat", async () => {
    const { store } = memoryJournal();
    const deps = arcServiceDeps(store);
    for (const entry of [
      undefined,
      {},
      { arcTeam: "team-build" },
      { role: "worker" },
      { arcTeam: " ", role: "worker" },
    ]) {
      expect(isPlacedTeammate(entry)).toBe(false);
      await writeLifecycleTaskEvent(
        { sessionKey: ARC.main.sessionKey, entry, event: { data: { phase: "start" } } },
        deps,
      );
    }
    const result = queryJournal({ readerSessionKey: null, raw: {}, maxBytes: 100_000 }, deps);
    expect(result.ok && result.page.entries).toEqual([]);
  });

  it("is read by the same scopes as any entry: a sibling's branch never sees it", async () => {
    const { store } = memoryJournal();
    const deps = arcServiceDeps(store);
    await writeLifecycleTaskEvent(
      { sessionKey: ARC.worker1.sessionKey, entry: placed, event: { data: { phase: "start" } } },
      deps,
    );
    const read = (reader: string) => {
      const result = queryJournal({ readerSessionKey: reader, raw: { kind: "event" }, maxBytes: 100_000 }, deps);
      return result.ok ? result.page.entries.length : -1;
    };
    expect(read(ARC.worker1.sessionKey)).toBe(1);
    expect(read(ARC.manager.sessionKey)).toBe(1);
    expect(read(ARC.worker2.sessionKey)).toBe(0);
  });

  it("never throws into the run when the journal cannot be written", async () => {
    const deps = arcServiceDeps(memoryJournal().store);
    deps.store.append = async () => {
      throw new Error("disk full");
    };
    await expect(
      writeLifecycleTaskEvent(
        { sessionKey: ARC.worker1.sessionKey, entry: placed, event: { data: { phase: "start" } } },
        deps,
      ),
    ).resolves.toBeUndefined();
  });
});
