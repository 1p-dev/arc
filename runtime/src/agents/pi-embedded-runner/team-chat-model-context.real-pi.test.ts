import type { AgentMessage, StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { describe, expect, it, vi } from "vitest";
import type { TeamChatRecord } from "../../sessions/team-chat.js";
import { createTestModelRuntime } from "../test-helpers/pi-test-model-runtime.js";
import { installAgentReplyTimeContext } from "./run/reply-time-context.js";
import { wrapStreamFnAnnotateIncomingTeamChat } from "./team-chat-model-context.js";

/**
 * The 0.3.193 shakedown of ai.host.example.com reported team-chat messages "delivered
 * with an empty body", five times in five sessions (N5). Nothing was delivered
 * empty: the driver's own transcript holds NO record at either of the two
 * moments it reported one. What the model was handed was the runtime's own
 * hidden time context wearing a teammate's name.
 *
 * `installAgentReplyTimeContext` appends an `openclaw.reply_time_context`
 * custom record at pi's steering seam, so it is the LAST message of the
 * provider payload. `convertToLlm` rebuilds every custom record as a bare
 * `{ role: "user", content, timestamp }` -- customType, details and provenance
 * all gone -- and the annotator's run-record fallback then marked it:
 *
 *   [Team chat: message from agent "sysadmin", not the operator]
 *
 *   [system] time: 10:12:09pm 5/Sep/2026 UTC [/system]
 *
 * A teammate message with no body, and the teammate's real turn left bare on
 * the same request.
 *
 * This drives the real pi session (the SDK's custom-aware `convertToLlm`, the
 * real reply-time installer, the real annotator) and reads the exact
 * provider-bound payload.
 */

const minuteStart = Date.UTC(2026, 8, 5, 22, 10, 13, 0);
const replyTimeContext = "[system] time: 10:10:33pm 5/Sep/2026 UTC [/system]";
const inboundContext = "[system] time: 10:10:13pm 5/Sep/2026 UTC [/system]";
const BODY = "Heads up: job 703e15c2 was cancelled mid-flight. Stated reason: shakedown interrupt probe I.1.";
const MARKER = '[Team chat: message from agent "sysadmin", not the operator]';

const incoming: TeamChatRecord = {
  threadId: "thread-319d606a",
  fromAgentId: "sysadmin",
  fromSessionKey: "agent:sysadmin:subagent:a2a-e5b23466",
  toAgentId: "main",
  toSessionKey: "agent:main:dashboard:23ddf091",
  deliveryMode: "wake",
  direction: "incoming",
  replyGuidance: false,
};

const testModel: Model<"openai-completions"> = {
  id: "team-chat-payload-test",
  name: "Team chat payload test",
  api: "openai-completions",
  provider: "team-chat-test-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function completedStream(text: string) {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    stopReason: "stop",
    api: testModel.api,
    provider: testModel.provider,
    model: testModel.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: minuteStart + 21_000,
  };
  const stream = createAssistantMessageEventStream();
  stream.push({ type: "done", reason: "stop", message });
  stream.end();
  return stream;
}

function textOf(message: unknown): string {
  const content = (message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      const text = (block as { type?: unknown; text?: unknown }).text;
      return (block as { type?: unknown }).type === "text" && typeof text === "string" ? text : "";
    })
    .join("\n");
}

describe("team-chat attribution against the real pi payload", () => {
  it("attributes the teammate turn and never the runtime's hidden time context", async () => {
    const contexts: Parameters<StreamFn>[1][] = [];
    const streamFn = vi.fn<StreamFn>((_model, context) => {
      contexts.push(context);
      return completedStream("noted");
    });
    const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: process.cwd(),
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    const sessionManager = SessionManager.inMemory("team-chat-model-context");
    const { session } = await createAgentSession({
      cwd: process.cwd(),
      modelRuntime: (await createTestModelRuntime(testModel)).runtime,
      model: testModel,
      tools: [],
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    // The wrapper order `run/attempt.ts` installs: the annotator sits outside
    // the provider call and inside the tool-name wrappers.
    session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(streamFn, incoming);
    await session.sendCustomMessage(
      {
        customType: "openclaw.inbound_context",
        content: inboundContext,
        display: false,
        details: { source: "request_context" },
      },
      { triggerTurn: false },
    );
    const remove = installAgentReplyTimeContext({
      agent: session.agent,
      now: () => minuteStart + 20_000,
    });

    try {
      // A teammate `send` to an idle agent arrives as its own turn; the
      // in-memory copy carries no `teamChat` stamp, which is what the run
      // record is a fallback for.
      await session.prompt(BODY);

      expect(streamFn).toHaveBeenCalledOnce();
      const delivered = (contexts[0]?.messages ?? []) as AgentMessage[];
      const payload = delivered.map(textOf).join("\n");

      // The hidden reply-time record is the last message of the payload: the
      // exact seat the marker was landing in.
      const last = delivered.at(-1);
      expect(textOf(last)).toBe(replyTimeContext);
      expect(payload.split(MARKER).length - 1).toBe(1);

      // The one marker is on the teammate's own words, with the body whole.
      const marked = delivered.filter((message) => textOf(message).includes(MARKER));
      expect(marked).toHaveLength(1);
      expect(textOf(marked[0])).toBe(`${MARKER}\n\n${BODY}`);

      // The inbound-context record is not teammate speech either.
      const inbound = delivered.find((message) => textOf(message) === inboundContext);
      expect(inbound).toBeDefined();
    } finally {
      remove();
      session.dispose();
    }
  });
});
