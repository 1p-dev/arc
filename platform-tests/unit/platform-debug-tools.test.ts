/**
 * Chunk 14 pin: the three debug agent tools that had no suite at all --
 * `debug_session_list`, `debug_session_read` and `debug_job_trace`.
 *
 * They are an agent-facing surface: a model picks them by NAME and reacts to
 * the error strings, and they read session transcripts off disk. None of that
 * was asserted anywhere.
 *
 * The doubles name the REAL modules rather than the plugin-sdk seams these
 * files currently import through. The seams re-export with live bindings, so
 * the same doubles bite after the move -- this file needs no repointing when
 * the tools become runtime modules.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => ({
  listSessionKeys: vi.fn(),
  loadSessionMeta: vi.fn(),
  resolveSessionFile: vi.fn(),
  parseAgentIdFromKey: vi.fn(),
  findDeletedTranscriptById: vi.fn(),
  loadSessionStore: vi.fn(),
  indexDeletedSessions: vi.fn(),
  findDeletedTranscriptByTime: vi.fn(),
}));
const scripts = vi.hoisted(() => ({
  readTranscript: vi.fn(),
  readSystemPrompt: vi.fn(),
  analyseTranscriptTokens: vi.fn(),
  estimateTokens: vi.fn(),
  mapTranscriptEntryForDebug: vi.fn(),
}));
const jobs = vi.hoisted(() => ({ getJob: vi.fn() }));
const runs = vi.hoisted(() => ({ listRuns: vi.fn() }));
const tasks = vi.hoisted(() => ({ listTasks: vi.fn() }));
const acts = vi.hoisted(() => ({ listActivities: vi.fn() }));

vi.mock("../../runtime/src/sessions/session-files.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  ...files,
}));
vi.mock("../../runtime/src/sessions/transcript-read.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  ...scripts,
}));
vi.mock("../../runtime/src/jobs/store/jobs.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  ...jobs,
}));
vi.mock("../../runtime/src/jobs/store/runs.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  ...runs,
}));
vi.mock("../../runtime/src/jobs/store/tasks.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  ...tasks,
}));
vi.mock("../../runtime/src/jobs/store/activities.js", async (o) => ({
  ...(await o<Record<string, unknown>>()),
  ...acts,
}));

import { createDebugJobTraceTool } from "../../runtime/src/agents/tools/debug-job-trace.js";
import { createDebugSessionListTool } from "../../runtime/src/agents/tools/debug-session-list.js";
import { createDebugSessionReadTool } from "../../runtime/src/agents/tools/debug-session-read.js";

function parse(r: { content: Array<{ text?: string }> }): any {
  return JSON.parse(r.content[0]?.text ?? "{}");
}

beforeEach(() => {
  for (const m of [
    ...Object.values(files),
    ...Object.values(scripts),
    jobs.getJob,
    runs.listRuns,
    tasks.listTasks,
    acts.listActivities,
  ])
    m.mockReset();
});

afterEach(() => vi.restoreAllMocks());

describe("debug_session_list", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    sessionKey: "agent:main:web:a",
    sessionId: "sid",
    agentId: "main",
    label: "L",
    model: "m",
    modelProvider: "p",
    inputTokens: 1,
    outputTokens: 2,
    totalTokens: 3,
    contextTokens: 4,
    spawnedBy: "agent:main:main",
    spawnDepth: 0,
    updatedAt: 1_787_000_000_000,
    ...over,
  });

  it("is named debug_session_list", () => {
    expect(createDebugSessionListTool("main").name).toBe("debug_session_list");
  });

  it("projects the row and renders updatedAt as ISO", async () => {
    files.listSessionKeys.mockResolvedValue([row()]);
    const out = parse(await createDebugSessionListTool("main").execute("t", {}));
    expect(out.sessions[0]).toEqual({
      sessionKey: "agent:main:web:a",
      sessionId: "sid",
      agentId: "main",
      label: "L",
      model: "m",
      provider: "p",
      inputTokens: 1,
      outputTokens: 2,
      totalTokens: 3,
      contextTokens: 4,
      spawnedBy: "agent:main:main",
      spawnDepth: 0,
      updatedAt: new Date(1_787_000_000_000).toISOString(),
    });
  });

  it("falls back to displayName when the row has no label", async () => {
    files.listSessionKeys.mockResolvedValue([row({ label: undefined, displayName: "Shown" })]);
    const out = parse(await createDebugSessionListTool("main").execute("t", {}));
    expect(out.sessions[0].label).toBe("Shown");
  });

  it("shows fifty by default and reports the full total", async () => {
    files.listSessionKeys.mockResolvedValue(Array.from({ length: 60 }, () => row()));
    const out = parse(await createDebugSessionListTool("main").execute("t", {}));
    expect(out).toMatchObject({ total: 60, showing: 50 });
  });

  it("turns hoursAgo into a minUpdatedAt floor, and omits it otherwise", async () => {
    files.listSessionKeys.mockResolvedValue([]);
    const before = Date.now();
    await createDebugSessionListTool("main").execute("t", { agentId: "main", label: "x", hoursAgo: 3 });
    const arg = files.listSessionKeys.mock.calls[0]![0] as { minUpdatedAt: number };
    expect(arg).toMatchObject({ agentId: "main", labelContains: "x" });
    expect(arg.minUpdatedAt).toBeGreaterThanOrEqual(before - 3 * 3600_000 - 5_000);

    files.listSessionKeys.mockClear();
    await createDebugSessionListTool("main").execute("t", {});
    expect(files.listSessionKeys.mock.calls[0]![0]).toMatchObject({ minUpdatedAt: undefined });
  });
});

describe("debug_session_read", () => {
  it("is named debug_session_read", () => {
    expect(createDebugSessionReadTool("main").name).toBe("debug_session_read");
  });

  it("forgives the `session:` lane-id prefix people paste from indexer logs", async () => {
    // The canonical sessionKey has no `session:` prefix; the tool strips it
    // rather than failing, and the description says so.
    files.loadSessionMeta.mockResolvedValue({ sessionId: "sid" });
    files.resolveSessionFile.mockResolvedValue("/t/sid.jsonl");
    scripts.readTranscript.mockResolvedValue({ entries: [], total: 0, fileBytes: 1 });
    await createDebugSessionReadTool("main").execute("t", { sessionKey: "session:agent:main:web:a" });
    expect(files.loadSessionMeta).toHaveBeenCalledWith("agent:main:web:a");
  });

  it("refuses a transcriptFile outside an agent's sessions folder, without saying whether it exists", async () => {
    const out = parse(await createDebugSessionReadTool("main").execute("t", { transcriptFile: "/no/such.jsonl" }));
    expect(out.error).toBe("transcript_file_not_accepted");
    expect(scripts.readTranscript).not.toHaveBeenCalled();
  });

  it("falls through to a deleted transcript when the store has no entry", async () => {
    files.loadSessionMeta.mockResolvedValue(null);
    files.parseAgentIdFromKey.mockReturnValue("main");
    files.findDeletedTranscriptById.mockResolvedValue("/t/deleted.jsonl");
    scripts.readTranscript.mockResolvedValue({ entries: [], total: 0, fileBytes: 2 });
    const out = parse(
      await createDebugSessionReadTool("main").execute("t", {
        sessionKey: "agent:main:web:a",
        sessionId: "sid-x",
      }),
    );
    expect(files.findDeletedTranscriptById).toHaveBeenCalledWith("main", "sid-x");
    expect(out.transcriptFile).toBe("/t/deleted.jsonl");
  });

  it("reports session_not_found when nothing resolves", async () => {
    files.loadSessionMeta.mockResolvedValue(null);
    files.parseAgentIdFromKey.mockReturnValue(undefined);
    const out = parse(await createDebugSessionReadTool("main").execute("t", { sessionKey: "agent:main:web:gone" }));
    expect(out.error).toBe("session_not_found");
  });

  it("refuses traversal agent folders from sessionKey before looking up deleted transcripts (T-1208 P3 gap 1)", async () => {
    files.loadSessionMeta.mockResolvedValue(null);
    files.parseAgentIdFromKey.mockReturnValue("..");
    const out = parse(
      await createDebugSessionReadTool("main").execute("t", {
        sessionKey: "agent:..:x",
        sessionId: "s1",
      }),
    );
    expect(out.error).toBe("session_not_found");
    expect(files.findDeletedTranscriptById).not.toHaveBeenCalled();
  });
});

describe("debug_job_trace", () => {
  it("is named debug_job_trace", () => {
    expect(createDebugJobTraceTool().name).toBe("debug_job_trace");
  });

  it("names the job it could not find, and asks the store for nothing else", async () => {
    jobs.getJob.mockResolvedValue(null);
    const out = parse(await createDebugJobTraceTool().execute("t", { jobId: "job-9" }));
    expect(out).toEqual({ error: "not_found", message: "Job job-9 not found." });
    // The early return matters: a missing job must not fan out into run, task
    // and activity queries.
    expect(runs.listRuns).not.toHaveBeenCalled();
    expect(tasks.listTasks).not.toHaveBeenCalled();
    expect(acts.listActivities).not.toHaveBeenCalled();
  });

  it("gathers runs, tasks and activities for a job that exists", async () => {
    jobs.getJob.mockResolvedValue({ id: "job-1", title: "T" });
    runs.listRuns.mockResolvedValue([]);
    tasks.listTasks.mockResolvedValue([]);
    acts.listActivities.mockResolvedValue([]);
    files.loadSessionStore.mockResolvedValue({});
    files.indexDeletedSessions.mockResolvedValue({});
    const out = parse(await createDebugJobTraceTool().execute("t", { jobId: "job-1" }));
    expect(out.error).toBeUndefined();
    for (const spy of [runs.listRuns, tasks.listTasks, acts.listActivities]) {
      expect(spy).toHaveBeenCalledWith("job-1");
    }
  });
});
