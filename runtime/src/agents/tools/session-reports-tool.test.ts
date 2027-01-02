import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { createSessionReportsTool } from "./session-reports-tool.js";

function parseResult(result: { content: Array<{ type: string; text?: string }> }) {
  const text = result.content.find((block) => block.type === "text")?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

function report(operationId: string, text: string) {
  return {
    sessionKey: "agent:ops:main",
    operationId,
    reportEntryId: `report-${operationId}`,
    compactionEntryId: `compaction-${operationId}`,
    coveredRange: {
      firstEntryId: `first-${operationId}`,
      lastEntryId: `last-${operationId}`,
      firstTurnNo: 2,
      lastTurnNo: 4,
      fromTs: 1000,
      toTs: 4000,
    },
    report: text,
    createdAt: "2026-08-02T10:00:00.000Z",
  };
}

function reportsTool(reports: unknown[], sandboxed = false) {
  const gatewayCall = vi.fn(async () => ({ reports, eventuallyConsistent: true }));
  return {
    gatewayCall,
    tool: createSessionReportsTool({
      agentSessionKey: sandboxed ? "agent:ops:main" : "agent:ops:subagent:abc",
      sandboxed,
      config: {} as PlayerOneConfig,
      callGateway: gatewayCall as never,
    }),
  };
}

describe("session_reports", () => {
  it("returns report text, navigation anchors, and covered turn range inline", async () => {
    const { gatewayCall, tool } = reportsTool([report("operation-1", "Compacted facts")]);
    const result = await tool.execute("call-1", { sessionKey: "main" });
    expect(gatewayCall).toHaveBeenCalledWith({
      method: "chat.reports.list",
      params: { sessionKey: "agent:ops:main" },
    });
    expect(parseResult(result as never)).toMatchObject({
      sessionKey: "main",
      eventuallyConsistent: true,
      reports: [
        {
          operationId: "operation-1",
          compactionEntryId: "compaction-operation-1",
          coveredRange: {
            firstEntryId: "first-operation-1",
            lastEntryId: "last-operation-1",
            firstTurnNo: 2,
            lastTurnNo: 4,
          },
          report: "Compacted facts",
        },
      ],
    });
  });

  it("treats pre-rollout history with no reports as an expected empty result", async () => {
    const { tool } = reportsTool([]);
    const result = await tool.execute("call-2", { sessionKey: "main" });
    expect(parseResult(result as never)).toMatchObject({
      sessionKey: "main",
      reports: [],
      truncated: false,
    });
  });

  it("gives a report as it was written", async () => {
    const text = "The deploy used OPENAI_API_KEY=sk-1234567890abcdef"; // secret-scan-ok: redaction fixture
    const inside = parseResult(
      (await reportsTool([report("operation-1", text)]).tool.execute("call-4", { sessionKey: "main" })) as never,
    );
    expect(inside).toMatchObject({ truncated: false, reports: [{ report: text }] });
  });

  it("hides credentials from a sandboxed reader and enforces its independent byte cap", async () => {
    const reports = Array.from({ length: 4 }, (_, index) =>
      report(
        `operation-${index}`,
        `${"x".repeat(60_000)} OPENAI_API_KEY=sk-1234567890abcdef`, // secret-scan-ok: redaction fixture
      ),
    );
    const { tool } = reportsTool(reports, true);
    const result = await tool.execute("call-3", { sessionKey: "main" });
    const payload = parseResult(result as never);
    expect(payload.bytes).toBeLessThanOrEqual(96 * 1024);
    expect(payload.truncated).toBe(true);
    expect(JSON.stringify(payload)).not.toContain("sk-1234567890abcdef");
    expect(payload.reports).toEqual([
      expect.objectContaining({
        operationId: "operation-0",
        compactionEntryId: "compaction-operation-0",
      }),
    ]);
  });
});
