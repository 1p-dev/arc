import { describe, expect, it } from "vitest";
import type { SessionCatalogEntry, SessionCompactionReport } from "../gateway-client.js";
import {
  buildCompactionReportDocuments,
  buildSessionDocument,
  buildSessionMessageDocuments,
  stripInjectedContext,
} from "../session-documents.js";

describe("gateway session document mapping", () => {
  it("uses catalogue title and durable locator identity for message chunks", () => {
    const documents = buildSessionMessageDocuments({
      catalog: catalog(),
      lineage: "lineage-a",
      item: {
        role: "user",
        content: `${"x".repeat(4_100)}\n${"y".repeat(4_100)}`,
        __playerOne: { id: "entry-a", seq: 7, ts: 1_700_000_000_007, turnNo: 3 },
      },
    });

    expect(documents).toHaveLength(3);
    expect(documents[0]).toEqual(expect.objectContaining({
      id: "session_message:agent:main:test:lineage-a:7:c0",
      source_id: "agent:main:test:lineage-a:7",
      title: "Canonical title",
      session_key: "agent:main:test",
      lineage: "lineage-a",
      seq: 7,
      entry_id: "entry-a",
      entry_ts: 1_700_000_000_007,
      turn_no: 3,
      chunk_no: 0,
      chunk_count: 3,
      created_at_ts: 1_700_000_000,
      updated_at_ts: 1_700_000_000,
    }));
    expect(documents[0]).not.toHaveProperty("message_index");
    expect(documents.map((document) => document.chunk_no)).toEqual([0, 1, 2]);
  });

  it("skips typed markers, tool output and rows without reader metadata", () => {
    const base = { catalog: catalog(), lineage: "lineage-a" };
    expect(buildSessionMessageDocuments({
      ...base,
      item: { role: "user", content: "marker", __playerOne: { id: "m", seq: 1, ts: 1, kind: "compaction" } },
    })).toEqual([]);
    expect(buildSessionMessageDocuments({
      ...base,
      item: { role: "toolResult", content: "noise", __playerOne: { id: "t", seq: 2, ts: 2 } },
    })).toEqual([]);
    expect(buildSessionMessageDocuments({
      ...base,
      item: { role: "user", content: "legacy row" },
    })).toEqual([]);
  });

  it("anchors reports on the compaction entry without inventing its timestamp", () => {
    const documents = buildCompactionReportDocuments({
      catalog: catalog(),
      lineage: "lineage-a",
      reports: [compactionReport()],
    });

    expect(documents).toEqual([
      expect.objectContaining({
        id: "compaction_report:agent:main:test:op-a",
        source_id: "agent:main:test:op-a",
        type: "compaction_report",
        session_key: "agent:main:test",
        lineage: "lineage-a",
        entry_id: "compact-a",
        turn_no: 6,
        created_at: "2026-08-02T12:00:00.000Z",
        created_at_ts: 1_785_672_000,
        tags: ["compaction_report"],
      }),
    ]);
    expect(documents[0]).not.toHaveProperty("entry_ts");
  });

  it("uses the reader revision on the parent session document", () => {
    expect(buildSessionDocument({ catalog: catalog(), lineage: "lineage-a", rev: "rev-a" }))
      .toEqual(expect.objectContaining({
        id: "session:agent:main:test",
        title: "Canonical title",
        staleness_key: "rev-a",
        updated_at: "2023-11-14T22:13:20.000Z",
        updated_at_ts: 1_700_000_000,
      }));
  });

  it("keeps who wrote each message, and marks every row of a public chat (review of A3, S4 and S5)", () => {
    const publicCatalog = { ...catalog(), publicChat: true };
    const [message] = buildSessionMessageDocuments({
      catalog: publicCatalog,
      lineage: "lineage-a",
      item: { role: "user", content: "a flow wrote this", __playerOne: { id: "f", seq: 3, ts: 3, speaker: "flow" } },
    });
    expect(message).toEqual(expect.objectContaining({ message_speaker: "flow", public_chat: 1 }));
    expect(buildSessionDocument({ catalog: publicCatalog, lineage: "lineage-a", rev: "rev-a" }).public_chat).toBe(1);
    expect(
      buildCompactionReportDocuments({ catalog: publicCatalog, lineage: "lineage-a", reports: [compactionReport()] })[0]
        .public_chat,
    ).toBe(1);
    // An ordinary chat says so, and a runtime that sends no speaker leaves it out.
    const [plain] = buildSessionMessageDocuments({
      catalog: catalog(),
      lineage: "lineage-a",
      item: { role: "user", content: "an older runtime", __playerOne: { id: "o", seq: 4, ts: 4 } },
    });
    expect(plain.public_chat).toBe(0);
    expect(plain).not.toHaveProperty("message_speaker");
  });

  it("takes a speaker kind only as the short word the runtime writes", () => {
    for (const speaker of ["Operator", "visitor via telegram 1", "x".repeat(40), 7]) {
      const [document] = buildSessionMessageDocuments({
        catalog: catalog(),
        lineage: "lineage-a",
        item: { role: "user", content: "hello there", __playerOne: { id: "s", seq: 5, ts: 5, speaker } },
      });
      expect(document).not.toHaveProperty("message_speaker");
    }
  });

  it("leaves out a row the gateway marks unsearchable, and keeps a system row it does not", () => {
    // The per-turn context block: model-only, so the gateway marks it, and a
    // search hit on it opened a chat that cannot show it ("Message not indexed").
    expect(
      buildSessionMessageDocuments({
        catalog: catalog(),
        lineage: "lineage-a",
        item: {
          role: "user",
          content: "[system] ## Component versions\n- Gateway: v11.13.1234",
          __playerOne: { id: "ctx", seq: 6, ts: 6, speaker: "system", searchable: false },
        },
      }),
    ).toEqual([]);
    // A system entry a memory keeps, such as a worker's task, is unmarked and stays findable.
    const [kept] = buildSessionMessageDocuments({
      catalog: catalog(),
      lineage: "lineage-a",
      item: {
        role: "user",
        content: "Compare Player One with Hermes Agent",
        __playerOne: { id: "task", seq: 7, ts: 7, speaker: "system" },
      },
    });
    expect(kept).toEqual(expect.objectContaining({ message_speaker: "system", seq: 7 }));
    // Only an explicit false drops a row: anything else is not the mark.
    for (const searchable of [true, "false", 0, null]) {
      expect(
        buildSessionMessageDocuments({
          catalog: catalog(),
          lineage: "lineage-a",
          item: { role: "user", content: "hello there", __playerOne: { id: "m", seq: 8, ts: 8, searchable } },
        }),
      ).toHaveLength(1);
    }
  });

  it("strips injected untrusted-metadata blocks but preserves the message", () => {
    const raw = [
      "Conversation info (untrusted metadata):",
      "```json",
      '{ "sender": "example" }',
      "```",
      "",
      "Actual request",
    ].join("\n");
    expect(stripInjectedContext(raw)).toBe("Actual request");
  });
});

function catalog(): SessionCatalogEntry {
  return {
    sessionKey: "agent:main:test",
    sessionId: "session-id",
    updatedAt: 1_700_000_000_000,
    rev: "rev-a",
    reportsRev: "reports-a",
    lineage: "lineage-a",
    title: "Canonical title",
    excluded: false,
    publicChat: false,
  };
}

function compactionReport(): SessionCompactionReport {
  return {
    sessionKey: "agent:main:test",
    operationId: "op-a",
    compactionEntryId: "compact-a",
    coveredRange: {
      firstEntryId: "entry-1",
      lastEntryId: "entry-6",
      firstTurnNo: 2,
      lastTurnNo: 6,
      fromTs: 1_700_000_000_001,
      toTs: 1_700_000_000_006,
    },
    report: "Condensed report",
    createdAt: "2026-08-02T12:00:00.000Z",
  };
}
