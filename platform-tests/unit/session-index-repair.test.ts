import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  stateDir: "",
  store: {} as Record<string, { sessionId?: string }>,
  rows: [] as Array<Record<string, unknown>>,
  repair: vi.fn(),
  emit: vi.fn(),
}));

vi.mock("../../runtime/src/canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneStateDir: () => fixture.stateDir,
}));
vi.mock("../../runtime/src/sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadSessionStore: async () => fixture.store,
  parseAgentIdFromKey: (key: string) => key.split(":")[1] || "main",
}));

vi.mock("../../runtime/src/chat-catalog/session-index.js", () => ({
  sessionIndexList: () => fixture.rows,
  sessionIndexRepairSessionIds: fixture.repair,
}));

vi.mock("../../runtime/src/infra/domain-events/publishers.js", async (importOriginal) => ({
  // importOriginal plus overrides: the seam carries the whole bus, the
  // publishers and the store, and a factory naming only what this file stubs
  // would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: fixture.emit,
}));

import { createSessionIndexRepairTool } from "../../runtime/src/agents/tools/sessions/session-index-repair.js";

const SESSION_KEY = "agent:main:aa:repair-me";
const SESSION_ID = "session-repair";

function catalogueRow() {
  return {
    sessionKey: SESSION_KEY,
    sessionId: null,
    agentId: "main",
    messageCount: 12,
    title: "Repair me",
    createdAt: "2026-07-01T00:00:00.000Z",
  };
}

function transcriptPath() {
  return join(fixture.stateDir, "agents", "main", "sessions", `${SESSION_ID}.jsonl`);
}

describe("oc_session_index_repair catalogue authority", () => {
  beforeEach(() => {
    fixture.stateDir = mkdtempSync(join(tmpdir(), "player-one-session-repair-"));
    fixture.store = { [SESSION_KEY]: { sessionId: SESSION_ID } };
    fixture.rows = [catalogueRow()];
    fixture.repair.mockReset();
    fixture.repair.mockReturnValue({ processed: 1, updated: 1, missing: 0 });
    fixture.emit.mockReset();
  });

  afterEach(() => {
    rmSync(fixture.stateDir, { recursive: true, force: true });
  });

  it("proposes a repair only when the runtime transcript is proven present", async () => {
    const pathname = transcriptPath();
    mkdirSync(join(pathname, ".."), { recursive: true });
    writeFileSync(pathname, '{"type":"session","id":"session-repair"}\n');

    const result = await createSessionIndexRepairTool().execute("dry-run", { apply: false });

    expect(result).toMatchObject({
      status: "ok",
      dryRun: true,
      totals: { proposedCount: 1, probeErrorCount: 0 },
      proposed: [expect.objectContaining({ sessionKey: SESSION_KEY, newSessionId: SESSION_ID })],
    });
    expect(fixture.repair).not.toHaveBeenCalled();
  });

  it("treats authoritative transcript absence as already gone, not a probe error", async () => {
    const result = await createSessionIndexRepairTool().execute("dry-run", { apply: false });

    expect(result).toMatchObject({
      status: "ok",
      totals: { proposedCount: 0, probeErrorCount: 0 },
      skipped: {
        preview: [expect.objectContaining({
          sessionKey: SESSION_KEY,
          reason: "transcript-already-absent",
        })],
      },
    });
  });

  it("blocks apply when the transcript path cannot be verified as a file", async () => {
    mkdirSync(transcriptPath(), { recursive: true });

    const result = await createSessionIndexRepairTool().execute("apply", { apply: true });

    expect(result).toMatchObject({
      status: "error",
      error: "transcript_probe_failed",
      totals: { probeErrorCount: 1 },
    });
    expect(fixture.repair).not.toHaveBeenCalled();
    expect(fixture.emit).not.toHaveBeenCalled();
  });

  it("blocks apply when the transcript header names another generation", async () => {
    const pathname = transcriptPath();
    mkdirSync(join(pathname, ".."), { recursive: true });
    writeFileSync(pathname, '{"type":"session","id":"different-generation"}\n');

    const result = await createSessionIndexRepairTool().execute("apply", { apply: true });

    expect(result).toMatchObject({
      status: "error",
      error: "transcript_probe_failed",
      probeErrors: [expect.objectContaining({ code: "HEADER_MISMATCH" })],
    });
    expect(fixture.repair).not.toHaveBeenCalled();
  });

  it("repairs only 1p.db catalogue rows and emits one bounded refresh event", async () => {
    const pathname = transcriptPath();
    mkdirSync(join(pathname, ".."), { recursive: true });
    writeFileSync(pathname, '{"type":"session","id":"session-repair"}\n');

    const result = await createSessionIndexRepairTool().execute("apply", { apply: true });

    expect(result).toMatchObject({ status: "ok", dryRun: false });
    expect(fixture.repair).toHaveBeenCalledWith([{
      sessionKey: SESSION_KEY,
      sessionId: SESSION_ID,
      agentId: "main",
    }]);
    expect(fixture.emit).toHaveBeenCalledWith("*", {
      action: "reindex",
      sessionKeys: [SESSION_KEY],
      updated: 1,
    });
  });
});
