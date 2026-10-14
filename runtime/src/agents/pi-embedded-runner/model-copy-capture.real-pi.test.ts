/**
 * The session-scoped model-copy capture, read through the real pi seam.
 *
 * The mai reading lane of 2026-09-06 could not answer "what did the model
 * receive for this session" on a live install: `.prompt-capture.json` keeps a
 * history COUNT and drops the array, and every instrument that carries the
 * provider copy is env- or config-gated, so turning one on costs a restart or
 * a config write. This drives the real pi session (the SDK's custom-aware
 * `convertToLlm`, the real reply-time installer, the real team-chat annotator)
 * with the capture installed exactly where `run/attempt.ts` installs it --
 * innermost, inside the annotator -- and reads the captured file back.
 *
 * What the capture must show, because these are the two things the 0.3.193
 * shakedown could not see: the runtime's own hidden reply-time context record
 * as the LAST message of the payload, and the teammate's turn carrying its
 * attribution marker on its own words.
 *
 * The harness is the one in `team-chat-model-context.real-pi.test.ts`.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent/core/resource-loader";
import { createAgentSession } from "@earendil-works/pi-coding-agent/core/sdk";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { SettingsManager } from "@earendil-works/pi-coding-agent/core/settings-manager";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PLAYER_ONE_STATE_DIR_ENV } from "../../canon/env-names.js";
import {
  createModelCopyCapture,
  listModelCopyCaptures,
  readModelCopyCapture,
  resolveModelCopyDir,
} from "../../sessions/model-copy-capture.js";
import type { TeamChatRecord, TeamChatRunContext } from "../../sessions/team-chat.js";
import { createTestModelRuntime } from "../test-helpers/pi-test-model-runtime.js";
import { installAgentReplyTimeContext } from "./run/reply-time-context.js";
import { installIncomingTeamChatRunInputRecord } from "./run/team-chat-run-input.js";
import { wrapStreamFnAnnotateIncomingTeamChat } from "./team-chat-model-context.js";

const AGENT = "main";
const SESSION_ID = "1a2b3c4d-0000-4000-8000-00000000cafe";
const SESSION_KEY = "agent:main:dashboard:1a2b3c4d";

const minuteStart = Date.UTC(2026, 8, 5, 22, 10, 13, 0);
const replyTimeContext = "[system] time: 10:10:33pm 5/Sep/2026 UTC [/system]";
const BODY = "Heads up: job 703e15c2 was cancelled mid-flight.";
const MARKER = '[Team chat: message from agent "sysadmin", not the operator]';

const incoming: TeamChatRecord = {
  threadId: "thread-319d606a",
  fromAgentId: "sysadmin",
  fromSessionKey: "agent:sysadmin:subagent:a2a-e5b23466",
  toAgentId: "main",
  toSessionKey: SESSION_KEY,
  deliveryMode: "wake",
  direction: "incoming",
  replyGuidance: false,
};

const RUN_ID = "run-c06df44e";
const runContext: TeamChatRunContext = { record: incoming, runId: RUN_ID };

const testModel: Model<"openai-completions"> = {
  id: "model-copy-capture-test",
  name: "Model copy capture test",
  api: "openai-completions",
  provider: "model-copy-test-provider",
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

async function createHarness(name: string) {
  const streamFn = vi.fn<StreamFn>(() => completedStream("noted"));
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
  return { session, streamFn };
}

type CapturedMessage = { index: number; role: string; text: string; timestamp?: string };
type CapturedRecord = {
  sessionKey?: string;
  sessionId?: string;
  runId?: string;
  request?: number;
  messageCount?: number;
  messages?: CapturedMessage[];
};

let root: string;
const previousEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "model-copy-real-pi-"));
  for (const name of [PLAYER_ONE_STATE_DIR_ENV.easy, PLAYER_ONE_STATE_DIR_ENV.legacy]) {
    previousEnv[name] = process.env[name];
  }
  process.env.PLAYER_ONE_STATE_DIR = path.join(root, "state");
  delete process.env[PLAYER_ONE_STATE_DIR_ENV.legacy];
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

describe("model-copy capture against the real pi payload", () => {
  it("captures the provider copy of a teammate turn: the marker on its own words, the reply-time record last", async () => {
    const { session, streamFn } = await createHarness("model-copy-capture-on");
    const capture = createModelCopyCapture({
      entry: { captureModelCopy: true },
      agentId: AGENT,
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
      runId: RUN_ID,
      provider: testModel.provider,
      modelId: testModel.id,
      modelApi: testModel.api,
    });
    expect(capture).toBeDefined();

    // The wrapper order `run/attempt.ts` installs: the capture is INNERMOST,
    // so the array it sees is the one the annotator has already marked.
    const unstamp = installIncomingTeamChatRunInputRecord({ agent: session.agent, teamChat: runContext });
    session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(capture!.wrapStreamFn(streamFn));
    const remove = installAgentReplyTimeContext({ agent: session.agent, now: () => minuteStart + 20_000 });

    try {
      await session.prompt(BODY);
      expect(streamFn).toHaveBeenCalledOnce();

      const files = listModelCopyCaptures({ agentId: AGENT, sessionId: SESSION_ID });
      expect(files.map((row) => row.file)).toEqual([`${RUN_ID}-1.json`]);
      expect(files[0]?.runId).toBe(RUN_ID);
      expect(files[0]?.request).toBe(1);

      const record = readModelCopyCapture({
        agentId: AGENT,
        sessionId: SESSION_ID,
        file: `${RUN_ID}-1.json`,
      }) as CapturedRecord;
      expect(record.sessionKey).toBe(SESSION_KEY);
      expect(record.sessionId).toBe(SESSION_ID);
      const messages = record.messages ?? [];
      expect(messages.length).toBeGreaterThan(1);
      expect(record.messageCount).toBe(messages.length);

      // The runtime's own hidden time context, the record the shakedown read as
      // an empty teammate message, is last and is captured as itself.
      expect(messages.at(-1)?.text).toBe(replyTimeContext);

      // The teammate's turn, with its attribution marker on its own words and
      // the body whole -- exactly once across the whole payload.
      const marked = messages.filter((message) => message.text.includes(MARKER));
      expect(marked).toHaveLength(1);
      expect(marked[0]?.text).toBe(`${MARKER}\n\n${BODY}`);

      // Every message carries its seat and its role, so a reading lane can say
      // where in the payload a thing sat without opening a transcript.
      expect(messages.map((message) => message.index)).toEqual(messages.map((_message, index) => index));
      expect(new Set(messages.map((message) => message.role)).has("user")).toBe(true);
    } finally {
      remove();
      unstamp?.();
      session.dispose();
    }
  });

  it("captures nothing for the same turn when the session did not ask", async () => {
    const sessionId = `${SESSION_ID}-off`;
    const { session, streamFn } = await createHarness("model-copy-capture-off");
    const capture = createModelCopyCapture({
      entry: undefined,
      agentId: AGENT,
      sessionId,
      sessionKey: SESSION_KEY,
      runId: RUN_ID,
    });
    expect(capture).toBeUndefined();

    const unstamp = installIncomingTeamChatRunInputRecord({ agent: session.agent, teamChat: runContext });
    session.agent.streamFunction = wrapStreamFnAnnotateIncomingTeamChat(streamFn);
    const remove = installAgentReplyTimeContext({ agent: session.agent, now: () => minuteStart + 20_000 });

    try {
      await session.prompt(BODY);
      expect(streamFn).toHaveBeenCalledOnce();
      const dir = resolveModelCopyDir({ agentId: AGENT, sessionId });
      expect(fs.existsSync(dir)).toBe(false);
      expect(listModelCopyCaptures({ agentId: AGENT, sessionId })).toEqual([]);

      // The control: the same fixture is writable, so the empty listing is the
      // switch being off and not a temp directory that never worked.
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "control-1.json"), '{"control":true}\n', "utf8");
      expect(listModelCopyCaptures({ agentId: AGENT, sessionId }).map((row) => row.file)).toEqual(["control-1.json"]);
    } finally {
      remove();
      unstamp?.();
      session.dispose();
    }
  });
});
