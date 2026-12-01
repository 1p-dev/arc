/**
 * The session-scoped capture of what the model was handed.
 *
 * Written before the instrument existed, against the gap the mai reading lane
 * stopped on: `.prompt-capture.json` records a history COUNT, and every
 * instrument that carries the provider copy is env- or config-gated, so a live
 * install cannot be read without a restart or a config write.
 *
 * The pins here are the three the brief names: off by default (no file, no
 * directory, with a control write proving the fixture IS writable), the
 * redaction contract, and the cap. The provider-copy reading itself is pinned
 * through the real pi seam in
 * `agents/pi-embedded-runner/model-copy-capture.real-pi.test.ts`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSensitiveToolResultDetails } from "../agents/sensitive-tool-result.js";
import { buildRedactedRunNoticeMetadata, RUN_NOTICE_URL_REDACTED } from "../run-notice/redact.js";
import {
  buildModelCopyCaptureRecord,
  createModelCopyCapture,
  listModelCopyCaptures,
  MODEL_COPY_CAPTURE_DEFAULT_CAP,
  modelCopyCaptureEnabled,
  projectModelCopyMessages,
  readModelCopyCapture,
  resolveModelCopyDir,
} from "./model-copy-capture.js";

const AGENT = "main";
const SESSION_ID = "9f2b7d10-0000-4000-8000-000000000001";
const SESSION_KEY = "agent:main:dashboard:9f2b7d10";

let root: string;
const previousEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "model-copy-capture-"));
  for (const name of ["PLAYER_ONE_STATE_DIR"]) {
    previousEnv[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
});

afterAll(() => {
  for (const [name, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  fs.rmSync(resolveModelCopyDir({ agentId: AGENT, sessionId: SESSION_ID }), { recursive: true, force: true });
});

function stubStream(): ReturnType<StreamFn> {
  return undefined as unknown as ReturnType<StreamFn>;
}

function drive(wrap: (fn: StreamFn) => StreamFn, messages: readonly unknown[], times = 1): void {
  const wrapped = wrap((() => stubStream()) as StreamFn);
  for (let i = 0; i < times; i += 1) {
    // The capture is written synchronously before the wrapped fn is called,
    // so the stub's return value is nothing this driver waits on.
    void wrapped(
      { id: "m", provider: "p" } as unknown as Parameters<StreamFn>[0],
      { messages } as unknown as Parameters<StreamFn>[1],
      undefined as unknown as Parameters<StreamFn>[2],
    );
  }
}

describe("model-copy capture: off by default", () => {
  it("is off for a session that never asked, and for a truthy value that is not the flag", () => {
    expect(modelCopyCaptureEnabled(undefined)).toBe(false);
    expect(modelCopyCaptureEnabled({})).toBe(false);
    // A stored string is not the operator switching a diagnostic on.
    expect(modelCopyCaptureEnabled({ captureModelCopy: "true" })).toBe(false);
    expect(modelCopyCaptureEnabled({ captureModelCopy: 1 })).toBe(false);
    expect(modelCopyCaptureEnabled({ captureModelCopy: true })).toBe(true);
  });

  it("builds no capture, writes no file and leaves no directory when the session did not ask", () => {
    const dir = resolveModelCopyDir({ agentId: AGENT, sessionId: SESSION_ID });
    for (const entry of [undefined, {}, { captureModelCopy: false }, { captureModelCopy: "true" }]) {
      expect(
        createModelCopyCapture({ entry, agentId: AGENT, sessionId: SESSION_ID, runId: "run-off" }),
      ).toBeUndefined();
    }
    expect(fs.existsSync(dir)).toBe(false);
    expect(listModelCopyCaptures({ agentId: AGENT, sessionId: SESSION_ID })).toEqual([]);

    // The control: the same fixture IS writable, so "nothing was written" is an
    // observation about the switch and not about the temp directory.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "control-1.json"), '{"control":true}\n', "utf8");
    expect(listModelCopyCaptures({ agentId: AGENT, sessionId: SESSION_ID }).map((row) => row.file)).toEqual([
      "control-1.json",
    ]);
  });

  it("writes one file per provider request once the session asks", () => {
    const capture = createModelCopyCapture({
      entry: { captureModelCopy: true },
      agentId: AGENT,
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
      runId: "run-on",
      provider: "anthropic",
      modelId: "claude-x",
    });
    expect(capture).toBeDefined();
    drive(capture!.wrapStreamFn, [{ role: "user", content: "hello", timestamp: 1_757_000_000_000 }], 2);

    const rows = listModelCopyCaptures({ agentId: AGENT, sessionId: SESSION_ID });
    expect(rows.map((row) => row.file).toSorted()).toEqual(["run-on-1.json", "run-on-2.json"]);
    const read = readModelCopyCapture({ agentId: AGENT, sessionId: SESSION_ID, file: "run-on-1.json" }) as {
      sessionKey?: string;
      provider?: string;
      request?: number;
      messages?: Array<{ role: string; text: string; timestamp?: string }>;
    };
    expect(read.sessionKey).toBe(SESSION_KEY);
    expect(read.provider).toBe("anthropic");
    expect(read.request).toBe(1);
    expect(read.messages?.[0]).toMatchObject({ role: "user", text: "hello" });
    expect(read.messages?.[0]?.timestamp).toBe(new Date(1_757_000_000_000).toISOString());
  });

  it("refuses to read outside its own directory", () => {
    expect(readModelCopyCapture({ agentId: AGENT, sessionId: SESSION_ID, file: "../../../1p.json" })).toBeUndefined();
    expect(readModelCopyCapture({ agentId: AGENT, sessionId: SESSION_ID, file: "run-on-1.txt" })).toBeUndefined();
  });
});

describe("model-copy capture: redaction", () => {
  it("never writes image payloads or credential-named fields, and keeps their neighbours", () => {
    const secret = Buffer.from("this-would-be-an-image").toString("base64");
    const record = buildModelCopyCaptureRecord({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look at this" },
            { type: "image", mimeType: "image/png", data: secret },
          ],
          timestamp: 1_757_000_000_000,
        },
        {
          role: "user",
          customType: "player-one.inbound_context",
          content: "envelope",
          details: { source: "request_context", apiKey: "sk-live-not-a-real-key", channel: "team-chat" },
        },
      ],
      runId: "run-redact",
      request: 1,
    });
    const serialized = JSON.stringify(record);

    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("sk-live-not-a-real-key");
    // The redaction is the shared diagnostic helper's, so the image keeps its
    // shape: a marker, a byte count and a digest.
    expect(serialized).toContain("<redacted>");
    expect(serialized).toContain('"sha256"');
    // Controls: the field beside the credential survives, and so does the text.
    expect(serialized).toContain("request_context");
    expect(serialized).toContain("team-chat");
    expect(serialized).toContain("look at this");
  });

  it("summarises a tool call by name and size, never by its arguments", () => {
    const [call, result] = projectModelCopyMessages([
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/etc/shadow" } }],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "x".repeat(40) }],
        toolCallId: "call-1",
        toolName: "read",
      },
    ]);
    expect(call.parts).toEqual([
      { type: "toolCall", id: "call-1", name: "read", argumentChars: JSON.stringify({ path: "/etc/shadow" }).length },
    ]);
    expect(JSON.stringify(call)).not.toContain("/etc/shadow");
    expect(result.text).toBe("x".repeat(40));
  });

  it("carries the runtime's typed-entry marker and a custom record's own type", () => {
    const [entry, custom] = projectModelCopyMessages([
      { role: "user", content: "mode changed", playerOneSystem: { type: "mode-change" } },
      { role: "user", content: "envelope", customType: "player-one.reply_time_context" },
    ]);
    expect(entry.entry).toBe("mode-change");
    expect(custom.customType).toBe("player-one.reply_time_context");
  });

  it("redacts creating-turn run_notice tool results in diagnostic model-copy captures", () => {
    const syntheticToken = "rn_ModelCopySynth012345678"; // secret-scan-ok: synthetic fixture
    const syntheticUrl = `https://arc.example.com/webhooks/${syntheticToken}`;
    const expiresAt = "2026-11-30T14:00:00.000Z";
    const redactedMeta = buildRedactedRunNoticeMetadata({ id: "whk_mc", expiresAt });
    const record = buildModelCopyCaptureRecord({
      messages: [
        {
          role: "toolResult",
          toolCallId: "call-rn",
          toolName: "run_notice",
          content: [{ type: "text", text: JSON.stringify({ status: "ok", url: syntheticUrl, expiresAt }) }],
          details: createSensitiveToolResultDetails(
            { status: "ok", url: syntheticUrl, expiresAt },
            { text: JSON.stringify(redactedMeta, null, 2), details: redactedMeta },
          ),
        },
        {
          role: "toolResult",
          toolCallId: "call-wh",
          toolName: "webhook_create",
          content: [{ type: "text", text: "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa" }],
        },
      ],
      runId: "run-notice-diag",
      request: 1,
    });
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain(syntheticToken);
    expect(serialized).toContain(RUN_NOTICE_URL_REDACTED);
    expect(serialized).toContain("whk_mc");
    expect(serialized).toContain("https://tenant.example.test/webhooks/line_aaaaaaaaaaaa");
  });
});

describe("model-copy capture: the cap", () => {
  it("keeps the last N requests and removes the oldest", () => {
    const capture = createModelCopyCapture({
      entry: { captureModelCopy: true },
      agentId: AGENT,
      sessionId: SESSION_ID,
      runId: "run-cap",
      cap: 3,
    });
    drive(capture!.wrapStreamFn, [{ role: "user", content: "n" }], 5);
    const files = listModelCopyCaptures({ agentId: AGENT, sessionId: SESSION_ID })
      .map((row) => row.file)
      .toSorted();
    expect(files).toEqual(["run-cap-3.json", "run-cap-4.json", "run-cap-5.json"]);
  });

  it("defaults the cap to twenty", () => {
    expect(MODEL_COPY_CAPTURE_DEFAULT_CAP).toBe(20);
  });
});
