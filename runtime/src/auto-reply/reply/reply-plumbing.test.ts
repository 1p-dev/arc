import { afterEach, describe, expect, it } from "vitest";
import { slackPlugin } from "../../../extensions/slack/index.js";
import type { SubagentRunRecord } from "../../agents/subagent-registry.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { formatDurationCompact } from "../../infra/format-time/format-duration.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";
import type { TemplateContext } from "../templating.js";
import { buildThreadingToolContext } from "./agent-runner-utils.js";
import { applyReplyThreading } from "./reply-payloads.js";
import {
  describeRunStatus,
  formatRunLabel,
  formatRunStatus,
  resolveSubagentLabel,
  sortSubagentRuns,
} from "./subagents-utils.js";

/**
 * Per-channel threading now lives in the channel plugins
 * (`plugin.threading.buildToolContext` / `allowExplicitReplyTagsWhenOff`), so the
 * cases that exercise a channel's own rules have to register that plugin. Slack is
 * the reference implementation: it owns both surfaces.
 */
function activateSlackPlugin() {
  setActivePluginRegistry(createTestRegistry([{ pluginId: "slack", source: "test", plugin: slackPlugin }]));
}

afterEach(() => {
  // Back to the process default so the channel-plugin lookups of any sibling
  // suite sharing this fork see what they saw before.
  setActivePluginRegistry(createEmptyPluginRegistry());
});

describe("buildThreadingToolContext", () => {
  const cfg = {} as PlayerOneConfig;

  it("prefers OriginatingTo over To for channels without a threading adapter", () => {
    // The origin target is the whole contract for adapter-less channels, and
    // OriginatingTo wins. WhatsApp is the channel where the two differ most:
    // To is the bot's OWN number (`selfE164`), OriginatingTo is the chat.
    const sessionCtx = {
      Provider: "whatsapp",
      OriginatingChannel: "whatsapp",
      From: "123@g.us",
      To: "+15550001",
      OriginatingTo: "123@g.us",
    } as TemplateContext;

    const result = buildThreadingToolContext({
      sessionCtx,
      config: cfg,
      hasRepliedRef: undefined,
    });

    expect(result).toMatchObject({
      currentChannelId: "123@g.us",
      currentChannelProvider: "whatsapp",
    });
    expect(result.currentChannelId).not.toBe("+15550001");
  });

  it("falls back to To when the channel supplies no OriginatingTo", () => {
    const sessionCtx = {
      Provider: "whatsapp",
      To: "+15550001",
    } as TemplateContext;

    const result = buildThreadingToolContext({
      sessionCtx,
      config: cfg,
      hasRepliedRef: undefined,
    });

    expect(result.currentChannelId).toBe("+15550001");
  });

  it("uses the recipient id for other channels", () => {
    const sessionCtx = {
      Provider: "telegram",
      From: "user:42",
      To: "chat:99",
    } as TemplateContext;

    const result = buildThreadingToolContext({
      sessionCtx,
      config: cfg,
      hasRepliedRef: undefined,
    });

    expect(result.currentChannelId).toBe("chat:99");
  });

  /**
   * Regression guard for #383, which read the fallback as "the tool context
   * becomes the bot's own address" for the adapter-less channels. It does not:
   * every one of them sets OriginatingTo to the conversation, so the fallback
   * already lands on the chat. These cases carry the shapes the real monitors
   * emit, so the guard breaks if a channel ever stops setting OriginatingTo.
   *
   * - whatsapp: `extensions/whatsapp/src/auto-reply/monitor/process-message.ts`
   *   (`To: msg.to` = selfE164, `OriginatingTo: msg.from` = the conversation)
   * - signal: `extensions/signal/src/monitor/event-handler.ts` (both already
   *   normalized through `normalizeSignalMessagingTarget`, so no `signal:` prefix)
   * - imessage: ships out of tree; core only owns the `OriginatingTo ?? To` rule
   */
  const originTargetCases: Array<{
    label: string;
    sessionCtx: TemplateContext;
    expected: string;
    notBotAddress?: string;
  }> = [
    {
      label: "whatsapp direct",
      sessionCtx: {
        Provider: "whatsapp",
        OriginatingChannel: "whatsapp",
        ChatType: "direct",
        From: "+15550001",
        To: "+15559999",
        OriginatingTo: "+15550001",
      } as TemplateContext,
      expected: "+15550001",
      notBotAddress: "+15559999",
    },
    {
      label: "whatsapp group",
      sessionCtx: {
        Provider: "whatsapp",
        OriginatingChannel: "whatsapp",
        ChatType: "group",
        From: "120363400000000001@g.us",
        To: "+15559999",
        OriginatingTo: "120363400000000001@g.us",
      } as TemplateContext,
      expected: "120363400000000001@g.us",
      notBotAddress: "+15559999",
    },
    {
      label: "signal direct",
      sessionCtx: {
        Provider: "signal",
        OriginatingChannel: "signal",
        ChatType: "direct",
        From: "signal:+15550002",
        To: "+15550002",
        OriginatingTo: "+15550002",
      } as TemplateContext,
      expected: "+15550002",
    },
    {
      label: "signal group",
      sessionCtx: {
        Provider: "signal",
        OriginatingChannel: "signal",
        ChatType: "group",
        From: "group:VWATOdKF2hc8zdOS76q9tb0+5BI522e03QLDAq/9yPg=",
        To: "group:VWATOdKF2hc8zdOS76q9tb0+5BI522e03QLDAq/9yPg=",
        OriginatingTo: "group:VWATOdKF2hc8zdOS76q9tb0+5BI522e03QLDAq/9yPg=",
      } as TemplateContext,
      expected: "group:VWATOdKF2hc8zdOS76q9tb0+5BI522e03QLDAq/9yPg=",
    },
    {
      label: "imessage direct",
      sessionCtx: {
        Provider: "imessage",
        OriginatingChannel: "imessage",
        ChatType: "direct",
        From: "imessage:+15550001",
        To: "chat_id:12",
        OriginatingTo: "chat_id:12",
      } as TemplateContext,
      expected: "chat_id:12",
    },
    {
      label: "imessage group",
      sessionCtx: {
        Provider: "imessage",
        OriginatingChannel: "imessage",
        ChatType: "group",
        From: "imessage:group:7",
        To: "chat_id:7",
        OriginatingTo: "chat_id:7",
      } as TemplateContext,
      expected: "chat_id:7",
    },
  ];

  for (const testCase of originTargetCases) {
    it(`binds ${testCase.label} tool context to the conversation`, () => {
      const result = buildThreadingToolContext({
        sessionCtx: testCase.sessionCtx,
        config: cfg,
        hasRepliedRef: undefined,
      });

      expect(result.currentChannelId).toBe(testCase.expected);
      if (testCase.notBotAddress) {
        expect(result.currentChannelId).not.toBe(testCase.notBotAddress);
      }
    });
  }

  it("prefers MessageThreadId for Slack tool threading", () => {
    activateSlackPlugin();
    const sessionCtx = {
      Provider: "slack",
      To: "channel:C1",
      MessageThreadId: "123.456",
    } as TemplateContext;

    const result = buildThreadingToolContext({
      sessionCtx,
      config: { channels: { slack: { replyToMode: "all" } } } as PlayerOneConfig,
      hasRepliedRef: undefined,
    });

    // The Slack plugin owns this shape: bare channel id, MessageThreadId as thread ts.
    expect(result.currentChannelId).toBe("C1");
    expect(result.currentThreadTs).toBe("123.456");
    expect(result.currentChannelProvider).toBe("slack");
  });
});

describe("applyReplyThreading auto-threading", () => {
  it("sets replyToId to currentMessageId even without [[reply_to_current]] tag", () => {
    const result = applyReplyThreading({
      payloads: [{ text: "Hello" }],
      replyToMode: "first",
      currentMessageId: "42",
    });

    expect(result).toHaveLength(1);
    expect(result[0].replyToId).toBe("42");
  });

  it("threads only first payload when mode is 'first'", () => {
    const result = applyReplyThreading({
      payloads: [{ text: "A" }, { text: "B" }],
      replyToMode: "first",
      currentMessageId: "42",
    });

    expect(result).toHaveLength(2);
    expect(result[0].replyToId).toBe("42");
    expect(result[1].replyToId).toBeUndefined();
  });

  it("threads all payloads when mode is 'all'", () => {
    const result = applyReplyThreading({
      payloads: [{ text: "A" }, { text: "B" }],
      replyToMode: "all",
      currentMessageId: "42",
    });

    expect(result).toHaveLength(2);
    expect(result[0].replyToId).toBe("42");
    expect(result[1].replyToId).toBe("42");
  });

  it("strips replyToId when mode is 'off'", () => {
    const result = applyReplyThreading({
      payloads: [{ text: "A" }],
      replyToMode: "off",
      currentMessageId: "42",
    });

    expect(result).toHaveLength(1);
    expect(result[0].replyToId).toBeUndefined();
  });

  it("does not bypass off mode for Slack when reply is implicit", () => {
    const result = applyReplyThreading({
      payloads: [{ text: "A" }],
      replyToMode: "off",
      replyToChannel: "slack",
      currentMessageId: "42",
    });

    expect(result).toHaveLength(1);
    expect(result[0].replyToId).toBeUndefined();
  });

  it("strips explicit tags for Slack when off mode disallows tags", () => {
    // allowExplicitReplyTagsWhenOff: false is declared by the Slack plugin.
    activateSlackPlugin();
    const result = applyReplyThreading({
      payloads: [{ text: "[[reply_to_current]]A" }],
      replyToMode: "off",
      replyToChannel: "slack",
      currentMessageId: "42",
    });

    expect(result).toHaveLength(1);
    expect(result[0].replyToId).toBeUndefined();
  });

  it("keeps explicit tags for Telegram when off mode is enabled", () => {
    const result = applyReplyThreading({
      payloads: [{ text: "[[reply_to_current]]A" }],
      replyToMode: "off",
      replyToChannel: "telegram",
      currentMessageId: "42",
    });

    expect(result).toHaveLength(1);
    expect(result[0].replyToId).toBe("42");
    expect(result[0].replyToTag).toBe(true);
  });

  it("resolves [[reply_to_current]] to currentMessageId when replyToMode is 'all'", () => {
    // Mattermost-style scenario: agent responds with [[reply_to_current]] and replyToMode
    // is "all". The tag should resolve to the inbound message id.
    const result = applyReplyThreading({
      payloads: [{ text: "[[reply_to_current]] some reply text" }],
      replyToMode: "all",
      currentMessageId: "mm-post-abc123",
    });

    expect(result).toHaveLength(1);
    expect(result[0].replyToId).toBe("mm-post-abc123");
    expect(result[0].replyToTag).toBe(true);
    expect(result[0].text).toBe("some reply text");
  });

  it("resolves [[reply_to:<id>]] to explicit id when replyToMode is 'all'", () => {
    const result = applyReplyThreading({
      payloads: [{ text: "[[reply_to:mm-post-xyz789]] threaded reply" }],
      replyToMode: "all",
      currentMessageId: "mm-post-abc123",
    });

    expect(result).toHaveLength(1);
    expect(result[0].replyToId).toBe("mm-post-xyz789");
    expect(result[0].text).toBe("threaded reply");
  });

  it("sets replyToId via implicit threading when replyToMode is 'all'", () => {
    // Even without explicit tags, replyToMode "all" should set replyToId
    // to currentMessageId for threading.
    const result = applyReplyThreading({
      payloads: [{ text: "hello" }],
      replyToMode: "all",
      currentMessageId: "mm-post-abc123",
    });

    expect(result).toHaveLength(1);
    expect(result[0].replyToId).toBe("mm-post-abc123");
  });
});

const baseRun: SubagentRunRecord = {
  runId: "run-1",
  childSessionKey: "agent:main:subagent:abc",
  requesterSessionKey: "agent:main:main",
  requesterDisplayKey: "main",
  task: "do thing",
  cleanup: "keep",
  createdAt: 1000,
  startedAt: 1000,
};

describe("subagents utils", () => {
  it("resolves labels from label, task, or fallback", () => {
    expect(resolveSubagentLabel({ ...baseRun, label: "Label" })).toBe("Label");
    expect(resolveSubagentLabel({ ...baseRun, label: " ", task: "Task" })).toBe("Task");
    expect(resolveSubagentLabel({ ...baseRun, label: " ", task: " " }, "fallback")).toBe("fallback");
  });

  it("formats run labels with truncation", () => {
    const long = "x".repeat(100);
    const run = { ...baseRun, label: long };
    const formatted = formatRunLabel(run, { maxLength: 10 });
    expect(formatted.startsWith("x".repeat(10))).toBe(true);
    expect(formatted.endsWith("…")).toBe(true);
  });

  it("sorts subagent runs by newest start/created time", () => {
    const runs: SubagentRunRecord[] = [
      { ...baseRun, runId: "run-1", createdAt: 1000, startedAt: 1000 },
      { ...baseRun, runId: "run-2", createdAt: 1200, startedAt: 1200 },
      { ...baseRun, runId: "run-3", createdAt: 900 },
    ];
    const sorted = sortSubagentRuns(runs);
    expect(sorted.map((run) => run.runId)).toEqual(["run-2", "run-1", "run-3"]);
  });

  it("formats run status from outcome and timestamps", () => {
    expect(formatRunStatus({ ...baseRun })).toBe("running");
    expect(formatRunStatus({ ...baseRun, endedAt: 2000, outcome: { status: "ok" } })).toBe("done");
    expect(formatRunStatus({ ...baseRun, endedAt: 2000, outcome: { status: "timeout" } })).toBe("timeout");
  });

  it("formats a halted run as stopped, not as failed, in the operator's /subagents list too", () => {
    const halted = {
      ...baseRun,
      endedAt: 2000,
      outcome: { status: "error" as const, error: "killed" },
      endedReason: "subagent-killed" as const,
    };
    expect(formatRunStatus(halted)).toBe("stopped");
    expect(describeRunStatus(halted)).toBe("stopped");
    expect(describeRunStatus({ ...baseRun, endedAt: 2000, outcome: { status: "error", error: "boom" } })).toBe(
      "failed",
    );
  });

  it("formats duration compact for seconds and minutes", () => {
    expect(formatDurationCompact(45_000)).toBe("45s");
    expect(formatDurationCompact(65_000)).toBe("1m5s");
  });
});
