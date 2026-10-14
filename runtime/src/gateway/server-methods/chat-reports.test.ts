import { mkdtempSync, rmSync } from "node:fs";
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

function seedReport(params: { sessionKey: string; operationId: string; createdAt: string }): void {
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
      `Report ${params.operationId}`,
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
});
