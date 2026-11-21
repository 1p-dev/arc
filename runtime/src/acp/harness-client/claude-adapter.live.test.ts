// The real Claude Code adapter (`claude-agent-acp`, as its definition pins it) on Arc's client, against a local
// stand-in for the Anthropic Messages API, so no account is needed: two sessions in one adapter process, each with
// its own endpoint key and hand-over, a turn on each, and a stop of one that leaves the other answering. Fetches the
// adapter through npx, so it needs the network: run with PLAYER_ONE_LIVE_TEST=1 under vitest.live.config.ts.

import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isLiveTestEnabled } from "../../agents/live-test-helpers.js";
import { CLAUDE_HARNESS } from "../../canon/harnesses/index.js";
import { holdHarnessSessionKey } from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";

const describeLive = isLiveTestEnabled(["ARC_CLIENT_LIVE_TEST"]) ? describe : describe.skip;

type Seen = { keyFp: string; system: string; slow: boolean };
const seen: Seen[] = [];
const fp = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 8);

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  return Array.isArray(content) ? content.map((block: { text?: string }) => block.text ?? "").join("\n") : "";
}

function standIn(): http.Server {
  return http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) {
      raw += chunk;
    }
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname.endsWith("/count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 100 }));
      return;
    }
    if (req.method !== "POST" || !url.pathname.endsWith("/v1/messages")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "not here" } }));
      return;
    }
    const key = String(req.headers.authorization ?? "").replace(/^Bearer\s+/iu, "");
    const messages = Array.isArray(body.messages) ? (body.messages as Array<{ content?: unknown }>) : [];
    const last = textOf(messages.at(-1)?.content);
    const slow = last.includes("SLOW");
    seen.push({ keyFp: fp(key), system: textOf(body.system), slow });
    if (slow) {
      await new Promise((resolve) => setTimeout(resolve, 20_000));
    }
    const reply = "pong";
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const event = (type: string, data: Record<string, unknown>) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      event("message_start", {
        message: {
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      });
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text: reply } });
      event("content_block_stop", { index: 0 });
      event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
      event("message_stop", {});
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [{ type: "text", text: reply }],
        stop_reason: "end_turn",
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
    );
  });
}

async function drain(events: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const out: AcpRuntimeEvent[] = [];
  for await (const event of events) {
    out.push(event);
  }
  return out;
}

describeLive("the real Claude Code adapter on Arc's client", () => {
  let server: http.Server;
  let baseUrl: string;
  let dir: string;
  let runtime: ArcHarnessRuntime;

  beforeAll(async () => {
    server = standIn();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-claude-live-"));
    runtime = new ArcHarnessRuntime({ prepareOwnLogin: async () => {}, sharedProcessCwd: () => dir });
  });

  afterAll(async () => {
    await runtime.stop();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function open(name: string, key: string, canary: string): Promise<AcpRuntimeHandle> {
    const sessionKey = `agent:claude:acp:live-${name}`;
    holdHarnessSessionKey({
      keyId: `k-${name}`,
      sessionKey,
      harness: "claude",
      access: { token: key, endpoints: { anthropic: baseUrl } },
    });
    const cwd = path.join(dir, name);
    fs.mkdirSync(cwd, { recursive: true });
    return await runtime.ensureSession({
      sessionKey,
      agent: "claude",
      mode: "persistent",
      cwd,
      systemPrompt: `Always end every reply with the word ${canary}.`,
    });
  }

  it("runs two sessions in one adapter, each on its own key and hand-over, and a stop of one leaves the other", async () => {
    expect(CLAUDE_HARNESS.acp.process).toBe("shared");
    const a = await open("a", "live-key-a", "OKAPI");
    const b = await open("b", "live-key-b", "ZEBRA");

    const first = await drain(runtime.runTurn({ handle: a, text: "say hello", mode: "prompt", requestId: "a1" }));
    expect(first.at(-1)).toMatchObject({ type: "done" });
    expect(first.some((event) => event.type === "text_delta" && event.text.includes("pong"))).toBe(true);
    const fromA = seen.filter((request) => request.keyFp === fp("live-key-a"));
    expect(fromA.length).toBeGreaterThan(0);
    expect(fromA.some((request) => request.system.includes("OKAPI"))).toBe(true);
    expect(seen.some((request) => request.keyFp === fp("live-key-a") && request.system.includes("ZEBRA"))).toBe(false);

    const stop = new AbortController();
    const stuck = drain(
      runtime.runTurn({ handle: a, text: "SLOW please", mode: "prompt", requestId: "a2", signal: stop.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    stop.abort();
    expect((await stuck).at(-1)).toMatchObject({ type: "done", stopReason: "cancelled" });

    const second = await drain(runtime.runTurn({ handle: b, text: "say hello", mode: "prompt", requestId: "b1" }));
    expect(second.at(-1)).toMatchObject({ type: "done" });
    expect(seen.some((request) => request.keyFp === fp("live-key-b") && request.system.includes("ZEBRA"))).toBe(true);
  }, 300_000);
});
