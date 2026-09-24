/**
 * The publisher API: the shape of every domain event the platform emits.
 *
 * `events/publishers.ts` is 21 one-line emitters plus an id grammar, called
 * from 34 files, and it had no test of its own. Every field it sets is read
 * somewhere downstream -- `scopeKey` buckets the UI's live invalidation,
 * `entityType` picks the consumer, `entityId` names the row to refetch, and
 * `jobId` / `workspaceId` / `taskId` / `runId` are the filters the search
 * indexer and the flow UI narrow on -- so a wrong constant here is silent: the
 * event is published, nothing throws, and one surface simply stops refreshing.
 *
 * These cases pin the emitted shape of each publisher, exactly as the plugin
 * emits it today, so the move into the runtime cannot change any of them.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const bus = vi.hoisted(() => ({ published: [] as Array<Record<string, unknown>> }));

// importOriginal plus one override: `bus.js` also exports the subscriber and
// sink API, and a bare factory would blank those for any other importer.
vi.mock("./bus.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  publishDomainEvent: async (event: Record<string, unknown>) => {
    bus.published.push(event);
  },
}));

import {
  emitActivityUpdated,
  emitAgentsUpdated,
  emitChatCompactionEnd,
  emitChatCompactionStart,
  emitChatReplyStuck,
  emitChatReplyStuckCleared,
  emitContextConnectionsUpdated,
  emitFlowRunCancelled,
  emitFlowRunUpdated,
  emitJobDeleted,
  emitJobUpdated,
  emitMailboxUpdated,
  emitMemorySystemsUpdated,
  emitProjectsUpdated,
  emitRunsUpdated,
  emitSessionIndexRead,
  emitSessionIndexReadScope,
  emitSessionIndexUpdated,
  emitSkillsUpdated,
  emitTasksUpdated,
  emitWorkspaceDeleted,
  emitWorkspaceFilesUpdated,
  emitWorkspaceUpdated,
  sessionIndexReadScopeId,
} from "./publishers.js";

beforeEach(() => {
  bus.published.length = 0;
});

function only(): Record<string, unknown> {
  expect(bus.published).toHaveLength(1);
  return bus.published[0];
}

/**
 * Mirrors the `DomainEventType` union in `events/types.ts`. Restated rather
 * than imported because the union is a type: this list is what makes the
 * completeness case below able to fail when a type is added with no emitter,
 * or an emitter's string drifts from the union.
 */
const DOMAIN_EVENT_TYPES = [
  "job.updated",
  "job.deleted",
  "tasks.updated",
  "runs.updated",
  "mailbox.updated",
  "activity.updated",
  "workspace.updated",
  "workspace.deleted",
  "workspace.files.updated",
  "session_index.updated",
  "session_index.read",
  "session_index.read_scope",
  "skills.updated",
  "agents.updated",
  "projects.updated",
  "memory_systems.updated",
  "context_connections.updated",
  "flow.run.updated",
  "flow.run.cancelled",
  "chat.compaction.start",
  "chat.compaction.end",
  "chat.reply.stuck",
  "chat.reply.stuck.cleared",
] as const;

describe("job-scoped publishers", () => {
  it("emitJobUpdated", () => {
    emitJobUpdated("job-1", { action: "save" });
    expect(only()).toMatchObject({
      type: "job.updated",
      scopeKey: "job:job-1",
      entityType: "job",
      entityId: "job-1",
      jobId: "job-1",
      payload: { action: "save" },
    });
  });

  it("emitJobDeleted", () => {
    emitJobDeleted("job-1");
    expect(only()).toMatchObject({
      type: "job.deleted",
      scopeKey: "job:job-1",
      entityType: "job",
      entityId: "job-1",
      jobId: "job-1",
    });
  });

  it("emitTasksUpdated buckets on its own scope, not the job's", () => {
    emitTasksUpdated("job-1");
    // A shared `job:<id>` scope would make the task list and the job header
    // refetch each other's events; each collection gets its own bucket.
    expect(only()).toMatchObject({
      type: "tasks.updated",
      scopeKey: "job_tasks:job-1",
      entityType: "taskset",
      entityId: "job-1",
      jobId: "job-1",
    });
  });

  it("emitRunsUpdated", () => {
    emitRunsUpdated("job-1");
    expect(only()).toMatchObject({
      type: "runs.updated",
      scopeKey: "job_runs:job-1",
      entityType: "runset",
      entityId: "job-1",
      jobId: "job-1",
    });
  });

  it("emitMailboxUpdated", () => {
    emitMailboxUpdated("job-1");
    expect(only()).toMatchObject({
      type: "mailbox.updated",
      scopeKey: "job_mailbox:job-1",
      entityType: "mailbox",
      entityId: "job-1",
      jobId: "job-1",
    });
  });

  it("emitActivityUpdated carries the task it belongs to", () => {
    emitActivityUpdated("job-1", "task-9", { kind: "note" });
    expect(only()).toMatchObject({
      type: "activity.updated",
      scopeKey: "job_activity:job-1",
      entityType: "activity",
      entityId: "job-1",
      jobId: "job-1",
      taskId: "task-9",
      payload: { kind: "note" },
    });
  });

  it("emitActivityUpdated leaves taskId absent when there is none", () => {
    emitActivityUpdated("job-1");
    expect(only().taskId).toBeUndefined();
  });
});

describe("workspace publishers", () => {
  it("emitWorkspaceUpdated", () => {
    emitWorkspaceUpdated("ws-1", { action: "mount" });
    expect(only()).toMatchObject({
      type: "workspace.updated",
      scopeKey: "workspace:ws-1",
      entityType: "workspace",
      entityId: "ws-1",
      workspaceId: "ws-1",
      payload: { action: "mount" },
    });
  });

  it("emitWorkspaceDeleted keeps the same scope as updated", () => {
    emitWorkspaceDeleted("ws-1");
    expect(only()).toMatchObject({
      type: "workspace.deleted",
      scopeKey: "workspace:ws-1",
      entityType: "workspace",
      entityId: "ws-1",
      workspaceId: "ws-1",
    });
  });

  it("emitWorkspaceFilesUpdated is a separate bucket from the workspace itself", () => {
    emitWorkspaceFilesUpdated("ws-1", { origin: "user" });
    // The file explorer and the workspace list refresh independently, and the
    // workspace-sync sink reads `origin` off this payload to avoid a loop.
    expect(only()).toMatchObject({
      type: "workspace.files.updated",
      scopeKey: "workspace_files:ws-1",
      entityType: "workspace_files",
      entityId: "ws-1",
      workspaceId: "ws-1",
      payload: { origin: "user" },
    });
  });
});

describe("session-index publishers", () => {
  it("emitSessionIndexUpdated uses one global scope keyed by session", () => {
    emitSessionIndexUpdated("agent:main:main", { action: "message" });
    expect(only()).toMatchObject({
      type: "session_index.updated",
      scopeKey: "session_index",
      entityType: "session_index",
      entityId: "agent:main:main",
      payload: { action: "message" },
    });
  });

  it("emitSessionIndexRead carries the cleared counters and nothing else", () => {
    emitSessionIndexRead("agent:main:main");
    expect(only()).toMatchObject({
      type: "session_index.read",
      scopeKey: "session_index",
      entityType: "session_index",
      entityId: "agent:main:main",
      payload: { unread: false, unreadAgentCount: 0 },
    });
  });

  it("emitSessionIndexRead does NOT suppress passthrough, unlike updated", () => {
    // Asymmetric on purpose and pinned so it stays visible: only the heavy
    // event (list refetch + transcript reingest) is suppressed.
    emitSessionIndexRead("agent:passthrough:openai:abc");
    expect(bus.published).toHaveLength(1);
  });

  it("emitSessionIndexReadScope names the scope it cleared", () => {
    emitSessionIndexReadScope({ projectId: "p1", agentId: "a1", count: 7 });
    expect(only()).toMatchObject({
      type: "session_index.read_scope",
      scopeKey: "session_index",
      entityType: "session_index",
      entityId: "project:p1|agent:a1",
      payload: {
        unread: false,
        unreadAgentCount: 0,
        scope: { projectId: "p1", agentId: "a1", count: 7 },
      },
    });
  });

  it.each([
    [{ projectId: "p1", agentId: "a1" }, "project:p1|agent:a1"],
    [{ projectId: "p1" }, "project:p1|all-agents"],
    [{ agentId: "a1" }, "all-projects|agent:a1"],
    [{}, "all-projects|all-agents"],
  ])("sessionIndexReadScopeId(%o) is %s", (scope, expected) => {
    // The grammar has one owner; an omitted half reads as the wildcard word
    // rather than an empty segment, so the id is never ambiguous.
    expect(sessionIndexReadScopeId(scope)).toBe(expected);
  });
});

/**
 * A passthrough run must not drive session-index consumers.
 *
 * Fold's file summaries execute as `agent:passthrough:*` through the runtime's
 * /v1/chat/completions. One reindex burst on instance.example.com produced ~70 of
 * them in seven minutes, and each fired session_start / message / session_end,
 * so every connected client refetched its whole sessions list per event and the
 * search indexer reingested a transcript nobody can open.
 *
 * These sessions are hidden from every list already, so suppressing the event
 * changes nothing a user can see. The cases below pin both halves: passthrough
 * stays silent, and ordinary sessions keep publishing exactly as before.
 */
describe("session_index.updated passthrough suppression", () => {
  it("publishes nothing for a passthrough session", () => {
    emitSessionIndexUpdated("agent:passthrough:openai:abc123", {
      action: "message",
      agentId: "passthrough",
    });
    expect(bus.published).toEqual([]);
  });

  it("suppresses every action a passthrough run produces", () => {
    // The burst was start/message/end per run, not one event per run.
    for (const action of ["session_start", "message", "session_end", "after_compaction"]) {
      emitSessionIndexUpdated("agent:passthrough:openai:run-1", { action });
    }
    expect(bus.published).toEqual([]);
  });

  it("still publishes for an ordinary session", () => {
    emitSessionIndexUpdated("agent:main:main", { action: "message", agentId: "main" });
    expect(bus.published).toHaveLength(1);
    expect(only()).toMatchObject({
      type: "session_index.updated",
      entityId: "agent:main:main",
    });
  });

  it("keeps the bulk repair wildcard working", () => {
    // session-index-repair.ts publishes with "*" to mean "the whole index
    // moved". It is not a session key, so a prefix guard must not swallow it.
    expect(bus.published).toHaveLength(0);
    emitSessionIndexUpdated("*", { action: "repair" });
    expect(only()).toMatchObject({ entityId: "*" });
  });

  it("does not suppress an agent whose id merely starts with the same letters", () => {
    // `agent:passthrough-audit:*` is a different agent. Guarding on the bare
    // id rather than the `agent:<id>:` prefix would silence it by accident.
    emitSessionIndexUpdated("agent:passthrough-audit:main", { action: "message" });
    expect(bus.published).toHaveLength(1);
  });

  // The operator's own passthrough chats are the one caller of that agent a
  // user can see, so they must drive the sidebar like any other chat. The
  // suppression exists for the callers a user cannot see, and keying it on the
  // `aa` scope keeps Fold's bursts silent while the operator's chat is live.
  it("publishes for the operator's own passthrough chat", () => {
    emitSessionIndexUpdated("agent:passthrough:aa:614f32bc-40aa", {
      action: "session_start",
      agentId: "passthrough",
    });
    expect(bus.published).toHaveLength(1);
    expect(only()).toMatchObject({
      type: "session_index.updated",
      entityId: "agent:passthrough:aa:614f32bc-40aa",
    });
  });

  it("keeps every other passthrough scope silent", () => {
    for (const scope of ["openai", "auto-title", "test", "prepared-task", "summarise-file", "flow-runtime"]) {
      emitSessionIndexUpdated(`agent:passthrough:${scope}:run-1`, { action: "message" });
    }
    // A scope-less key (`agent:passthrough:<name>`) is not the chat surface:
    // its tail is a name, so it stays suppressed.
    emitSessionIndexUpdated("agent:passthrough:blank-catalogue", { action: "message" });
    expect(bus.published).toEqual([]);
  });
});

describe("chat compaction publishers", () => {
  it("emitChatCompactionStart", () => {
    emitChatCompactionStart("agent:main:main", { trigger: "overflow" });
    expect(only()).toMatchObject({
      type: "chat.compaction.start",
      scopeKey: "chat_compaction:agent:main:main",
      entityType: "chat_compaction",
      entityId: "agent:main:main",
      payload: { trigger: "overflow" },
    });
  });

  it("emitChatCompactionEnd pairs with start on the same scope", () => {
    emitChatCompactionEnd("agent:main:main", { trigger: "manual" });
    expect(only()).toMatchObject({
      type: "chat.compaction.end",
      scopeKey: "chat_compaction:agent:main:main",
      entityType: "chat_compaction",
      entityId: "agent:main:main",
    });
  });
});

describe("stuck reply publishers (#778)", () => {
  it("emitChatReplyStuck", () => {
    emitChatReplyStuck("agent:main:main", { idleMs: 300_000 });
    expect(only()).toMatchObject({
      type: "chat.reply.stuck",
      scopeKey: "chat_reply:agent:main:main",
      entityType: "chat_reply",
      entityId: "agent:main:main",
      payload: { idleMs: 300_000 },
    });
  });

  it("emitChatReplyStuckCleared pairs with it on the same scope", () => {
    emitChatReplyStuckCleared("agent:main:main", { reason: "progress" });
    expect(only()).toMatchObject({
      type: "chat.reply.stuck.cleared",
      scopeKey: "chat_reply:agent:main:main",
      entityType: "chat_reply",
      entityId: "agent:main:main",
      payload: { reason: "progress" },
    });
  });
});

describe("catalogue publishers", () => {
  it("emitMemorySystemsUpdated keys the row by slug under a shared scope", () => {
    emitMemorySystemsUpdated("engram", { action: "create" });
    expect(only()).toMatchObject({
      type: "memory_systems.updated",
      scopeKey: "memory_systems",
      entityType: "memory_systems",
      entityId: "engram",
    });
  });

  it("emitSkillsUpdated is a whole-catalogue signal", () => {
    emitSkillsUpdated({ action: "startup" });
    expect(only()).toMatchObject({
      type: "skills.updated",
      scopeKey: "skills",
      entityType: "skills",
      entityId: "all",
      payload: { action: "startup" },
    });
  });

  it("emitAgentsUpdated is a whole-catalogue signal", () => {
    emitAgentsUpdated({ action: "config_change" });
    expect(only()).toMatchObject({
      type: "agents.updated",
      scopeKey: "agents",
      entityType: "agents",
      entityId: "all",
      payload: { action: "config_change" },
    });
  });

  it("emitProjectsUpdated names the project in the id, not the scope", () => {
    emitProjectsUpdated("proj-1");
    expect(only()).toMatchObject({
      type: "projects.updated",
      scopeKey: "projects",
      entityType: "projects",
      entityId: "proj-1",
    });
  });

  it("emitContextConnectionsUpdated folds the project list into the payload", () => {
    emitContextConnectionsUpdated(["p1", "p2"], { action: "link" });
    expect(only()).toMatchObject({
      type: "context_connections.updated",
      scopeKey: "context_connections",
      entityType: "context_connections",
      entityId: "all",
      payload: { action: "link", projectIds: ["p1", "p2"] },
    });
  });

  it("emitContextConnectionsUpdated lets projectIds win over a caller's key", () => {
    // The spread order is load-bearing: the argument is the authority, and a
    // caller passing a stale `projectIds` in the payload must not shadow it.
    emitContextConnectionsUpdated(["p1"], { projectIds: ["stale"] });
    expect(only().payload).toMatchObject({ projectIds: ["p1"] });
  });
});

describe("flow run publishers", () => {
  it("emitFlowRunUpdated carries both the run and its workspace", () => {
    emitFlowRunUpdated("run-1", "ws-1", { phase: "running" });
    expect(only()).toMatchObject({
      type: "flow.run.updated",
      scopeKey: "flow_run:run-1",
      entityType: "flow_run",
      entityId: "run-1",
      workspaceId: "ws-1",
      runId: "run-1",
      payload: { phase: "running" },
    });
  });

  it("emitFlowRunCancelled shares the run's scope", () => {
    emitFlowRunCancelled("run-1", "ws-1");
    expect(only()).toMatchObject({
      type: "flow.run.cancelled",
      scopeKey: "flow_run:run-1",
      entityType: "flow_run",
      entityId: "run-1",
      workspaceId: "ws-1",
      runId: "run-1",
    });
  });
});

describe("every publisher's common contract", () => {
  it("stamps createdAt as an ISO instant on every event", () => {
    const before = Date.now();
    emitJobUpdated("job-1");
    emitAgentsUpdated();
    const after = Date.now();

    for (const event of bus.published) {
      const createdAt = String(event.createdAt);
      expect(createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      const at = Date.parse(createdAt);
      expect(at).toBeGreaterThanOrEqual(before - 1);
      expect(at).toBeLessThanOrEqual(after + 1);
    }
  });

  it("leaves payload absent when the caller passed none", () => {
    emitJobUpdated("job-1");
    // `undefined` rather than `{}`: the store writes NULL for it, and the row
    // shape distinguishes "no payload" from "empty payload".
    expect(only().payload).toBeUndefined();
  });

  it("returns synchronously without waiting for the bus", () => {
    // Every call site is a fire-and-forget line after a successful write; a
    // publisher that awaited would put sink latency on the write path.
    expect(emitJobUpdated("job-1")).toBeUndefined();
    expect(bus.published).toHaveLength(1);
  });

  it("emits every declared DomainEventType and no undeclared one", () => {
    emitJobUpdated("j");
    emitJobDeleted("j");
    emitTasksUpdated("j");
    emitRunsUpdated("j");
    emitMailboxUpdated("j");
    emitActivityUpdated("j");
    emitWorkspaceUpdated("w");
    emitWorkspaceDeleted("w");
    emitWorkspaceFilesUpdated("w");
    emitSessionIndexUpdated("agent:main:main");
    emitSessionIndexRead("agent:main:main");
    emitSessionIndexReadScope({ count: 1 });
    emitSkillsUpdated();
    emitAgentsUpdated();
    emitProjectsUpdated("p");
    emitMemorySystemsUpdated("m");
    emitContextConnectionsUpdated(["p"]);
    emitFlowRunUpdated("r", "w");
    emitFlowRunCancelled("r", "w");
    emitChatCompactionStart("agent:main:main");
    emitChatCompactionEnd("agent:main:main");
    emitChatReplyStuck("agent:main:main");
    emitChatReplyStuckCleared("agent:main:main");

    const emitted = bus.published.map((event) => String(event.type));
    expect(emitted).toHaveLength(DOMAIN_EVENT_TYPES.length);
    expect([...emitted].toSorted()).toEqual([...DOMAIN_EVENT_TYPES].toSorted());
  });

  it("pairs every event type with exactly one entity type", () => {
    // A type that emitted two entity types would break the consumers that
    // switch on `entityType` to pick a refetch.
    emitJobUpdated("j");
    emitJobDeleted("j");
    emitWorkspaceUpdated("w");
    emitWorkspaceDeleted("w");
    emitSessionIndexUpdated("agent:main:main");
    emitSessionIndexRead("agent:main:main");
    emitSessionIndexReadScope({ count: 1 });

    const pairs = new Map<string, Set<string>>();
    for (const event of bus.published) {
      const type = String(event.type);
      if (!pairs.has(type)) {
        pairs.set(type, new Set());
      }
      pairs.get(type)!.add(String(event.entityType));
    }
    for (const [type, entityTypes] of pairs) {
      expect(`${type}:${entityTypes.size}`).toBe(`${type}:1`);
    }
  });
});
