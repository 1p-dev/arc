import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const querySearchIndex = vi.hoisted(() => vi.fn());

vi.mock("../../runtime/src/search/search-indexer.js", () => ({
  querySearchIndex,
  getSearchIndexerStatus: vi.fn(),
  triggerSearchIndexerFullReindex: vi.fn(),
}));

vi.mock("../../runtime/src/gateway/loopback/client.js", () => ({
  withLoopbackGateway: vi.fn(),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));
vi.mock("../../runtime/src/gateway/loopback/subagent-backend.js", () => ({
  createPluginSubagentBackend: () => ({ run: async () => ({}), close: async () => undefined }),
  createLoopbackGatewaySubagentBackend: async () => ({
    run: async () => ({}),
    close: async () => undefined,
  }),
  shouldFallbackToLoopbackSubagent: () => false,
}));

import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import { handleSearchWithHits } from "../../runtime/src/search/context-search.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "context-search-session-groups-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  querySearchIndex.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("context_search session grouping", () => {
  it("groups hits by canonical session key and keeps at most four per chat", async () => {
    const chatA = "agent:main:aa:chat-a";
    const chatB = "agent:main:aa:chat-b";
    const hits = [
      ...Array.from({ length: 6 }, (_, index) => ({
        type: "session_message",
        session_key: chatA,
        session_title: "Documentary production",
        agent_id: "main",
        message_role: index % 2 === 0 ? "user" : "assistant",
        entry_id: `a-${index + 1}`,
        entry_ts: 1_000 + index + 1,
        seq: index + 1,
        lineage: "lineage-a",
        turn_no: index + 1,
        body: `Chat A match ${index + 1}`,
      })),
      ...Array.from({ length: 3 }, (_, index) => ({
        type: "session_message",
        session_key: chatB,
        session_title: "Export follow-up",
        agent_id: "main",
        message_role: "assistant",
        entry_id: `b-${index + 1}`,
        entry_ts: 2_000 + index + 1,
        seq: index + 1,
        lineage: "lineage-b",
        turn_no: index + 1,
        body: `Chat B match ${index + 1}`,
      })),
    ];
    querySearchIndex.mockResolvedValue({
      hits,
      query: "documentary exports",
      processingTimeMs: 1,
      limit: hits.length,
    });

    const result = await handleSearchWithHits("main", {
      keywords: "documentary exports",
      types: ["session_message"],
      limit: 7,
      providers: {
        fts5: 7,
        fold: 0,
        skills: 0,
        tools: 0,
        flows: 0,
        triggers: 0,
        forge_templates: 0,
        agents: 0,
      },
    });

    expect(querySearchIndex).toHaveBeenCalledWith(
      {
        q: "documentary exports",
        filter: 'type = "session_message"',
        limit: 28,
        workspaceIds: [],
      },
      expect.objectContaining({ timeoutMs: expect.any(Number) }),
    );
    expect(result.text.match(/^\[fts5:sessions\]$/gm)).toHaveLength(1);
    expect(result.text).toContain("2 chats, 7 matching messages");
    // A chat's heading names its agent as "agent <id>" (review of audit item A3).
    expect(result.text).toContain("- Documentary production (agent main)");
    expect(result.text).toContain("  chat: chat:main/aa/chat-a");
    expect(result.text).not.toContain(chatA);
    expect(result.text).not.toContain("lineage-a");
    expect(result.text).toContain("aroundEntry=a-1 seq=1 entryTs=1001 turnNo=1");
    expect(result.text).not.toContain(`ref: session:${chatA}@a-1`);
    expect(result.text).not.toContain("aroundEntry=a-5");
    expect(result.text).not.toContain("aroundEntry=a-6");
    expect(result.text).toContain("- Export follow-up (agent main)");
    expect(result.text).toContain("  chat: chat:main/aa/chat-b");
    expect(result.text).not.toContain(chatB);
    expect(result.text).not.toContain("lineage-b");
    expect(result.text).toContain("aroundEntry=b-3 seq=3 entryTs=2003 turnNo=3");

    expect(result.hits).toHaveLength(7);
    expect(result.hits.filter((hit) => hit.session_key === chatA)).toHaveLength(4);
    expect(result.hits[0]).toMatchObject({
      session_key: chatA,
      session_title: "Documentary production",
      entry_id: "a-1",
      entry_ts: 1001,
      seq: 1,
      lineage: "lineage-a",
      turn_no: 1,
    });

    const detailed = await handleSearchWithHits("main", {
      keywords: "documentary exports",
      types: ["session_message"],
      limit: 7,
      detail: true,
      providers: {
        fts5: 7,
        fold: 0,
        skills: 0,
        tools: 0,
        flows: 0,
        triggers: 0,
        forge_templates: 0,
        agents: 0,
      },
    });
    expect(detailed.text.match(/lineage-a/g)).toHaveLength(1);
    expect(detailed.text.match(/lineage-b/g)).toHaveLength(1);

    const noSpareCapacity = await handleSearchWithHits("main", {
      keywords: "documentary exports",
      types: ["session_message"],
      limit: 2,
      providers: {
        fts5: 2,
        fold: 0,
        skills: 0,
        tools: 0,
        flows: 0,
        triggers: 0,
        forge_templates: 0,
        agents: 0,
      },
    });
    expect(noSpareCapacity.text).toContain("2 chats, 4 matching messages");
    expect(noSpareCapacity.hits).toHaveLength(4);
    expect(noSpareCapacity.hits.filter((hit) => hit.session_key === chatA)).toHaveLength(2);
    expect(noSpareCapacity.hits.filter((hit) => hit.session_key === chatB)).toHaveLength(2);
  });
});
