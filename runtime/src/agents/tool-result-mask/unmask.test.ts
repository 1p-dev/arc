/**
 * The mask end to end through the tool adapter, and its back-off (operator
 * rulings, 2026-11-14): a stored secret in a tool result is masked before the
 * model reads it; the agent can fetch that result in full with
 * `tool_result_unmask`, which leaves a log line by NAME and a quiet line in the
 * chat; without it the result stays masked; and one chat can never fetch
 * another's.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "@sinclair/typebox";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { toToolDefinitions } from "../pi-tool-definition-adapter.js";
import { hasSensitiveMarker } from "../sensitive-tool-result.js";
import {
  HOLD_MS,
  holdUnmaskedResult,
  MAX_HELD_PER_CHAT,
  readUnmaskedResult,
  resetUnmaskStoreForTests,
} from "./held.js";
import { maskStoredSecretsInOutput } from "./output.js";
import { createToolResultUnmaskTool, type UnmaskEntry, UNMASK_NOTICE_SOURCE } from "./unmask-tool.js";

const stored = (label: string) => `sample-${label}-${"q7Lm".repeat(4)}`;
const OPENAI = stored("openai");

vi.mock("./secrets.js", () => ({
  vaultAnswered: () => true,
  maskableSecrets: async () => [{ name: "OpenAI key", value: `sample-openai-${"q7Lm".repeat(4)}` }],
}));

vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({ hasHooks: () => false, runAfterToolCall: async () => {} }),
}));

vi.mock("../pi-tools.before-tool-call.js", () => ({
  consumeAdjustedParamsForToolCall: () => undefined,
  isToolWrappedWithBeforeToolCallHook: () => false,
  runBeforeToolCallHook: async ({ params }: { params: unknown }) => ({ blocked: false, params }),
}));

type ToolExecute = ReturnType<typeof toToolDefinitions>[number]["execute"];
const extensionContext = {} as Parameters<ToolExecute>[4];

const CHAT = "agent:main:main";
const OTHER_CHAT = "agent:other:main";

function execPrinting(text: string): AgentTool {
  return {
    name: "exec",
    label: "exec",
    description: "runs a command",
    parameters: Type.Object({}),
    execute: vi.fn(async () => ({ content: [{ type: "text", text }], details: { status: "completed" } })),
  } as unknown as AgentTool;
}

async function run(tool: AgentTool, toolCallId: string, maskScope?: { sessionKey: string }) {
  const [def] = toToolDefinitions([tool], { maskScope });
  return await def.execute(toolCallId, {}, undefined, undefined, extensionContext);
}

function allText(result: unknown): string {
  return JSON.stringify(result);
}

let logDirectory: string;
let unregister: () => void;
const records: string[] = [];
const delivered: UnmaskEntry[] = [];
const deliver = async (entry: UnmaskEntry) => {
  delivered.push(entry);
};

describe("the tool-result mask and its back-off", () => {
  beforeAll(() => {
    logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-tool-result-mask-log-"));
    setLoggerOverride({ level: "info", file: path.join(logDirectory, "gateway.log") });
    unregister = registerLogTransport((record) => {
      records.push(JSON.stringify(record));
    });
  });

  afterAll(() => {
    unregister();
    resetLogger();
    fs.rmSync(logDirectory, { recursive: true, force: true });
  });

  beforeEach(() => {
    records.length = 0;
    delivered.length = 0;
    resetUnmaskStoreForTests();
  });

  it("masks a stored key before the model reads it, logs the key's name and keeps the value out of the log", async () => {
    const result = await run(execPrinting(`OPENAI_API_KEY=${OPENAI}`), "call_0", { sessionKey: CHAT });
    expect(allText(result)).not.toContain(OPENAI);
    expect(allText(result)).toContain("OPENAI_API_KEY=[masked]");
    expect(allText(result)).toContain("tool_result_unmask");
    const logged = records.filter((record) => record.includes("tool-result-masked"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("OpenAI key");
    expect(records.join("\n")).not.toContain(OPENAI);
  });

  it("fetches the masked result in full with the back-off, which leaves its log line and chat line", async () => {
    await run(execPrinting(`OPENAI_API_KEY=${OPENAI}`), "call_0", { sessionKey: CHAT });
    const unmask = createToolResultUnmaskTool({ sessionKey: CHAT }, { deliver });
    const full = (await unmask.execute("call_1", { toolCallId: "call_0", reason: "configure the client" })) as {
      content: Array<{ type: string; text?: string }>;
    };
    expect(full.content[0]?.text).toBe(`OPENAI_API_KEY=${OPENAI}`);
    expect(hasSensitiveMarker(full)).toBe(true);

    const logged = records.filter((record) => record.includes("tool-result-unmasked"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("OpenAI key");
    expect(logged[0]).toContain("configure the client");
    expect(records.join("\n")).not.toContain(OPENAI);

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(delivered[0]).toMatchObject({
      sessionKey: CHAT,
      text: "Unmasked OpenAI key for exec",
      data: { source: UNMASK_NOTICE_SOURCE, tool: "exec", names: ["OpenAI key"] },
    });
    expect(JSON.stringify(delivered[0])).not.toContain(OPENAI);
  });

  it("is not masked a second time when the unmask itself goes through the adapter", async () => {
    await run(execPrinting(OPENAI), "call_0", { sessionKey: CHAT });
    const unmask = createToolResultUnmaskTool({ sessionKey: CHAT }, { deliver }) as unknown as AgentTool;
    const [def] = toToolDefinitions([unmask], { maskScope: { sessionKey: CHAT } });
    const full = await def.execute(
      "call_1",
      { toolCallId: "call_0", reason: "need it" },
      undefined,
      undefined,
      extensionContext,
    );
    expect(allText(full)).toContain(OPENAI);
  });

  it("keeps the result masked without the back-off", async () => {
    const result = await run(execPrinting(OPENAI), "call_0", { sessionKey: CHAT });
    expect(allText(result)).not.toContain(OPENAI);
    expect(delivered).toHaveLength(0);
    expect(records.some((record) => record.includes("tool-result-unmasked"))).toBe(false);
  });

  it("never hands one chat another chat's result, even under the same call id or a forged session key", async () => {
    await run(execPrinting(OPENAI), "call_0", { sessionKey: CHAT });
    const other = createToolResultUnmaskTool({ sessionKey: OTHER_CHAT }, { deliver });
    const refused = await other.execute("call_1", { toolCallId: "call_0", reason: "x", sessionKey: CHAT });
    expect(refused).toMatchObject({ status: "error", error: "not_found" });
    expect(allText(refused)).not.toContain(OPENAI);
    expect(delivered).toHaveLength(0);
  });

  it("forgets a held result once it is older than the hold", async () => {
    await run(execPrinting(OPENAI), "call_0", { sessionKey: CHAT });
    const later = createToolResultUnmaskTool({ sessionKey: CHAT }, { deliver, now: () => Date.now() + HOLD_MS + 1 });
    expect(await later.execute("call_1", { toolCallId: "call_0", reason: "x" })).toMatchObject({ error: "not_found" });
  });

  it("asks for the call id and a reason", async () => {
    const unmask = createToolResultUnmaskTool({ sessionKey: CHAT }, { deliver });
    expect(await unmask.execute("call_1", { toolCallId: "call_0" })).toMatchObject({ error: "missing_argument" });
    expect(await unmask.execute("call_1", { reason: "x" })).toMatchObject({ error: "missing_argument" });
    expect(
      await createToolResultUnmaskTool({}, { deliver }).execute("c", { toolCallId: "a", reason: "b" }),
    ).toMatchObject({
      error: "no_session_key",
    });
  });

  it("masks nothing in a run with no chat scope, where nothing could be unmasked", async () => {
    const result = await run(execPrinting(OPENAI), "call_0");
    expect(allText(result)).toContain(OPENAI);
  });

  it("masks a background command's wake text too, and the same back-off gives it back", async () => {
    const wake = await maskStoredSecretsInOutput({
      text: `printed ${OPENAI}`,
      sessionKey: CHAT,
      holdId: "exec-wake:run-1",
      source: "exec",
    });
    expect(wake).not.toContain(OPENAI);
    expect(wake).toContain('"toolCallId":"exec-wake:run-1"');
    const unmask = createToolResultUnmaskTool({ sessionKey: CHAT }, { deliver });
    const full = (await unmask.execute("call_1", { toolCallId: "exec-wake:run-1", reason: "read the output" })) as {
      content: Array<{ text?: string }>;
    };
    expect(full.content[0]?.text).toBe(`printed ${OPENAI}`);
  });

  it("looks for a stored value before the text is shortened, and holds the shortened text", async () => {
    const shorten = (text: string) => text.slice(0, 20);
    const mask = (text: string, holdId: string) =>
      maskStoredSecretsInOutput({ text, sessionKey: CHAT, holdId, source: "exec", shorten });
    // The cut would fall in the value.
    const shown = await mask(`printed ${OPENAI} and more`, "exec-wake:run-2");
    expect(shown).toContain("printed [masked]");
    expect(shown).not.toContain(OPENAI.slice(0, 8));
    expect(readUnmaskedResult(CHAT, "exec-wake:run-2")).toBeDefined();
    // A value past the cut isn't shown, so there is nothing to give back.
    expect(await mask(`${"a".repeat(30)} ${OPENAI}`, "exec-wake:run-3")).toBe("a".repeat(20));
    expect(await mask("plain text, longer than the cut", "exec-wake:run-4")).toBe("plain text, longer t");
  });

  it("keeps a stored secret out of the logged and noted reason", async () => {
    await run(execPrinting(OPENAI), "call_0", { sessionKey: CHAT });
    const unmask = createToolResultUnmaskTool({ sessionKey: CHAT }, { deliver });
    await unmask.execute("call_1", { toolCallId: "call_0", reason: `compare with ${OPENAI}` });
    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(records.join("\n")).not.toContain(OPENAI);
    expect(JSON.stringify(delivered[0])).not.toContain(OPENAI);
  });

  it("holds a bounded number of results per chat, so one chat cannot push out another's", () => {
    holdUnmaskedResult({ sessionKey: OTHER_CHAT, toolCallId: "keep", toolName: "exec", content: [], names: ["x"] });
    for (let i = 0; i <= MAX_HELD_PER_CHAT; i += 1) {
      holdUnmaskedResult({ sessionKey: CHAT, toolCallId: `call_${i}`, toolName: "exec", content: [], names: ["x"] });
    }
    expect(readUnmaskedResult(CHAT, "call_0")).toBeUndefined();
    expect(readUnmaskedResult(CHAT, `call_${MAX_HELD_PER_CHAT}`)).toBeDefined();
    expect(readUnmaskedResult(OTHER_CHAT, "keep")).toBeDefined();
  });
});
