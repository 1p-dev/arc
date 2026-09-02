// The MAILBOX and the ACTIVITY log.
//
// The mailbox is how agents and the operator talk to each other about a job,
// and it had no direct test at all. What matters and is pinned here: the
// oldest-first ordering both surfaces are read in, the append's
// ON CONFLICT DO NOTHING (a redelivered message must not overwrite the read
// receipts it already collected), the read receipt's set semantics, and which
// call publishes.

import * as nodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../easy-db/orchestration-store.js";
import { subscribeDomainEvents } from "../../infra/domain-events/bus.js";
import type { DomainEvent } from "../../infra/domain-events/types.js";
import { appendActivity, buildActivity, listActivities } from "./activities.js";
import { appendMessage, listMessages, markMessagesRead, saveMessages } from "./mailbox.js";
import {
  dropTempStore,
  makeTempStoreDir,
  mkActivity,
  mkMessage,
  T0,
} from "./store-test-support.js";

const JOB = "job-mailbox";

let tmpDir: string;
let seen: DomainEvent[];
let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  tmpDir = makeTempStoreDir("jobs-store-mailbox");
  setOrchestrationDbPathForTests(nodePath.join(tmpDir, "test.db"));
  seen = [];
  unsubscribe = subscribeDomainEvents((event) => {
    seen.push(event);
  });
});

afterEach(() => {
  unsubscribe?.();
  unsubscribe = undefined;
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  dropTempStore(tmpDir);
});

function types(): string[] {
  return seen.map((e) => e.type);
}

describe("mailbox reads", () => {
  it("lists a job's messages oldest first", async () => {
    await appendMessage(JOB, mkMessage("b", JOB, { sentAt: "2026-08-02T00:00:00.000Z" }));
    await appendMessage(JOB, mkMessage("a", JOB, { sentAt: "2026-08-01T00:00:00.000Z" }));
    await appendMessage(JOB, mkMessage("c", JOB, { sentAt: "2026-08-03T00:00:00.000Z" }));

    expect((await listMessages(JOB)).map((m) => m.id)).toEqual(["a", "b", "c"]);
  });

  it("scopes to one job", async () => {
    await appendMessage(JOB, mkMessage("m1", JOB));
    await appendMessage("other", mkMessage("m2", "other"));

    expect((await listMessages(JOB)).map((m) => m.id)).toEqual(["m1"]);
  });

  it("round-trips every column and reads blank optional text as undefined", async () => {
    await appendMessage(
      JOB,
      mkMessage("m1", JOB, {
        taskId: "t1",
        toAgentId: "worker",
        inputNeeded: true,
        alertKind: "task_failure",
        subject: "",
        body: "the body",
        readBy: ["coord"],
      }),
    );

    const [message] = await listMessages(JOB);
    expect(message).toMatchObject({
      id: "m1",
      jobId: JOB,
      taskId: "t1",
      fromAgentId: "coord",
      toAgentId: "worker",
      inputNeeded: true,
      alertKind: "task_failure",
      body: "the body",
      readBy: ["coord"],
    });
    expect(message.subject).toBeUndefined();
  });

  it("reads inputNeeded as a boolean whatever the column holds", async () => {
    const db = getOrchestrationDb();
    const insert = db.prepare(
      `INSERT INTO messages (id, jobId, fromAgentId, inputNeeded, body, sentAt, readBy)
       VALUES (?, ?, 'coord', ?, 'b', ?, '[]')`,
    );
    insert.run("one", JOB, 1, "2026-08-01T00:00:00.000Z");
    insert.run("zero", JOB, 0, "2026-08-02T00:00:00.000Z");
    insert.run("text-true", JOB, "true", "2026-08-03T00:00:00.000Z");
    insert.run("text-one", JOB, "1", "2026-08-04T00:00:00.000Z");
    insert.run("text-other", JOB, "yes", "2026-08-05T00:00:00.000Z");

    const byId = new Map((await listMessages(JOB)).map((m) => [m.id, m.inputNeeded]));
    expect(byId.get("one")).toBe(true);
    expect(byId.get("text-true")).toBe(true);
    expect(byId.get("text-one")).toBe(true);
    expect(byId.get("zero")).toBe(false);
    expect(byId.get("text-other")).toBe(false);
  });
});

describe("appendMessage", () => {
  it("stores the message and publishes once", async () => {
    await appendMessage(JOB, mkMessage("m1", JOB));
    expect(types()).toEqual(["mailbox.updated"]);
    expect(seen[0].entityId).toBe(JOB);
  });

  it("takes the job id from the argument when the message carries none", async () => {
    await appendMessage(JOB, mkMessage("m1", JOB, { jobId: "" }));
    expect((await listMessages(JOB))[0].jobId).toBe(JOB);
  });

  it("keeps the stored row on a redelivered id -- read receipts survive", async () => {
    await appendMessage(JOB, mkMessage("m1", JOB, { body: "first", readBy: ["coord"] }));
    await markMessagesRead(JOB, ["m1"], "worker");

    await appendMessage(JOB, mkMessage("m1", JOB, { body: "second", readBy: [] }));

    const [message] = await listMessages(JOB);
    expect(message.body).toBe("first");
    expect(message.readBy.toSorted()).toEqual(["coord", "worker"]);
  });
});

describe("markMessagesRead", () => {
  beforeEach(async () => {
    await appendMessage(JOB, mkMessage("m1", JOB, { sentAt: "2026-08-01T00:00:00.000Z" }));
    await appendMessage(JOB, mkMessage("m2", JOB, { sentAt: "2026-08-02T00:00:00.000Z" }));
    seen.length = 0;
  });

  it("records the reader once per message and publishes once for the batch", async () => {
    await markMessagesRead(JOB, ["m1", "m2"], "worker");

    expect((await listMessages(JOB)).map((m) => m.readBy)).toEqual([["worker"], ["worker"]]);
    expect(types()).toEqual(["mailbox.updated"]);
  });

  it("is idempotent: reading twice does not duplicate the reader", async () => {
    await markMessagesRead(JOB, ["m1"], "worker");
    await markMessagesRead(JOB, ["m1"], "worker");

    expect((await listMessages(JOB))[0].readBy).toEqual(["worker"]);
  });

  it("appends a second reader beside the first", async () => {
    await markMessagesRead(JOB, ["m1"], "worker");
    await markMessagesRead(JOB, ["m1"], "coord");

    expect((await listMessages(JOB))[0].readBy).toEqual(["worker", "coord"]);
  });

  it("does nothing at all -- no write, no event -- for an empty id list", async () => {
    await markMessagesRead(JOB, [], "worker");
    expect((await listMessages(JOB))[0].readBy).toEqual([]);
    expect(types()).toEqual([]);
  });

  it("is scoped by job, so an id from another job is left alone", async () => {
    await appendMessage("other", mkMessage("o1", "other"));
    seen.length = 0;

    await markMessagesRead(JOB, ["o1"], "worker");

    expect((await listMessages("other"))[0].readBy).toEqual([]);
    // The publish is unconditional once the id list is non-empty: the store
    // does not check that anything matched.
    expect(types()).toEqual(["mailbox.updated"]);
  });
});

describe("saveMessages -- the bulk write", () => {
  it("replaces the job's whole mailbox and publishes once", async () => {
    await appendMessage(JOB, mkMessage("m1", JOB));
    seen.length = 0;

    await saveMessages(JOB, [
      mkMessage("m2", JOB),
      mkMessage("m3", JOB, { sentAt: "2026-08-02T00:00:00.000Z" }),
    ]);

    expect((await listMessages(JOB)).map((m) => m.id)).toEqual(["m2", "m3"]);
    expect(types()).toEqual(["mailbox.updated"]);
  });

  it("leaves another job's mailbox alone", async () => {
    await appendMessage("other", mkMessage("o1", "other"));
    await saveMessages(JOB, [mkMessage("m1", JOB)]);
    expect((await listMessages("other")).map((m) => m.id)).toEqual(["o1"]);
  });

  it("rolls back the whole batch when one row cannot be written", async () => {
    await saveMessages(JOB, [mkMessage("keep", JOB)]);
    seen.length = 0;

    await expect(
      saveMessages(JOB, [mkMessage("dup", JOB), mkMessage("dup", JOB)]),
    ).rejects.toThrow();

    expect((await listMessages(JOB)).map((m) => m.id)).toEqual(["keep"]);
    expect(types()).toEqual([]);
  });
});

describe("activities", () => {
  it("lists a job's activities oldest first", async () => {
    await appendActivity(
      JOB,
      mkActivity("b", JOB, "t1", { timestamp: "2026-08-02T00:00:00.000Z" }),
    );
    await appendActivity(
      JOB,
      mkActivity("a", JOB, "t1", { timestamp: "2026-08-01T00:00:00.000Z" }),
    );

    expect((await listActivities(JOB)).map((a) => a.id)).toEqual(["a", "b"]);
  });

  it("round-trips every column and reads a blank message as undefined", async () => {
    await appendActivity(
      JOB,
      mkActivity("a1", JOB, "t1", {
        kind: "claimed",
        agent: "worker",
        message: "",
        sessionKey: "agent:w:1",
      }),
    );

    const [activity] = await listActivities(JOB);
    expect(activity).toMatchObject({
      id: "a1",
      jobId: JOB,
      taskId: "t1",
      kind: "claimed",
      agent: "worker",
      sessionKey: "agent:w:1",
      timestamp: T0,
    });
    expect(activity.message).toBeUndefined();
  });

  it("publishes activity.updated carrying the task, the kind and the session", async () => {
    await appendActivity(
      JOB,
      mkActivity("a1", JOB, "t1", { kind: "failed", sessionKey: "agent:w:1" }),
    );

    expect(types()).toEqual(["activity.updated"]);
    expect(seen[0]).toMatchObject({
      // The activity event is scoped to the JOB (that is what the UI
      // subscribes to); the task rides along in its own field.
      entityId: JOB,
      scopeKey: `job_activity:${JOB}`,
      jobId: JOB,
      taskId: "t1",
      payload: { kind: "failed", sessionKey: "agent:w:1" },
    });
  });

  it("takes the job id from the argument when the activity carries none", async () => {
    await appendActivity(JOB, mkActivity("a1", JOB, "t1", { jobId: "" }));
    expect((await listActivities(JOB))[0].jobId).toBe(JOB);
  });

  it("builds an activity with a fresh id and a current timestamp", () => {
    const before = Date.now();
    const activity = buildActivity(JOB, "t1", "log", "coord", "note", "agent:w:1");
    const after = Date.now();

    expect(activity).toMatchObject({
      jobId: JOB,
      taskId: "t1",
      kind: "log",
      agent: "coord",
      message: "note",
      sessionKey: "agent:w:1",
    });
    expect(activity.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const stamped = Date.parse(activity.timestamp);
    expect(stamped).toBeGreaterThanOrEqual(before - 1);
    expect(stamped).toBeLessThanOrEqual(after + 1);
  });

  it("builds distinct ids and leaves the optional fields absent", () => {
    const a = buildActivity(JOB, "t1", "log", "coord");
    const b = buildActivity(JOB, "t1", "log", "coord");
    expect(a.id).not.toBe(b.id);
    expect(a.message).toBeUndefined();
    expect(a.sessionKey).toBeUndefined();
  });
});
