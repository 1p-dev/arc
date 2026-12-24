import "./reply.directive.directive-behavior.e2e-mocks.js";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { saveMediaBuffer } from "../media/store.js";
import {
  installDirectiveBehaviorE2EHooks,
  makeWhatsAppDirectiveConfig,
  mockEmbeddedTextResult,
  runEmbeddedPiAgentMock,
  sessionStorePath,
  TEST_MODEL_REF,
  withTempHome,
} from "./reply.directive.directive-behavior.e2e-harness.js";
import { dispatchReplyFromConfig } from "./reply/dispatch-from-config.js";
import type { ReplyDispatcher } from "./reply/reply-dispatcher.js";
import { buildTestCtx } from "./reply/test-ctx.js";
import { createAcpSessionMeta } from "./reply/test-fixtures/acp-runtime.js";
import type { MsgContext } from "./templating.js";
import type { ReplyPayload } from "./types.js";

/**
 * A chat on a coding harness hands outside messages to the harness alone. The dispatch, the reply resolver and the
 * command handlers are the real ones, and the chat is a harness's by its stored row; only what starts a model is
 * replaced.
 */
const starts = vi.hoisted(() => ({ btw: vi.fn(), compact: vi.fn(), spawn: vi.fn(), transcribe: vi.fn() }));
vi.mock("../agents/btw.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/btw.js")>()),
  runBtwSideQuestion: starts.btw,
}));
vi.mock("../agents/compaction-request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/compaction-request.js")>()),
  requestSessionCompaction: starts.compact,
}));
vi.mock("../agents/subagent-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/subagent-spawn.js")>()),
  spawnSubagentDirect: starts.spawn,
}));
vi.mock("../gateway/server-methods/agent-audio-transcription.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/server-methods/agent-audio-transcription.js")>()),
  transcribeAudioAttachments: starts.transcribe,
}));
vi.mock("../jobs/model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jobs/model/coordination-context.js")>()),
  resolveWorkspaceIdForLocalPathSync: () => "ws-test",
}));

const HARNESS_CHAT = "agent:main:harness-chat-1";
const PLAIN_CHAT = "agent:main:plain-chat-1";
/** What the harness's own door answers a plain message from outside with. */
const HARNESS_ANSWER = "the harness was not given it";
const OWNER = { SessionOwnerAuthority: true, CommandAuthorized: true } as const;
const CONTACT = { CommandAuthorized: false } as const;
const CONTACT_WITH_COMMANDS = { CommandAuthorized: true } as const;

async function send(params: {
  home: string;
  text: string;
  who: Partial<MsgContext>;
  sessionKey?: string;
  defaults?: Record<string, unknown>;
  session?: Record<string, unknown>;
}) {
  const storePath = sessionStorePath(params.home);
  await SessionStore.upsert(storePath, HARNESS_CHAT, {
    sessionId: "harness-session-1",
    updatedAt: Date.now(),
    acp: createAcpSessionMeta(),
  });
  mockEmbeddedTextResult("model answer");
  starts.btw.mockReset().mockResolvedValue({ text: "side answer" });
  starts.compact.mockReset().mockResolvedValue({ status: "joined", episodeId: "episode-1" });
  starts.spawn.mockReset().mockResolvedValue({ status: "accepted", childSessionKey: "agent:main:x", runId: "run-1" });
  starts.transcribe.mockReset().mockResolvedValue({ message: "spoken plan", voiceTranscriptionFailed: false });
  const finals: string[] = [];
  const dispatcher: ReplyDispatcher = {
    sendToolResult: vi.fn(() => true),
    sendBlockReply: vi.fn(() => true),
    sendFinalReply: vi.fn((payload: ReplyPayload) => {
      finals.push(payload.text ?? "");
      return true;
    }),
    waitForIdle: vi.fn(async () => {}),
    getQueuedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
    markComplete: vi.fn(),
  };
  const ctx = buildTestCtx({
    Body: params.text,
    BodyForAgent: params.text,
    RawBody: params.text,
    CommandBody: params.text,
    From: "+1222",
    To: "+2000",
    SenderE164: "+1222",
    SessionKey: params.sessionKey ?? HARNESS_CHAT,
    ...params.who,
  });
  const cfg = makeWhatsAppDirectiveConfig(
    params.home,
    { model: TEST_MODEL_REF, ...params.defaults },
    { acp: { enabled: true, dispatch: { enabled: true } }, session: { store: storePath, ...params.session } },
  ) as unknown as PlayerOneConfig;
  await dispatchReplyFromConfig({ ctx, cfg, dispatcher });
  return { finals, ctx };
}

function expectNoModelStarted() {
  expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
  expect(starts.btw).not.toHaveBeenCalled();
  expect(starts.compact).not.toHaveBeenCalled();
  expect(starts.spawn).not.toHaveBeenCalled();
  expect(starts.transcribe).not.toHaveBeenCalled();
}

async function writeVoiceNote(): Promise<string> {
  const saved = await saveMediaBuffer(Buffer.from("voice-note-bytes"), "audio/ogg", "inbound", undefined, "note.ogg");
  return saved.path;
}

// `get-reply-directives.ts` loads workspace skill commands only when a model alias is configured.
const SKILL_ALIAS_DEFAULTS = {
  models: { [TEST_MODEL_REF]: { alias: "primary" } },
};

async function writeDemoSkill(home: string) {
  const dir = path.join(home, "player-one", "skills", "demo-skill");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "SKILL.md"),
    "---\nname: demo-skill\ndescription: Demo skill\n---\n\n# demo-skill\n",
  );
}

describe("a chat on a coding harness hands outside messages to the harness alone", () => {
  installDirectiveBehaviorE2EHooks();

  it.each([
    ["a plain message", "what is the plan?", CONTACT],
    ["a command and text on one line", "/think high what is the plan?", CONTACT],
    ["a command and text on two lines", "/think\nwhat is the plan?", CONTACT],
    ["another spelling of the command", "/T: high\nwhat is the plan?", CONTACT],
    ["one line, from a sender with command rights", "/think high what is the plan?", CONTACT_WITH_COMMANDS],
    ["two lines, from a sender with command rights", "/think high\nwhat is the plan?", CONTACT_WITH_COMMANDS],
    ["/model and text on two lines", `/model ${TEST_MODEL_REF}\nwhat is the plan?`, CONTACT],
    ["/verbose and text", "/verbose on what is the plan?", CONTACT_WITH_COMMANDS],
    ["/btw", "/btw what is the plan?", CONTACT_WITH_COMMANDS],
    ["/btw, from a sender without command rights", "/btw what is the plan?", CONTACT],
    ["/compact, from a sender without command rights", "/compact", CONTACT],
    ["/subagents spawn, from a sender without command rights", "/subagents spawn main write the plan", CONTACT],
    ["/compact", "/compact keep the plan", CONTACT_WITH_COMMANDS],
    ["/subagents spawn", "/subagents spawn main write the plan", CONTACT_WITH_COMMANDS],
    [
      "a message from another session that carries no origin",
      "/think high\nwhat is the plan?",
      { ...OWNER, InputProvenance: { kind: "inter_session", sourceSessionKey: "agent:main:other" } },
    ],
  ] as Array<[string, string, Partial<MsgContext>]>)("%s gets the harness's own answer", async (_name, text, who) => {
    await withTempHome(async (home) => {
      const { finals } = await send({ home, text, who });

      expect(finals).toHaveLength(1);
      expect(finals[0]).toContain(HARNESS_ANSWER);
      expect(finals[0]).not.toContain("use the web chat");
      expectNoModelStarted();
    });
  });

  it("an outside voice note sent with a command gets the harness's own answer", async () => {
    await withTempHome(async (home) => {
      const voicePath = await writeVoiceNote();
      const { finals } = await send({
        home,
        text: "/think high\nwhat is the plan?",
        who: { ...CONTACT_WITH_COMMANDS, MediaPath: voicePath, MediaType: "audio/ogg" },
      });

      expect(finals).toHaveLength(1);
      expect(finals[0]).toContain(HARNESS_ANSWER);
      expectNoModelStarted();
    });
  });

  it.each([
    ["a sender with command rights", CONTACT_WITH_COMMANDS],
    ["a sender without them", CONTACT],
  ])("gives the harness a /skill message from %s with its text as it came", async (_name, who) => {
    await withTempHome(async (home) => {
      await writeDemoSkill(home);
      const text = "/skill demo-skill write the plan";
      const { finals, ctx } = await send({ home, text, who, defaults: SKILL_ALIAS_DEFAULTS });

      expect(finals).toHaveLength(1);
      expect(finals[0]).toContain(HARNESS_ANSWER);
      expect(ctx.BodyForAgent).toBe(text);
      expectNoModelStarted();
    });
  });

  it("sends nothing where the chat's send policy is deny", async () => {
    await withTempHome(async (home) => {
      const { finals } = await send({
        home,
        text: "/btw what is the plan?",
        who: CONTACT_WITH_COMMANDS,
        session: { sendPolicy: { default: "deny" } },
      });

      expect(finals).toEqual([]);
      expectNoModelStarted();
    });
  });

  it.each(["/status", "/help"])("still answers %s, which needs no model", async (text) => {
    await withTempHome(async (home) => {
      const { finals } = await send({ home, text, who: CONTACT_WITH_COMMANDS });

      expect(finals).toHaveLength(1);
      expect(finals[0]).not.toBe("");
      expect(finals[0]).not.toContain(HARNESS_ANSWER);
      expectNoModelStarted();
    });
  });
});

describe("what a harness chat's hand-over leaves as it was", () => {
  installDirectiveBehaviorE2EHooks();

  it("the owner's command with text", async () => {
    await withTempHome(async (home) => {
      const { finals } = await send({ home, text: "/think high\nwhat is the plan?", who: OWNER });

      expect(runEmbeddedPiAgentMock).toHaveBeenCalledOnce();
      expect(finals).toEqual(["model answer"]);
    });
  });

  it("the owner's /skill", async () => {
    await withTempHome(async (home) => {
      await writeDemoSkill(home);
      await send({ home, text: "/skill demo-skill write the plan", who: OWNER, defaults: SKILL_ALIAS_DEFAULTS });

      expect(runEmbeddedPiAgentMock).toHaveBeenCalledOnce();
      expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.prompt).toContain('Use the "demo-skill" skill');
    });
  });

  it("the owner's voice note", async () => {
    await withTempHome(async (home) => {
      const voicePath = await writeVoiceNote();
      const { finals } = await send({
        home,
        text: "/think high\nwhat is the plan?",
        who: { ...OWNER, MediaPath: voicePath, MediaType: "audio/ogg" },
      });

      expect(starts.transcribe).toHaveBeenCalledOnce();
      expect(runEmbeddedPiAgentMock).toHaveBeenCalledOnce();
      expect(runEmbeddedPiAgentMock.mock.calls[0]?.[0]?.prompt).toContain("spoken plan");
      expect(finals).toEqual(["model answer"]);
    });
  });

  it("the owner's /btw", async () => {
    await withTempHome(async (home) => {
      const { finals } = await send({ home, text: "/btw what is the plan?", who: OWNER });

      expect(starts.btw).toHaveBeenCalledOnce();
      expect(finals).toEqual(["side answer"]);
    });
  });

  it("the owner's /compact", async () => {
    await withTempHome(async (home) => {
      await send({ home, text: "/compact", who: OWNER });

      expect(starts.compact).toHaveBeenCalledOnce();
    });
  });

  it("an outside message in a chat that is not on a harness", async () => {
    await withTempHome(async (home) => {
      const { finals } = await send({
        home,
        text: "/think high\nwhat is the plan?",
        who: CONTACT_WITH_COMMANDS,
        sessionKey: PLAIN_CHAT,
      });

      expect(runEmbeddedPiAgentMock).toHaveBeenCalledOnce();
      expect(finals).toEqual(["model answer"]);
    });
  });
});
