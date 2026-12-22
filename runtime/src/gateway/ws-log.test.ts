import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { setVerbose } from "../globals.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../logging/logger.js";
import { formatForLog, logWs, shortId, summarizeAgentEventForWsLog, wsResponseErrorCode } from "./ws-log.js";
import { setGatewayWsLogStyle } from "./ws-logging.js";

// A handler that refuses on purpose answers `{ error: <code>, message }` in the
// payload, and the trace line named no code for it: mai's four refused
// memory_accounts.add calls (17 Nov 2026) read only `res ✗ memory_accounts.add 13437ms`.
describe("the code a failed response's trace line names", () => {
  test("names a deliberate refusal's code from its payload, and never its sentence", () => {
    const code = wsResponseErrorCode(false, undefined, {
      error: "fold_unavailable",
      message: "Fold answered 502.",
    });
    expect(code).toBe("fold_unavailable");
  });

  test("names the frame's own code where the dispatcher set one", () => {
    expect(wsResponseErrorCode(false, { code: "INVALID_REQUEST", message: "No session" }, undefined)).toBe(
      "INVALID_REQUEST",
    );
  });

  test("reads a bare sentence in the payload's error as no code", () => {
    expect(wsResponseErrorCode(false, undefined, { error: "missing agentId" })).toBeUndefined();
  });

  test("names nothing for a response that worked", () => {
    expect(wsResponseErrorCode(true, undefined, { error: "x", message: "y" })).toBeUndefined();
  });
});

describe("gateway ws log helpers", () => {
  test.each([
    {
      name: "compacts uuids",
      input: "12345678-1234-1234-1234-123456789abc",
      expected: "12345678…9abc",
    },
    {
      name: "compacts long strings",
      input: "a".repeat(30),
      expected: "aaaaaaaaaaaa…aaaa",
    },
    {
      name: "trims before checking length",
      input: " short ",
      expected: "short",
    },
  ])("shortId $name", ({ input, expected }) => {
    expect(shortId(input)).toBe(expected);
  });

  test.each([
    {
      name: "formats Error instances",
      input: Object.assign(new Error("boom"), { name: "TestError" }),
      expected: "TestError: boom",
    },
    {
      name: "formats message-like objects with codes",
      input: { name: "Oops", message: "failed", code: "E1" },
      expected: "Oops: failed: code=E1",
    },
  ])("formatForLog $name", ({ input, expected }) => {
    expect(formatForLog(input)).toBe(expected);
  });

  test("formatForLog redacts obvious secrets", () => {
    const token = "sk-abcdefghijklmnopqrstuvwxyz123456";
    const out = formatForLog({ token });
    expect(out).toContain("token");
    expect(out).not.toContain(token);
    expect(out).toContain("…");
  });

  test("summarizeAgentEventForWsLog logs an assistant reply's size, never its text", () => {
    const text = "SENTINEL-ws-reply\n\nworld ".repeat(20);
    const summary = summarizeAgentEventForWsLog({
      runId: "12345678-1234-1234-1234-123456789abc",
      sessionKey: "agent:main:main",
      stream: "assistant",
      seq: 2,
      data: {
        text,
        mediaUrls: ["a", "b"],
      },
    });

    expect(summary).toMatchObject({
      agent: "main",
      run: "12345678…9abc",
      session: "main",
      stream: "assistant",
      aseq: 2,
      media: 2,
      textLen: text.length,
    });
    expect(JSON.stringify(summary)).not.toContain("SENTINEL-ws-reply");
  });

  test("summarizeAgentEventForWsLog includes tool metadata", () => {
    expect(
      summarizeAgentEventForWsLog({
        runId: "run-1",
        stream: "tool",
        data: { phase: "start", name: "fetch", toolCallId: "12345678-1234-1234-1234-123456789abc" },
      }),
    ).toMatchObject({
      run: "run-1",
      stream: "tool",
      tool: "start:fetch",
      call: "12345678…9abc",
    });
  });

  test("summarizeAgentEventForWsLog includes lifecycle errors with compact previews", () => {
    const summary = summarizeAgentEventForWsLog({
      runId: "run-2",
      sessionKey: "agent:main:thread-1",
      stream: "lifecycle",
      data: {
        phase: "abort",
        aborted: true,
        error: "fatal ".repeat(40),
      },
    });

    expect(summary).toMatchObject({
      agent: "main",
      session: "thread-1",
      stream: "lifecycle",
      phase: "abort",
      aborted: true,
    });
    expect(summary.error).toBeTypeOf("string");
    expect((summary.error as string).length).toBeLessThanOrEqual(120);
  });

  test("summarizeAgentEventForWsLog preserves invalid session keys and unknown-stream reasons", () => {
    expect(
      summarizeAgentEventForWsLog({
        sessionKey: "bogus-session",
        stream: "other",
        data: { reason: "dropped" },
      }),
    ).toEqual({
      session: "bogus-session",
      stream: "other",
      reason: "dropped",
    });
  });
});

describe("logWs optimized mode always logs providers.connect replies", () => {
  afterEach(() => {
    setVerbose(false);
    setGatewayWsLogStyle("auto");
    setLoggerOverride(null);
    resetLogger();
    vi.restoreAllMocks();
  });

  test("logs fast providers.connect ok replies on first and repeated calls while keeping fast ordinary calls quiet", () => {
    setVerbose(false);
    setGatewayWsLogStyle("auto");
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-log-test-"));
    setLoggerOverride({ level: "info", file: path.join(logDir, "gateway.log") });
    const logged: string[] = [];
    const unsubscribe = registerLogTransport((record) => {
      const msg = Object.values(record)
        .filter((v): v is string => typeof v === "string")
        .join(" ");
      logged.push(msg);
    });
    let now = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      // First connect: 66 ms (above slow threshold)
      logWs("in", "req", { connId: "conn-1", id: "req-1", method: "providers.connect" });
      now += 66;
      logWs("out", "res", { connId: "conn-1", id: "req-1", ok: true, method: "providers.connect" });

      // Later rotate / re-add: 8 ms (well below 50 ms DEFAULT_WS_SLOW_MS)
      logWs("in", "req", { connId: "conn-1", id: "req-2", method: "providers.connect" });
      now += 8;
      logWs("out", "res", { connId: "conn-1", id: "req-2", ok: true, method: "providers.connect" });

      // Fast ordinary call: 8 ms — stays suppressed in optimized mode
      logWs("in", "req", { connId: "conn-1", id: "req-3", method: "sessions.list" });
      now += 8;
      logWs("out", "res", { connId: "conn-1", id: "req-3", ok: true, method: "sessions.list" });
    } finally {
      unsubscribe();
      fs.rmSync(logDir, { recursive: true, force: true });
    }

    const connectLines = logged.filter((line) => line.includes("providers.connect"));
    expect(connectLines).toHaveLength(2);
    expect(connectLines[0]).toContain("66ms");
    expect(connectLines[1]).toContain("8ms");
    expect(logged.some((line) => line.includes("sessions.list"))).toBe(false);
  });
});
