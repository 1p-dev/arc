import { describe, expect, it } from "vitest";
import { hasTokenShape, maskTokenShapesInText } from "../backup/token-scan.js";
import {
  buildRedactedRunNoticeMetadata,
  redactRunNoticeEntry,
  redactRunNoticeMessage,
  redactRunNoticeResultText,
  redactRunNoticeTranscriptLine,
  redactRunNoticeUrlInText,
  RUN_NOTICE_ENDPOINT_PREFIX,
  RUN_NOTICE_RESULT_MESSAGE_MARKER,
  RUN_NOTICE_URL_REDACTED,
} from "./redact.js";

// Synthetic fixtures only — never real callback URLs.
const SYNTHETIC_RN_TOKEN = `${RUN_NOTICE_ENDPOINT_PREFIX}SynthToken0123456789ab`; // secret-scan-ok: synthetic fixture
const SYNTHETIC_RN_URL = `https://arc.example.com/webhooks/${SYNTHETIC_RN_TOKEN}`;
const SYNTHETIC_LEGACY_TOKEN = "LegacySynth0123456789z"; // secret-scan-ok: synthetic fixture
const SYNTHETIC_LEGACY_URL = `https://arc.example.com/webhooks/${SYNTHETIC_LEGACY_TOKEN}`;
const EXPIRES_AT = "2026-11-30T14:00:00.000Z";

const LEGITIMATE_WEBHOOKS = [
  "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa",
  "https://gw.example/webhooks/alerts",
  "https://gw.example/webhooks/orders",
  "https://gw.example/webhooks/my-flow-trigger-hook-2026",
  "https://importer.example/webhooks/abcdefghijklmnopqrstuv",
];

describe("run_notice callback URL redaction", () => {
  it("redacts rn_ callback URLs and NOTIFY_URL env assignments idempotently", () => {
    const inputs = [
      {
        input: `Callback at ${SYNTHETIC_RN_URL} ready`,
        expected: "Callback at https://arc.example.com/webhooks/*** ready",
      },
      {
        input: `RUN_ON_NOTIFY_URL=${SYNTHETIC_RN_URL} bash scripts/runners/run-on.sh`,
        expected: "RUN_ON_NOTIFY_URL=*** bash scripts/runners/run-on.sh",
      },
      {
        input: `LOCK_NOTIFY_URL="${SYNTHETIC_LEGACY_URL}" bash scripts/lock.sh run`,
        expected: 'LOCK_NOTIFY_URL="***" bash scripts/lock.sh run',
      },
    ];
    for (const { input, expected } of inputs) {
      const once = redactRunNoticeUrlInText(input);
      expect(once).toBe(expected);
      expect(once).not.toContain(SYNTHETIC_RN_TOKEN);
      expect(once).not.toContain(SYNTHETIC_LEGACY_TOKEN);
      expect(redactRunNoticeUrlInText(once)).toBe(once);
    }
  });

  it("leaves legitimate generic webhooks, telephony lines, and doc placeholders untouched", () => {
    const preserved = [
      ...LEGITIMATE_WEBHOOKS,
      "RUN_ON_NOTIFY_URL=<url> before run-on.sh, or LOCK_NOTIFY_URL=<url> before lock.sh run",
      'LOCK_NOTIFY_URL="$NOTIFY_URL" bash scripts/lock.sh run',
    ];
    for (const text of preserved) {
      expect(redactRunNoticeUrlInText(text)).toBe(text);
    }
  });

  it("redacts historical pre-rn_ run_notice JSON payloads for both embedded and ACP harness tool results", () => {
    const legacyPayload = JSON.stringify(
      {
        status: "ok",
        url: SYNTHETIC_LEGACY_URL,
        expiresAt: EXPIRES_AT,
        message: `${RUN_NOTICE_RESULT_MESSAGE_MARKER}. When it posts, its result reaches this chat.`,
      },
      null,
      2,
    );

    const embedded = redactRunNoticeMessage({
      role: "toolResult",
      toolCallId: "call-rn-1",
      toolName: "run_notice",
      content: [{ type: "text", text: legacyPayload }],
      details: { status: "ok", url: SYNTHETIC_LEGACY_URL, expiresAt: EXPIRES_AT },
    });
    expect(JSON.stringify(embedded)).not.toContain(SYNTHETIC_LEGACY_TOKEN);
    expect(JSON.parse(embedded.content[0].text)).toEqual(buildRedactedRunNoticeMetadata({ expiresAt: EXPIRES_AT }));
    expect(embedded.details).toEqual({ ...buildRedactedRunNoticeMetadata({ expiresAt: EXPIRES_AT }), sensitive: true });

    const harness = redactRunNoticeMessage({
      role: "toolResult",
      toolCallId: "acp-tool-1",
      toolName: "harness_tool",
      content: [{ type: "text", text: `Created At: 2026-11-30\n${legacyPayload}` }],
    });
    expect(JSON.stringify(harness)).not.toContain(SYNTHETIC_LEGACY_TOKEN);
    expect(harness.content[0].text).toContain(RUN_NOTICE_URL_REDACTED);
    expect(harness.content[0].text).toContain(EXPIRES_AT);
    expect(redactRunNoticeMessage(harness)).toEqual(harness);
  });

  it("redacts truncated non-JSON run_notice tool results without affecting generic webhook tool results", () => {
    const truncated = redactRunNoticeResultText(`{"status":"ok","url":"${SYNTHETIC_LEGACY_URL}","exp`, {
      isRunNoticeTool: true,
    });
    expect(truncated).not.toContain(SYNTHETIC_LEGACY_TOKEN);
    expect(truncated).toContain(RUN_NOTICE_URL_REDACTED);

    const genericWebhookTool = {
      role: "toolResult",
      toolCallId: "call-wh-1",
      toolName: "webhook_create",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            url: "https://tenant.example.test/webhooks/line_aaaaaaaaaaaa",
            alertsUrl: "https://gw.example/webhooks/alerts",
          }),
        },
      ],
    };
    expect(redactRunNoticeMessage(genericWebhookTool)).toBe(genericWebhookTool);
  });

  it("redacts transcript JSONL entries, toolCall arguments, compaction summaries, and serialized lines", () => {
    const entry = {
      type: "message",
      id: "e-1",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "c-1",
            name: "exec",
            arguments: { command: `RUN_ON_NOTIFY_URL=${SYNTHETIC_RN_URL} bash scripts/runners/run-on.sh` },
          },
        ],
      },
    };
    const redactedEntry = redactRunNoticeEntry(entry);
    expect(JSON.stringify(redactedEntry)).not.toContain(SYNTHETIC_RN_TOKEN);
    expect(JSON.stringify(redactedEntry)).toContain("RUN_ON_NOTIFY_URL=***");

    const compaction = redactRunNoticeEntry({
      type: "compaction",
      summary: `Waiting on ${SYNTHETIC_RN_URL} while https://gw.example/webhooks/alerts stays intact`,
    });
    expect(compaction.summary).toBe(
      "Waiting on https://arc.example.com/webhooks/*** while https://gw.example/webhooks/alerts stays intact",
    );

    const legacyLine = JSON.stringify({
      type: "message",
      id: "e-2",
      message: {
        role: "toolResult",
        toolName: "run_notice",
        content: [
          { type: "text", text: JSON.stringify({ status: "ok", url: SYNTHETIC_LEGACY_URL, expiresAt: EXPIRES_AT }) },
        ],
      },
    });
    const redactedLine = redactRunNoticeTranscriptLine(legacyLine);
    expect(redactedLine).not.toContain(SYNTHETIC_LEGACY_TOKEN);
    expect(redactedLine).toContain(RUN_NOTICE_URL_REDACTED);
    expect(redactedLine).toContain(EXPIRES_AT);
  });

  it("blocks unredacted rn_ URLs in backup token-scan while allowing redacted URLs and legitimate webhooks", () => {
    expect(hasTokenShape(SYNTHETIC_RN_URL)).toBe(true);
    const masked = maskTokenShapesInText(SYNTHETIC_RN_URL);
    expect(masked).toBe("https://arc.example.com/webhooks/***");
    expect(hasTokenShape(masked)).toBe(false);

    for (const url of LEGITIMATE_WEBHOOKS) {
      expect(hasTokenShape(url), url).toBe(false);
      expect(maskTokenShapesInText(url), url).toBe(url);
    }
  });
});
