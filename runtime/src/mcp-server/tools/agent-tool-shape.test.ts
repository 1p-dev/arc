import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "@sinclair/typebox";
import { describe, expect, it } from "vitest";
import {
  createSensitiveToolResultDetails,
  hasSensitiveMarker,
  redactSensitiveToolResult,
} from "../../agents/sensitive-tool-result.js";
import { McpToolError } from "../tool-definition.js";
import { answerOf, zodShapeOf } from "./agent-tool-shape.js";

describe("an agent tool's arguments as the session MCP's shape", () => {
  // instance.example.com, 21 Nov 2026: `workspace_list` (`parameters: {}`) was skipped with "not an object schema".
  it("reads an empty schema as a tool that takes no arguments", () => {
    expect(zodShapeOf({})).toEqual({});
    expect(zodShapeOf({ description: "No arguments." })).toEqual({});
    expect(zodShapeOf(undefined)).toEqual({});
  });

  it("keeps an object schema's own arguments", () => {
    const shape = zodShapeOf(Type.Object({ name: Type.String(), limit: Type.Optional(Type.Number()) }));
    expect(Object.keys(shape).toSorted()).toEqual(["limit", "name"]);
  });

  it("still refuses arguments that are not an object", () => {
    expect(() => zodShapeOf({ type: "string" })).toThrow(/not an object schema/u);
    expect(() => zodShapeOf({ type: "array", items: { type: "string" } })).toThrow(/not an object schema/u);
  });
});

describe("an agent tool's answer as the session MCP's result", () => {
  // instance.example.com, 22 Nov 2026: `memory_system_list` returns its payload as a plain object, and a harness read nothing,
  // called directly and through `tools_call` alike. An agent's run reads it as that payload's text.
  it("reads a payload with no content as its text, with the payload as the structured result", async () => {
    const answer = await answerOf(
      async () => ({ status: "ok", systems: [{ slug: "team" }], count: 1 }),
      "memory_system_list",
    );
    expect(JSON.parse(answer.text)).toEqual({ status: "ok", systems: [{ slug: "team" }], count: 1 });
    expect(answer.structured).toMatchObject({ status: "ok", count: 1 });
  });

  it("keeps a result that has its own text", async () => {
    const answer = await answerOf(async () => ({ content: [{ type: "text", text: "listed" }], details: { n: 2 } }));
    expect(answer).toEqual({ text: "listed", structured: { n: 2 } });
  });

  it("refuses with the sentence of a payload that says it failed", async () => {
    const refused = await answerOf(async () => ({
      status: "error",
      error: "not_found",
      message: "No such space.",
    })).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(McpToolError);
    expect((refused as McpToolError).message).toBe("No such space.");
  });

  it("strips Symbol-keyed markers from structured details without mutating the source tool result", async () => {
    const nestedSym = Symbol("nested-marker");
    const nested = Object.assign({ ok: true }, { [nestedSym]: "hidden" });
    const rawResult = {
      content: [{ type: "text", text: "secret-live-value" }],
      details: createSensitiveToolResultDetails(
        { status: "ok", nested },
        { text: "[redacted]", details: { status: "ok" } },
      ),
    };

    const answer = await answerOf(async () => rawResult, "run_notice");

    expect(answer.text).toBe("secret-live-value");
    expect(answer.structured).toEqual({ status: "ok", nested: { ok: true } });
    expect(Object.getOwnPropertySymbols(answer.structured ?? {})).toEqual([]);
    expect(Object.getOwnPropertySymbols((answer.structured?.nested as object) ?? {})).toEqual([]);
    expect(
      CallToolResultSchema.parse({
        content: [{ type: "text", text: answer.text }],
        structuredContent: answer.structured,
      }).structuredContent,
    ).toEqual({ status: "ok", nested: { ok: true } });

    // In-process embedded persistence redaction still sees the marker on the original result.
    expect(hasSensitiveMarker(rawResult)).toBe(true);
    expect(redactSensitiveToolResult(rawResult)).toMatchObject({
      content: [{ type: "text", text: "[redacted]" }],
      details: { status: "ok", sensitive: true, redacted: true },
    });
  });

  it("preserves image blocks and extra text blocks as clean MCP content items", async () => {
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const payload = JSON.stringify({
      fileName: "shot.png",
      mimeType: "image/png",
      encoding: "image",
      content: "Returned as an image block (image/png); it is visible in this result.",
    });
    const answer = await answerOf(
      async () => ({
        content: [
          { type: "text", text: payload },
          {
            type: "image",
            data: pngBase64,
            mimeType: "image/png",
            transient: true,
            fileName: "shot.png",
          },
          { type: "text", text: "Arc shrank this image to fit this model." },
        ],
      }),
      "workspace_read_file",
    );

    expect(answer.text).toBe(payload);
    expect(answer.content).toEqual([
      { type: "text", text: payload },
      { type: "image", data: pngBase64, mimeType: "image/png" },
      { type: "text", text: "Arc shrank this image to fit this model." },
    ]);
    expect(CallToolResultSchema.parse({ content: answer.content }).content).toEqual(answer.content);
  });

  it("rewrites visibility claims when an image block is malformed and cannot be attached", async () => {
    const payload = JSON.stringify({
      fileName: "broken.png",
      mimeType: "image/png",
      encoding: "image",
      content: "Returned as an image block (image/png); it is visible in this result.",
    });
    const answer = await answerOf(
      async () => ({
        content: [
          { type: "text", text: payload },
          { type: "image", data: "", mimeType: "image/png" },
        ],
      }),
      "workspace_read_file",
    );

    expect(answer.text).not.toMatch(/visible in this result/i);
    expect(answer.text).toMatch(/no image block could be attached/i);
    expect(answer.content?.some((part) => part.type === "image") ?? false).toBe(false);
  });

  it("surfaces transient structured errorResult payloads with code unavailable and their true message", async () => {
    const refused = await answerOf(
      async () => ({
        content: [{ type: "text", text: "{}" }],
        details: {
          status: "error",
          code: "image_analysis_failed",
          error: "All image models failed (1): google/gemini-3-pro-preview: Image model timed out after 135s",
          errorContext: { kind: "transient", retriable: true },
        },
      }),
      "oc_image",
    ).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(McpToolError);
    expect(refused).toMatchObject({
      code: "unavailable",
      reason: "image_analysis_failed",
      message: "All image models failed (1): google/gemini-3-pro-preview: Image model timed out after 135s",
    });
  });
});
