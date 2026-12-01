import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  analyseTranscriptTokens,
  estimateTokens,
  mapTranscriptEntryForDebug,
  readSystemPrompt,
  readTranscript,
} from "./transcript-read.js";

let dir: string;

function writeTranscript(name: string, lines: unknown[]): string {
  const filePath = path.join(dir, name);
  fs.writeFileSync(
    filePath,
    lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n",
    "utf-8",
  );
  return filePath;
}

function msg(role: string, content: unknown, extra: Record<string, unknown> = {}) {
  return { type: "message", message: { role, content, ...extra } };
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "transcript-read-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("readTranscript", () => {
  it("returns message entries only by default, keeps compactions, skips headers and junk lines", async () => {
    const file = writeTranscript("a.jsonl", [
      { type: "session", id: "s1", timestamp: "2026-08-28T00:00:00Z" },
      msg("user", "hello"),
      "{not json",
      "",
      { type: "compaction", summary: "so far" },
      { type: "model_change", modelId: "m2" },
      msg("assistant", "hi"),
    ]);
    const { entries, total, fileBytes } = await readTranscript(file);
    expect(total).toBe(3);
    expect(entries.map((e) => e.message?.role ?? e.type)).toEqual(["user", "compaction", "assistant"]);
    expect(fileBytes).toBe(fs.statSync(file).size);
  });

  it("pages with offset and limit, counting the total across the whole file", async () => {
    const file = writeTranscript(
      "b.jsonl",
      Array.from({ length: 10 }, (_, i) => msg(i % 2 ? "assistant" : "user", `m${i}`)),
    );
    const page = await readTranscript(file, { offset: 3, limit: 4 });
    expect(page.total).toBe(10);
    expect(page.entries.map((e) => e.message?.content)).toEqual(["m3", "m4", "m5", "m6"]);
  });

  it("filters by role, and messagesOnly:false returns every record", async () => {
    const file = writeTranscript("c.jsonl", [
      { type: "session", id: "s1" },
      msg("user", "u1"),
      msg("assistant", "a1"),
      msg("tool", "t1"),
      msg("assistant", "a2"),
    ]);
    const assistants = await readTranscript(file, { roles: ["assistant"] });
    expect(assistants.total).toBe(2);
    expect(assistants.entries.map((e) => e.message?.content)).toEqual(["a1", "a2"]);
    const everything = await readTranscript(file, { messagesOnly: false });
    expect(everything.total).toBe(5);
    expect(everything.entries[0]).toMatchObject({ type: "session" });
  });

  it("a missing file reads as empty", async () => {
    expect(await readTranscript(path.join(dir, "nope.jsonl"))).toEqual({
      entries: [],
      total: 0,
      fileBytes: 0,
    });
  });
});

describe("mapTranscriptEntryForDebug", () => {
  it("preserves the complete raw message record and exposes typed system entries", () => {
    const entry = {
      type: "message",
      id: "message-one",
      parentId: "parent-one",
      customEnvelopeField: { retained: true },
      message: {
        role: "user",
        content: "Provider unavailable",
        timestamp: "2026-08-01T10:00:00.000Z",
        playerOneSystem: {
          type: "provider_failure",
          severity: "warning",
          data: { attempt: 2 },
        },
        messageOnlyField: "keep-me",
      },
    };

    const mapped = mapTranscriptEntryForDebug(entry as never, 7);

    expect(mapped).toMatchObject({
      index: 7,
      role: "system-entry",
      storedRole: "user",
      content: "Provider unavailable",
      system: entry.message.playerOneSystem,
      contentLength: "Provider unavailable".length,
      estimatedTokens: 5,
      timestamp: "2026-08-01T10:00:00.000Z",
    });
    expect(mapped.raw).toBe(entry);
  });

  it("preserves raw compaction and non-message records", () => {
    const compaction = {
      type: "compaction",
      summary: "Continue from this summary",
      firstKeptEntryId: "message-nine",
      tokensBefore: 12_345,
      extraCompactionField: "keep-me",
    };
    const modelChange = {
      type: "model_change",
      provider: "example",
      modelId: "model-two",
      extraChangeField: { retained: true },
    };

    expect(mapTranscriptEntryForDebug(compaction as never, 3)).toMatchObject({
      index: 3,
      role: "compaction",
      raw: compaction,
      content: "Continue from this summary",
      estimatedTokens: estimateTokens("Continue from this summary"),
      firstKeptEntryId: "message-nine",
      tokensBefore: 12_345,
    });
    expect(mapTranscriptEntryForDebug(modelChange as never, 4)).toEqual({
      index: 4,
      role: "model_change",
      type: "model_change",
      raw: modelChange,
    });
    expect(mapTranscriptEntryForDebug({} as never, 5)).toEqual({
      index: 5,
      role: "raw",
      type: undefined,
      raw: {},
    });
  });

  it("flattens tool calls (both wire shapes), badges tool results, and carries per-message metadata", () => {
    const assistant = {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "calling" }],
        toolCalls: [
          { id: "c1", function: { name: "read", arguments: '{"p":1}' } },
          { id: "c2", name: "save", arguments: { k: "v" } },
        ],
        model: "claude-opus-4-8",
        provider: "anthropic",
        api: "messages",
        stopReason: "tool_use",
        usage: { input: 10, output: 5 },
        provenance: { kind: "live" },
        idempotencyKey: "idem-1",
      },
    };
    const mapped = mapTranscriptEntryForDebug(assistant as never, 1);
    expect(mapped).toMatchObject({
      role: "assistant",
      toolCallCount: 2,
      toolCalls: [
        { id: "c1", name: "read", arguments: '{"p":1}' },
        { id: "c2", name: "save", arguments: { k: "v" } },
      ],
      model: "claude-opus-4-8",
      provider: "anthropic",
      api: "messages",
      stopReason: "tool_use",
      usage: { input: 10, output: 5 },
      provenance: "live",
      idempotencyKey: "idem-1",
    });
    expect(mapped.content).toEqual(assistant.message.content);
    expect(mapped.contentLength).toBeUndefined();
    expect(mapped.estimatedTokens).toBe(estimateTokens(assistant.message.content));

    const tool = { message: { role: "tool", content: "ok", toolCallId: "c1", name: "read" } };
    expect(mapTranscriptEntryForDebug(tool as never, 2)).toMatchObject({
      role: "tool",
      toolCallId: "c1",
      toolName: "read",
    });
  });

  it("redacts run_notice callback URLs and NOTIFY_URL args in debug views while keeping legitimate webhooks intact", () => {
    const syntheticRnToken = "rn_DebugSynth0123456789abc"; // secret-scan-ok: synthetic fixture
    const syntheticRnUrl = `https://arc.example.com/webhooks/${syntheticRnToken}`;
    const syntheticLegacyToken = "LegacyDebugSynth012345678"; // secret-scan-ok: synthetic fixture
    const syntheticLegacyUrl = `https://arc.example.com/webhooks/${syntheticLegacyToken}`;
    const expiresAt = "2026-11-30T14:00:00.000Z";

    const runNoticeEntry = {
      type: "message",
      id: "m-rn",
      message: {
        role: "toolResult",
        toolCallId: "c-rn",
        toolName: "run_notice",
        content: [{ type: "text", text: JSON.stringify({ status: "ok", url: syntheticLegacyUrl, expiresAt }) }],
        details: { status: "ok", url: syntheticLegacyUrl, expiresAt },
      },
    };
    const mappedRn = mapTranscriptEntryForDebug(runNoticeEntry as never, 1);
    const serializedRn = JSON.stringify(mappedRn);
    expect(serializedRn).not.toContain(syntheticLegacyToken);
    expect(serializedRn).toContain("[run_notice callback URL redacted]");
    expect(serializedRn).toContain(expiresAt);

    const execEntry = {
      type: "message",
      id: "m-exec",
      message: {
        role: "assistant",
        content: "Starting run",
        toolCalls: [{ id: "c-exec", name: "exec", arguments: `RUN_ON_NOTIFY_URL=${syntheticRnUrl} bash run-on.sh` }],
      },
    };
    const mappedExec = mapTranscriptEntryForDebug(execEntry as never, 2);
    expect(JSON.stringify(mappedExec)).not.toContain(syntheticRnToken);
    expect(JSON.stringify(mappedExec)).toContain("RUN_ON_NOTIFY_URL=***");

    const webhookEntry = {
      type: "message",
      id: "m-wh",
      message: {
        role: "toolResult",
        toolCallId: "c-wh",
        toolName: "webhook_create",
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              telephony: "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa",
              alerts: "https://gw.example/webhooks/alerts",
            }),
          },
        ],
      },
    };
    const mappedWh = mapTranscriptEntryForDebug(webhookEntry as never, 3);
    expect(JSON.stringify(mappedWh)).toContain("https://tenant.example.test/webhooks/line_aaaaaaaaaaaa");
    expect(JSON.stringify(mappedWh)).toContain("https://gw.example/webhooks/alerts");
  });
});

describe("readSystemPrompt", () => {
  it("returns the first system message's content, serialising a structured one", async () => {
    const file = writeTranscript("d.jsonl", [
      { type: "session" },
      msg("user", "first"),
      msg("system", "You are the platform."),
      msg("system", "second system, ignored"),
    ]);
    expect(await readSystemPrompt(file)).toBe("You are the platform.");
    const structured = writeTranscript("e.jsonl", [msg("system", [{ type: "text", text: "x" }])]);
    expect(await readSystemPrompt(structured)).toBe(JSON.stringify([{ type: "text", text: "x" }]));
  });

  it("returns null when there is no system message or no file", async () => {
    expect(await readSystemPrompt(writeTranscript("f.jsonl", [msg("user", "hi")]))).toBeNull();
    expect(await readSystemPrompt(path.join(dir, "nope.jsonl"))).toBeNull();
  });
});

describe("estimateTokens", () => {
  it("is a ceiling of a quarter of the characters, over the JSON of anything not a string", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens({ a: 1 })).toBe(Math.ceil('{"a":1}'.length / 4));
    expect(estimateTokens(null)).toBe(1);
    expect(estimateTokens(undefined)).toBe(1);
  });
});

describe("analyseTranscriptTokens", () => {
  it("sums the usage assistant messages carry, counts turns and tool calls, keeps the last model", async () => {
    const file = writeTranscript("g.jsonl", [
      { type: "session", id: "s1" },
      msg("user", "hello there"),
      msg("assistant", "hi", {
        usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 2, cost: { total: 0.01 } },
        model: "model-a",
        toolCalls: [{ id: "c1" }],
      }),
      msg("tool", "result"),
      msg("assistant", "done", {
        usage: { input: 50, output: 10, totalTokens: 70, cost: { total: 0.02 } },
        model: "model-b",
        toolCalls: [{ id: "c2" }, { id: "c3" }],
      }),
      msg("assistant", "no usage on this one", { model: "model-c" }),
    ]);
    const breakdown = await analyseTranscriptTokens(file);
    expect(breakdown).toMatchObject({
      inputTokens: 150,
      outputTokens: 30,
      totalTokens: 120 + 70,
      cacheReadTokens: 5,
      cacheWriteTokens: 2,
      totalCost: 0.03,
      turnCount: 2,
      toolCallCount: 3,
      model: "model-c",
    });
    expect(breakdown.estimatedTokens).toBe(
      ["hello there", "hi", "result", "done", "no usage on this one"].map(estimateTokens).reduce((a, b) => a + b, 0),
    );
  });

  it("a missing transcript analyses to zeros", async () => {
    const breakdown = await analyseTranscriptTokens(path.join(dir, "nope.jsonl"));
    expect(breakdown).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalCost: 0,
      turnCount: 0,
      toolCallCount: 0,
      estimatedTokens: 0,
    });
  });
});
