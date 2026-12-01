import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { chatReportsHandlers } from "./chat-reports.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "chat-reports-rpc-"));
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function seedReport(params: { sessionKey: string; operationId: string; createdAt: string; report?: string }): void {
  getPlayerOneDb()
    .prepare(
      `INSERT INTO compaction_reports
        (sessionKey, operationId, reportEntryId, compactionEntryId, firstEntryId,
         lastEntryId, firstTurnNo, lastTurnNo, fromTs, toTs, report, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.sessionKey,
      params.operationId,
      `report-${params.operationId}`,
      `compaction-${params.operationId}`,
      `first-${params.operationId}`,
      `last-${params.operationId}`,
      1,
      2,
      1000,
      2000,
      params.report ?? `Report ${params.operationId}`,
      params.createdAt,
    );
}

function invoke(params: Record<string, unknown>, client: GatewayRequestHandlerOptions["client"] = null) {
  const respond = vi.fn();
  void chatReportsHandlers["chat.reports.list"]({
    req: { id: "reports", type: "req", method: "chat.reports.list", params },
    params,
    client,
    isWebchatConnect: () => false,
    respond,
    context: {} as never,
  });
  return respond;
}

function operatorUiClient(): GatewayRequestHandlerOptions["client"] {
  return {
    connect: {
      role: "operator",
      scopes: ["operator.read"],
      client: { id: "player-one-control-ui", mode: "webchat", version: "test", platform: "test" },
      minProtocol: 1,
      maxProtocol: 1,
    },
  } as GatewayRequestHandlerOptions["client"];
}

describe("chat.reports.list", () => {
  it("lists one session with report text and locators inline", () => {
    seedReport({
      sessionKey: "agent:main:main",
      operationId: "operation-1",
      createdAt: "2026-08-02T10:00:00.000Z",
    });

    const respond = invoke({ sessionKey: "agent:main:main" });

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        sessionKey: "agent:main:main",
        eventuallyConsistent: true,
        reports: [
          expect.objectContaining({
            operationId: "operation-1",
            compactionEntryId: "compaction-operation-1",
            report: "Report operation-1",
            coveredRange: expect.objectContaining({ firstTurnNo: 1, lastTurnNo: 2 }),
          }),
        ],
      }),
    );
  });

  it("carries what started each compaction of one session and its sizes, from its status entries", () => {
    // The chat settings modal reads one list (compaction-report-facts.ts).
    const status = (state: string, data: Record<string, unknown>) => ({
      type: "message",
      id: `status-${state}`,
      parentId: null,
      timestamp: "2026-11-13T10:00:00.000Z",
      message: {
        role: "user",
        content: [{ type: "text", text: "[system] Conversation compaction." }],
        playerOneSystem: {
          type: "compaction",
          data: { source: "compaction", event: "status", state, operationId: "operation-1", ...data },
        },
      },
    });
    const lines = [
      status("requested", { requestSource: "auto", autoCause: "trigger", requestedAt: "2026-11-13T10:00:00.000Z" }),
      { type: "compaction", id: "compaction-operation-1", parentId: null, timestamp: "2026-11-13T10:00:01.000Z" },
      status("completed", {
        details: {
          reductiveness: {
            sourcePrefixTokens: 50_000,
            replacementTokens: 6_000,
            minimumSavingsTokens: 1_000,
            savingsTokens: 44_000,
          },
        },
      }),
    ].map((line) => JSON.stringify(line));
    const transcriptPath = join(directory, "session-1.jsonl");
    writeFileSync(transcriptPath, `${lines.join("\n")}\n`);
    const db = getPlayerOneDb();
    db.prepare(
      `INSERT INTO session_index (sessionKey, sessionId, agentId, lastTextAt, createdAt, updatedAt)
       VALUES ('agent:main:main', 'session-1', 'main', ?, ?, ?)`,
    ).run("2026-11-13T10:00:00.000Z", "2026-11-13T10:00:00.000Z", "2026-11-13T10:00:00.000Z");
    db.prepare(
      `INSERT INTO chat_history_index (sessionId, transcriptPath, schemaVersion, fileSize, mtimeMs, updatedAt)
       VALUES ('session-1', ?, 7, 0, 0, ?)`,
    ).run(transcriptPath, "2026-11-13T10:00:00.000Z");
    let byteStart = 0;
    lines.forEach((line, index) => {
      db.prepare(
        `INSERT INTO chat_history_offsets (sessionId, seq, byteStart, byteLen, kind, role)
         VALUES ('session-1', ?, ?, ?, ?, ?)`,
      ).run(index + 1, byteStart, Buffer.byteLength(line), index === 1 ? "compaction" : "message", "user");
      byteStart += Buffer.byteLength(line) + 1;
    });
    seedReport({ sessionKey: "agent:main:main", operationId: "operation-1", createdAt: "2026-11-13T10:00:01.000Z" });

    const respond = invoke({ sessionKey: "agent:main:main" });

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        reports: [
          expect.objectContaining({
            operationId: "operation-1",
            report: "Report operation-1",
            startedBy: "trigger",
            requestSource: "auto",
            requestedAt: "2026-11-13T10:00:00.000Z",
            sizes: { sourcePrefixTokens: 50_000, replacementTokens: 6_000, savingsTokens: 44_000 },
          }),
        ],
      }),
    );
  });

  it("returns an empty set for pre-rollout session history", () => {
    const respond = invoke({ sessionKey: "agent:main:legacy" });
    expect(respond).toHaveBeenCalledWith(true, {
      sessionKey: "agent:main:legacy",
      reports: [],
      eventuallyConsistent: true,
    });
  });

  it("paginates cross-session reports for an operator UI caller", () => {
    seedReport({
      sessionKey: "agent:main:first",
      operationId: "operation-1",
      createdAt: "2026-08-02T11:00:00.000Z",
    });
    seedReport({
      sessionKey: "agent:main:second",
      operationId: "operation-2",
      createdAt: "2026-08-02T10:00:00.000Z",
    });
    const client = operatorUiClient();

    const first = invoke({ limit: 1 }, client);
    const firstPayload = first.mock.calls[0]?.[1] as {
      reports: Array<{ operationId: string }>;
      nextCursor?: string;
    };
    expect(firstPayload.reports.map((report) => report.operationId)).toEqual(["operation-1"]);
    expect(firstPayload.nextCursor).toEqual(expect.any(String));

    const second = invoke({ limit: 1, cursor: firstPayload.nextCursor }, client);
    expect(second).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        reports: [expect.objectContaining({ operationId: "operation-2" })],
      }),
    );
  });

  it("refuses cross-session listing to a backend agent caller", () => {
    const client = {
      connect: {
        role: "operator",
        scopes: ["operator.read"],
        client: { id: "gateway-client", mode: "backend", version: "test", platform: "test" },
        minProtocol: 1,
        maxProtocol: 1,
      },
    } as GatewayRequestHandlerOptions["client"];
    const respond = invoke({}, client);
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("operator UI or CLI") }),
    );
  });

  it("redacts run_notice callback URLs in both single-session and cross-session WebSocket reports", () => {
    const syntheticSlug = "rn_WsReportSynth0123456789"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticSlug}`;
    const telephonyUrl = "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa";
    seedReport({
      sessionKey: "agent:main:reports-redact",
      operationId: "op-redact",
      createdAt: "2026-11-30T10:00:00.000Z",
      report: `Waiting on ${syntheticUrl} with RUN_ON_NOTIFY_URL=${syntheticUrl} beside ${telephonyUrl}`,
    });

    const single = invoke({ sessionKey: "agent:main:reports-redact" });
    const singlePayload = single.mock.calls[0]?.[1] as { reports: Array<{ report: string }> };
    expect(singlePayload.reports[0]?.report).toBe(
      `Waiting on https://arc.example.com/webhooks/*** with RUN_ON_NOTIFY_URL=*** beside ${telephonyUrl}`,
    );

    const cross = invoke({ limit: 10 }, operatorUiClient());
    const crossPayload = cross.mock.calls[0]?.[1] as { reports: Array<{ report: string }> };
    expect(crossPayload.reports[0]?.report).toBe(
      `Waiting on https://arc.example.com/webhooks/*** with RUN_ON_NOTIFY_URL=*** beside ${telephonyUrl}`,
    );
  });
});
