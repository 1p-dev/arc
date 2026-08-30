import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const querySearchIndex = vi.hoisted(() => vi.fn());

vi.mock("../../easyclaw/src/search/search-indexer.js", () => ({
  querySearchIndex,
  getSearchIndexerStatus: vi.fn(),
  triggerSearchIndexerFullReindex: vi.fn(),
}));

vi.mock("easy/plugin-sdk/easy-gateway", () => ({
  // Full surface: this seam carries both the loopback client and the subagent
  // backends, so a factory naming only what this file stubs would blank the
  // rest for every other importer in the graph. Entries below override these.
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { closeDb, setDbPathForTests } from "easy/plugin-sdk/easy-orchestration-db";
import { createProject } from "easy/plugin-sdk/projects";
import { sessionIndexSetProjectId } from "../../easyclaw/src/chat-catalog/session-index.js";
import { handleSearchWithHits } from "../../easyclaw/src/search/context-search.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-search-project-reports-"));
  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  querySearchIndex.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("Project-scoped context_search compaction reports", () => {
  it("keeps every in-Project report anchor when report snippets are identical", async () => {
    const project = createProject({ name: "Report search" });
    const sessionKey = "agent:main:project-report-session";
    sessionIndexSetProjectId(sessionKey, project.id);
    const repeatedBody =
      "This mechanics-only report is not semantic analysis of the covered conversation. Transport proof.";
    const hits = [
      {
        type: "compaction_report",
        session_key: "agent:main:outside-session",
        entry_id: "outside-anchor",
        body: repeatedBody,
      },
      ...["anchor-one", "anchor-two", "anchor-three"].map((entryId) => ({
        type: "compaction_report",
        session_key: sessionKey,
        entry_id: entryId,
        body: repeatedBody,
      })),
    ];
    querySearchIndex.mockResolvedValue({
      hits,
      query: "transport proof",
      processingTimeMs: 1,
      limit: hits.length,
    });

    const result = await handleSearchWithHits(
      "main",
      {
        keywords: "transport proof",
        types: ["compaction_report"],
        limit: 10,
        providers: {
          fts5: 10,
          fold: 0,
          skills: 0,
          tools: 0,
          flows: 0,
          triggers: 0,
          forge_templates: 0,
          agents: 0,
        },
      },
      undefined,
      project.id,
    );

    // The Project's membership travels with the query, so the indexer ranks and limits
    // inside the authorised set rather than handing back a global page to trim (#258).
    expect(querySearchIndex).toHaveBeenCalledWith(
      {
        q: "transport proof",
        filter: 'type = "compaction_report"',
        limit: 40,
        membership: expect.objectContaining({ sessions: [sessionKey] }),
      },
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    // Citations name the chat rather than reprinting a routable session key,
    // so a worker cannot mistake provenance for a reply destination.
    const chatRef = "chat:main/project-report-session";
    const expectedPaths = [
      `${chatRef}@anchor-one (compaction_report)`,
      `${chatRef}@anchor-two (compaction_report)`,
      `${chatRef}@anchor-three (compaction_report)`,
    ];
    expect(result.hits.map((hit) => hit.path)).toEqual(expectedPaths);
    // The rendered text groups matches under one chat heading rather than
    // repeating a full path per anchor, so assert the heading plus each anchor.
    expect(result.text).toContain(`chat: ${chatRef}`);
    for (const anchor of ["anchor-one", "anchor-two", "anchor-three"]) {
      expect(result.text).toContain(`aroundEntry=${anchor}`);
    }
    expect(result.text).not.toContain("outside-anchor");
  });
});
