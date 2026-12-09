import { describe, expect, it, vi } from "vitest";
import { scanTopLevelJsonObject } from "./protocol-proxy-json-scan.js";

const KEYS = new Set(["model", "stream", "metadata"]);
const SYSTEM = new Set(["system"]);

describe("scanTopLevelJsonObject", () => {
  it("extracts requested top-level fields and system[0] while skipping large messages/tools", () => {
    const bigPayload = "x".repeat(200_000);
    const raw = JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      stream: true,
      system: [
        { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
        { type: "text", text: bigPayload },
      ],
      messages: [{ role: "user", content: [{ type: "text", text: '{"model":"fake","stream":false}' + bigPayload }] }],
      tools: [
        { name: "bash", description: "run", input_schema: { type: "object", properties: { cmd: { type: "string" } } } },
      ],
      metadata: { user_id: '{"session_id":"sess-42"}' },
    });

    const parseSpy = vi.spyOn(JSON, "parse");
    try {
      const result = scanTopLevelJsonObject(raw, { keys: KEYS, firstArrayItemKeys: SYSTEM });
      expect(result.needsFullParse).toBe(false);
      expect(result.values.model).toBe("claude-sonnet-4-6");
      expect(result.values.stream).toBe(true);
      expect(result.values.metadata).toEqual({ user_id: '{"session_id":"sess-42"}' });
      expect(result.values.system).toEqual([
        { type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
      ]);
      // Never passed the full raw string or large skipped strings to JSON.parse.
      for (const [arg] of parseSpy.mock.calls) {
        expect(String(arg).length).toBeLessThan(1024);
      }
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("handles system as string, null, empty array, object, number, and absent", () => {
    expect(
      scanTopLevelJsonObject('{"model":"m","system":"hello"}', { keys: KEYS, firstArrayItemKeys: SYSTEM }).values
        .system,
    ).toBe("");
    expect(
      scanTopLevelJsonObject('{"model":"m","system":null}', { keys: KEYS, firstArrayItemKeys: SYSTEM }).values.system,
    ).toBeNull();
    expect(
      scanTopLevelJsonObject('{"model":"m","system":[]}', { keys: KEYS, firstArrayItemKeys: SYSTEM }).values.system,
    ).toEqual([]);
    expect(
      scanTopLevelJsonObject('{"model":"m","system":{"bad":1}}', { keys: KEYS, firstArrayItemKeys: SYSTEM }).values
        .system,
    ).toEqual({});
    expect(
      scanTopLevelJsonObject('{"model":"m","system":42}', { keys: KEYS, firstArrayItemKeys: SYSTEM }).values.system,
    ).toEqual({});
    expect(
      scanTopLevelJsonObject('{"model":"m"}', { keys: KEYS, firstArrayItemKeys: SYSTEM }).values.system,
    ).toBeUndefined();
  });

  it("matches JSON.parse on duplicate keys (last wins) and escaped key names", () => {
    const raw = '{"\\u006dodel":"first","stream":true,"model":"second","stream":false}';
    const result = scanTopLevelJsonObject(raw, { keys: KEYS });
    expect(result.values.model).toBe("second");
    expect(result.values.stream).toBe(false);
  });

  it("flags needsFullParse when a requested key exceeds maxExtractChars, and returns [null] for oversized system[0]", () => {
    const raw = JSON.stringify({
      model: "claude-sonnet-4-6",
      metadata: { user_id: "a".repeat(200) },
      system: [{ type: "text", text: "b".repeat(200) }],
    });
    const result = scanTopLevelJsonObject(raw, {
      keys: KEYS,
      firstArrayItemKeys: SYSTEM,
      maxExtractChars: 64,
    });
    expect(result.needsFullParse).toBe(true);
    expect(result.values.model).toBe("claude-sonnet-4-6");
    expect(result.values.system).toEqual([null]);
  });

  it("handles deeply nested JSON without stack overflow", () => {
    const depth = 3000;
    const raw = `{"model":"claude-sonnet-4-6","nested":${"[".repeat(depth)}1${"]".repeat(depth)}}`;
    const result = scanTopLevelJsonObject(raw, { keys: KEYS });
    expect(result.values.model).toBe("claude-sonnet-4-6");
  });

  it("rejects non-object JSON and malformed JSON strictly", () => {
    const badInputs = [
      "",
      "not json",
      "[]",
      "null",
      "123",
      '"hello"',
      "true",
      '{"model":"m",}',
      '{"model":"m"} extra',
      '{"model":"m","messages":[broken]}',
      '{"model":"m","n":01}',
      '{"model":"m","n":1.}',
      '{"model":"m","n":1e}',
      '{"model":"m","s":"unterminated}',
      '{"model":"m","s":"bad\\xescape"}',
      '{"model":"m","s":"bad\\u123g"}',
      '{"model":"m","s":"literal\nnewline"}',
      '{"model":"m","arr":[1,2,]}',
      '{"model":"m","obj":{"a":1,}}',
    ];
    for (const bad of badInputs) {
      expect(() => scanTopLevelJsonObject(bad, { keys: KEYS, firstArrayItemKeys: SYSTEM }), `input: ${bad}`).toThrow(
        SyntaxError,
      );
    }
  });
});
