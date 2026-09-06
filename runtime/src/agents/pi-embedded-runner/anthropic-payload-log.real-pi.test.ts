/**
 * What `EASY_ANTHROPIC_PAYLOAD_LOG` actually logs, read through the real pi
 * Anthropic transport.
 *
 * The run-path consumer audit of 2026-09-06 read the payload logger's install
 * site in `run/attempt.ts` (outside the team-chat annotator) as a defect: an
 * operator turning the log on during a team-chat incident would be shown an
 * unattributed payload. That reading is wrong, and the reason is worth a test
 * rather than a comment, because the two diagnostics next to each other in
 * `attempt.ts` read their subject from DIFFERENT places:
 *
 * - the model-copy capture and the telephony capture read `context.messages`,
 *   so they must be installed INNERMOST or they see a pre-annotation array;
 * - the payload logger reads `options.onPayload`, the callback pi-ai invokes
 *   with the built provider request. `buildParams` runs at the transport, from
 *   the context the transport receives -- which is the annotated one, whatever
 *   the logger's own position in the chain.
 *
 * Position still decides one thing, and it is the opposite of what the audit
 * expected. `onPayload` handlers chain inwards-first: a wrapper installed
 * closer to the transport (extra-params, the Anthropic compatibility wrapper,
 * the proxy cache-control wrappers) sets its handler last as the options
 * descend, so it is called FIRST and hands the transformed payload outwards.
 * Installing the logger inside the annotator would put it inside those too, and
 * it would log a payload that is not the one that goes on the wire. The third
 * case here pins that direction so the move cannot be made by accident.
 *
 * The transport is the real `streamAnthropic` with a fake client serving an SSE
 * response: nothing about the payload is built by this file.
 */

import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { streamAnthropic } from "@earendil-works/pi-ai/compat";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { describe, expect, it } from "vitest";
import type { TeamChatRecord, TeamChatRunContext } from "../../sessions/team-chat.js";
import { createAnthropicPayloadLogger } from "../anthropic-payload-log.js";
import { createTestModelRuntime } from "../test-helpers/pi-test-model-runtime.js";
import { installIncomingTeamChatRunInputRecord } from "./run/team-chat-run-input.js";
import { wrapStreamFnAnnotateIncomingTeamChat } from "./team-chat-model-context.js";

const SESSION_KEY = "agent:main:dashboard:4d5e6f70";
const RUN_ID = "run-9f21b0ac";
const BODY = "Heads up: the nightly index rebuild finished with 3 failures.";
const MARKER = '[Team chat: message from agent "sysadmin", not the operator]';

const ENV = { EASY_ANTHROPIC_PAYLOAD_LOG: "1" } as NodeJS.ProcessEnv;

const incoming: TeamChatRecord = {
  threadId: "thread-6b0c1d2e",
  fromAgentId: "sysadmin",
  fromSessionKey: "agent:sysadmin:subagent:a2a-77c1b0de",
  toAgentId: "main",
  toSessionKey: SESSION_KEY,
  deliveryMode: "wake",
  direction: "incoming",
  replyGuidance: false,
};

const runContext: TeamChatRunContext = { record: incoming, runId: RUN_ID };

const testModel: Model<"anthropic-messages"> = {
  id: "claude-payload-log-test",
  name: "Payload log test",
  api: "anthropic-messages",
  provider: "payload-log-test-provider",
  baseUrl: "https://example.invalid",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 16_000,
  maxTokens: 2_048,
};

function sseEvent(name: string, data: Record<string, unknown>): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * pi 0.8x consumes `client.messages.create({stream:true}).asResponse()` and
 * parses the SSE body itself, so the fake client serves a real SSE response.
 */
function buildAnthropicClient() {
  const body =
    sseEvent("message_start", {
      type: "message_start",
      message: {
        id: "msg_payload_log_test",
        type: "message",
        role: "assistant",
        content: [],
        model: testModel.id,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    }) +
    sseEvent("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }) +
    sseEvent("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "noted" },
    }) +
    sseEvent("content_block_stop", { type: "content_block_stop", index: 0 }) +
    sseEvent("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    }) +
    sseEvent("message_stop", { type: "message_stop" });

  return {
    messages: {
      create: () => ({
        asResponse: async () => new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      }),
    },
  };
}

type AnthropicOptions = NonNullable<Parameters<typeof streamAnthropic>[2]>;

/** The real Anthropic transport, against a fake client. This builds the payload. */
const anthropicTransport: StreamFn = (model, context, options) =>
  streamAnthropic(model as Model<"anthropic-messages">, context as Parameters<typeof streamAnthropic>[1], {
    ...(options as AnthropicOptions),
    client: buildAnthropicClient() as unknown as AnthropicOptions["client"],
  });

async function createHarness(name: string) {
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
  const sessionManager = SessionManager.inMemory(name);
  const { session } = await createAgentSession({
    cwd: process.cwd(),
    modelRuntime: (await createTestModelRuntime(testModel)).runtime,
    model: testModel,
    tools: [],
    resourceLoader,
    sessionManager,
    settingsManager,
  });
  return session;
}

type LoggedRequest = { stage: string; payload?: { messages?: { role: string; content: unknown }[] } };

function makeLogger() {
  const lines: string[] = [];
  const logger = createAnthropicPayloadLogger({
    env: ENV,
    runId: RUN_ID,
    sessionKey: SESSION_KEY,
    writer: { filePath: "/dev/null", write: (line: string) => lines.push(line) } as never,
  });
  if (!logger) {
    throw new Error("payload logger disabled despite EASY_ANTHROPIC_PAYLOAD_LOG=1");
  }
  return {
    logger,
    requests: () => lines.map((line) => JSON.parse(line) as LoggedRequest).filter((e) => e.stage === "request"),
  };
}

/**
 * The model-visible text of a logged Anthropic payload, joined.
 *
 * Read out of the blocks rather than off `JSON.stringify`: a stringified array
 * escapes the marker's own quotes, so a `toContain(MARKER)` against it fails
 * while the marker is plainly there -- and the control's `not.toContain` then
 * passes for the same wrong reason.
 */
function payloadText(request: LoggedRequest): string {
  const texts: string[] = [];
  for (const message of request.payload?.messages ?? []) {
    const content = message.content;
    if (typeof content === "string") {
      texts.push(content);
      continue;
    }
    if (!Array.isArray(content)) {
      continue;
    }
    for (const block of content) {
      const typed = block as { type?: unknown; text?: unknown };
      if (typed?.type === "text" && typeof typed.text === "string") {
        texts.push(typed.text);
      }
    }
  }
  return texts.join("\n");
}

describe("the Anthropic payload log against the real pi transport", () => {
  it("logs the annotated array: the teammate's turn carries its marker", async () => {
    const session = await createHarness("payload-log-annotated");
    const { logger, requests } = makeLogger();
    // The order `run/attempt.ts` installs: the annotator first (inner), the
    // payload logger after it (outer). The audit read this as "the logger sees
    // the array before the marker"; it does not, because the payload is built
    // at the transport from the context the transport receives.
    const unstamp = installIncomingTeamChatRunInputRecord({ agent: session.agent, teamChat: runContext });
    session.agent.streamFunction = logger.wrapStreamFn(wrapStreamFnAnnotateIncomingTeamChat(anthropicTransport));

    try {
      await session.prompt(BODY);

      const logged = requests();
      expect(logged).toHaveLength(1);
      const text = payloadText(logged[0]);
      expect(text).toContain(MARKER);
      expect(text).toContain(BODY);
      // Exactly once: the annotator marks the teammate's own words and nothing else.
      expect(text.split(MARKER).length - 1).toBe(1);
    } finally {
      unstamp?.();
      session.dispose();
    }
  });

  it("logs no marker when the annotator is not in the chain -- the control", async () => {
    const session = await createHarness("payload-log-unannotated");
    const { logger, requests } = makeLogger();
    const unstamp = installIncomingTeamChatRunInputRecord({ agent: session.agent, teamChat: runContext });
    session.agent.streamFunction = logger.wrapStreamFn(anthropicTransport);

    try {
      await session.prompt(BODY);

      const logged = requests();
      expect(logged).toHaveLength(1);
      const text = payloadText(logged[0]);
      // The same turn, the same record, the same logger: only the annotator is
      // missing. So the assertion above is one the chain can fail.
      expect(text).not.toContain(MARKER);
      expect(text).toContain(BODY);
    } finally {
      unstamp?.();
      session.dispose();
    }
  });

  it("logs the payload AFTER the wrappers nearer the transport have rewritten it", async () => {
    const session = await createHarness("payload-log-inner-rewrite");
    const { logger, requests } = makeLogger();
    // A stand-in for extra-params / the Anthropic compatibility wrapper / the
    // proxy cache-control wrappers: installed nearer the transport, so its
    // `onPayload` runs first and the logger sees its result. Move the logger
    // inside those and this stops being true -- the log would then show a
    // payload that never went on the wire.
    const rewriteNearTransport: StreamFn = (model, context, options) => {
      const outer = options?.onPayload;
      return anthropicTransport(model, context, {
        ...options,
        onPayload: (payload, payloadModel) => {
          (payload as Record<string, unknown>).metadata = { user_id: "rewritten-nearer-the-transport" };
          return outer?.(payload, payloadModel);
        },
      });
    };
    session.agent.streamFunction = logger.wrapStreamFn(wrapStreamFnAnnotateIncomingTeamChat(rewriteNearTransport));

    try {
      await session.prompt("plain operator turn");

      const logged = requests();
      expect(logged).toHaveLength(1);
      expect((logged[0].payload as Record<string, unknown> | undefined)?.metadata).toEqual({
        user_id: "rewritten-nearer-the-transport",
      });
    } finally {
      session.dispose();
    }
  });
});
