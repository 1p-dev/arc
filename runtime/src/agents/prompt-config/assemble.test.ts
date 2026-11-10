import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestHandlerOptions } from "../../gateway/server-methods/types.js";
import type { AssembledPromptInput } from "../pi-embedded-runner/run/prompt-dry-run.js";
import type { PromptAssembleReport } from "./assemble.js";

const runPromptDryRun = vi.fn();
vi.mock("./assemble.runtime.js", () => ({ runPromptDryRun }));

const { handlePromptConfigAssemble } = await import("./assemble.js");
const { isPromptCaptureEnabled } = await import("./capture.js");

const INPUT: AssembledPromptInput = {
  provider: "anthropic",
  model: "claude-sonnet-5-5",
  api: "anthropic-messages",
  sessionKey: "agent:dev:aa:prompt-dry-run-0000",
  systemPrompt: "You are dev. ✓",
  tools: [
    {
      name: "read",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
    { name: "web_fetch", description: "Fetch a page", parameters: { type: "object", properties: {} } },
  ],
  deferredToolNames: ["web_fetch"],
  messageCount: 2,
};

type Reply = { ok: boolean; body: PromptAssembleReport & { error?: string; message?: string } };

async function call(params: Record<string, unknown>): Promise<Reply> {
  let reply: Reply | undefined;
  await handlePromptConfigAssemble({
    params,
    respond: (ok: boolean, body?: unknown) => {
      reply = { ok, body: body as Reply["body"] };
    },
  } as unknown as GatewayRequestHandlerOptions);
  if (!reply) {
    throw new Error("no response");
  }
  return reply;
}

describe("prompt-config.assemble", () => {
  beforeEach(() => {
    runPromptDryRun.mockReset();
    runPromptDryRun.mockResolvedValue({ input: INPUT, tokenizerFamily: "anthropic" });
  });

  it("answers the dry run's request with its model, time and sizes", async () => {
    const before = Date.now();
    const res = await call({ agentId: "dev" });
    expect(res.ok).toBe(true);
    expect(runPromptDryRun).toHaveBeenCalledWith({ agentId: "dev" });
    expect(res.body).toMatchObject({
      agentId: "dev",
      surface: "webchat",
      sessionKey: INPUT.sessionKey,
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      systemPrompt: INPUT.systemPrompt,
      tools: INPUT.tools,
      deferredToolNames: ["web_fetch"],
    });
    expect(res.body.assembledAt).toBeGreaterThanOrEqual(before);
    // Bytes are UTF-8 bytes, not characters: the tick is three.
    expect(res.body.counts.systemBytes).toBe(Buffer.byteLength(INPUT.systemPrompt, "utf8"));
    expect(res.body.counts.systemBytes).toBe(INPUT.systemPrompt.length + 2);
    expect(res.body.counts.systemTokens).toBeGreaterThan(0);
    expect(res.body.counts.eagerTools).toEqual({
      count: 1,
      bytes: Buffer.byteLength(JSON.stringify([INPUT.tools[0]]), "utf8"),
      tokens: expect.any(Number), // secret-scan-ok: a token count
    });
    expect(res.body.counts.eagerTools.tokens).toBeGreaterThan(0);
  });

  it("does not count deferred tools in the per-call total", async () => {
    // A deferred tool is declared on the request but held out of the model's
    // context until loaded, so however large it is, a call does not carry it.
    // The tab once added it in and showed main at ~189k tokens a call when
    // its real first calls used about 34.4k.
    const deferred = { name: "web_fetch", description: "Fetch a page. ".repeat(500), parameters: { type: "object" } };
    runPromptDryRun.mockResolvedValue({
      input: { ...INPUT, tools: [INPUT.tools[0], deferred], deferredToolNames: ["web_fetch"] },
      tokenizerFamily: "anthropic",
    });
    const { counts } = (await call({ agentId: "dev" })).body;
    expect(counts.eagerTools.count).toBe(1);
    expect(counts.deferredTools).toMatchObject({
      count: 1,
      bytes: Buffer.byteLength(JSON.stringify([deferred]), "utf8"),
    });
    expect(counts.deferredTools.tokens).toBeGreaterThan(counts.systemTokens + counts.eagerTools.tokens);
    expect(counts.callBytes).toBe(counts.systemBytes + counts.eagerTools.bytes);
    expect(counts.callTokens).toBe(counts.systemTokens + counts.eagerTools.tokens);
  });

  it("counts every tool as sent in full when the dry run defers none, as on a model without deferred loading", async () => {
    runPromptDryRun.mockResolvedValue({ input: { ...INPUT, deferredToolNames: [] }, tokenizerFamily: "openai" });
    const { counts } = (await call({ agentId: "dev" })).body;
    expect(counts.eagerTools).toMatchObject({
      count: 2,
      bytes: Buffer.byteLength(JSON.stringify(INPUT.tools), "utf8"),
    });
    expect(counts.deferredTools).toEqual({ count: 0, bytes: 0, tokens: 0 });
    expect(counts.callTokens).toBe(counts.systemTokens + counts.eagerTools.tokens);
  });

  it("splits only the tools on the request, so a deferred name the request lacks counts nowhere", async () => {
    runPromptDryRun.mockResolvedValue({
      input: { ...INPUT, deferredToolNames: ["web_fetch", "not_on_the_request"] },
      tokenizerFamily: "anthropic",
    });
    const { counts } = (await call({ agentId: "dev" })).body;
    expect(counts.eagerTools.count + counts.deferredTools.count).toBe(INPUT.tools.length);
    expect(counts.deferredTools.count).toBe(1);
  });

  it("answers whether or not prompt capture is on", async () => {
    expect(isPromptCaptureEnabled()).toBe(false);
    const res = await call({ agentId: "dev" });
    expect(res.ok).toBe(true);
  });

  it("counts no tool bytes for a request without tools", async () => {
    runPromptDryRun.mockResolvedValue({ input: { ...INPUT, tools: [], deferredToolNames: [] }, tokenizerFamily: "x" });
    const res = await call({ agentId: "dev" });
    expect(res.body.counts).toMatchObject({
      eagerTools: { count: 0, bytes: 0, tokens: 0 },
      deferredTools: { count: 0, bytes: 0, tokens: 0 },
    });
    expect(res.body.counts.callTokens).toBe(res.body.counts.systemTokens);
  });

  it("refuses without an agent id, and for a surface it cannot stand on", async () => {
    expect(await call({})).toMatchObject({ ok: false, body: { error: "missing_agent_id" } });
    expect(await call({ agentId: "  " })).toMatchObject({ ok: false, body: { error: "missing_agent_id" } });
    expect(await call({ agentId: "dev", surface: "telegram" })).toMatchObject({
      ok: false,
      body: { error: "invalid_surface" },
    });
    expect(runPromptDryRun).not.toHaveBeenCalled();
  });

  it("passes an expected refusal through by its code, and anything else as assemble_failed", async () => {
    runPromptDryRun.mockRejectedValueOnce(Object.assign(new Error("No agent"), { code: "unknown_agent" }));
    expect(await call({ agentId: "ghost" })).toMatchObject({ ok: false, body: { error: "unknown_agent" } });
    runPromptDryRun.mockRejectedValueOnce(new Error("boom"));
    expect(await call({ agentId: "dev" })).toMatchObject({
      ok: false,
      body: { error: "assemble_failed", message: "boom" },
    });
  });
});
