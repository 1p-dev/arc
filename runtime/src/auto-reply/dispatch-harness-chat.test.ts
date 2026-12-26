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
import { CONTACT_FAILURE_TEXT } from "./reply/failure-reply.js";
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
const starts = vi.hoisted(() => ({
  btw: vi.fn(),
  compact: vi.fn(),
  spawn: vi.fn(),
  transcribe: vi.fn(),
  harness: vi.fn(),
  /** The owner's card, which keeps the reason a contact is not told. */
  card: vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })),
}));
vi.mock("../acp/control-plane/manager.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../acp/control-plane/manager.js")>();
  return {
    ...original,
    getAcpSessionManager: () => {
      const manager = original.getAcpSessionManager();
      manager.runTurn = starts.harness;
      return manager;
    },
  };
});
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
vi.mock("../gateway/chat-request-failure.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gateway/chat-request-failure.js")>()),
  persistChatRequestFailureInSessionLane: starts.card,
}));
vi.mock("../jobs/model/coordination-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jobs/model/coordination-context.js")>()),
  resolveWorkspaceIdForLocalPathSync: () => "ws-test",
}));

const HARNESS_CHAT = "agent:main:harness-chat-1";
const PLAIN_CHAT = "agent:main:plain-chat-1";
/** How the answer to the operator's command with a message after it starts. */
const COMMAND_ANSWER = "Your message was not sent to Codex, and no setting was changed.";
/** Why the harness's own door refuses a message from outside: on the owner's card, never in the reply. */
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
  starts.harness.mockReset().mockResolvedValue(undefined);
  starts.card.mockClear();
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

/** The harness's own door refused it: the sender reads one plain sentence, and the reason is on the owner's card. */
function expectRefusedByHarness(finals: string[]) {
  expect(finals).toEqual([CONTACT_FAILURE_TEXT]);
  expect(starts.card).toHaveBeenCalledOnce();
  expect(starts.card).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionKey: HARNESS_CHAT,
      cardOnly: true,
      rawError: expect.stringContaining(HARNESS_ANSWER),
    }),
  );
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
  ] as Array<[string, string, Partial<MsgContext>]>)(
    "%s is refused by the harness's own door",
    async (_name, text, who) => {
      await withTempHome(async (home) => {
        const { finals } = await send({ home, text, who });

        expectRefusedByHarness(finals);
        expect(starts.card.mock.calls[0]?.[0]?.rawError).not.toContain("use the web chat");
        expectNoModelStarted();
      });
    },
  );

  it("an outside voice note sent with a command is refused by the harness's own door", async () => {
    await withTempHome(async (home) => {
      const voicePath = await writeVoiceNote();
      const { finals } = await send({
        home,
        text: "/think high\nwhat is the plan?",
        who: { ...CONTACT_WITH_COMMANDS, MediaPath: voicePath, MediaType: "audio/ogg" },
      });

      expectRefusedByHarness(finals);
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

      expectRefusedByHarness(finals);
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
      expect(finals[0]).not.toBe(CONTACT_FAILURE_TEXT);
      expect(starts.card).not.toHaveBeenCalled();
      expectNoModelStarted();
    });
  });
});

describe("the owner's commands in a chat on a coding harness", () => {
  installDirectiveBehaviorE2EHooks();

  it.each([
    ["/think, on one line", "/think high what is the plan?"],
    ["/think, on two lines", "/think high\nwhat is the plan?"],
    ["/model", `/model ${TEST_MODEL_REF}\nwhat is the plan?`],
    ["/verbose", "/verbose on what is the plan?"],
  ])("answers %s with a message after it with what to send, and changes nothing", async (_name, text) => {
    await withTempHome(async (home) => {
      const { finals } = await send({ home, text, who: OWNER });

      expect(finals).toHaveLength(1);
      expect(finals[0]).toContain(COMMAND_ANSWER);
      expect(finals[0]).toContain("send the command first, then your message");
      expectNoModelStarted();
      expect(starts.harness).not.toHaveBeenCalled();
      const row = SessionStore.get(sessionStorePath(home), HARNESS_CHAT);
      expect(row?.thinkingLevel).toBeUndefined();
      expect(row?.verboseLevel).toBeUndefined();
      expect(row?.modelOverride).toBeUndefined();
    });
  });

  it("answers a voice note sent with one the same way, without reading the recording", async () => {
    await withTempHome(async (home) => {
      const voicePath = await writeVoiceNote();
      const { finals } = await send({
        home,
        text: "/think high\nwhat is the plan?",
        who: { ...OWNER, MediaPath: voicePath, MediaType: "audio/ogg" },
      });

      expect(finals).toHaveLength(1);
      expect(finals[0]).toContain(COMMAND_ANSWER);
      expectNoModelStarted();
    });
  });

  it("gives the harness the text of a skill, once", async () => {
    await withTempHome(async (home) => {
      await writeDemoSkill(home);
      const { finals } = await send({
        home,
        text: "/skill demo-skill write the plan",
        who: OWNER,
        defaults: SKILL_ALIAS_DEFAULTS,
      });

      expect(starts.harness).toHaveBeenCalledOnce();
      const sent = starts.harness.mock.calls[0]?.[0]?.text;
      expect(sent).toContain('Use the "demo-skill" skill');
      expect(sent).toContain("write the plan");
      expect(finals).toEqual([]);
      expectNoModelStarted();
    });
  });

  it("gives the harness the text of a skill together with the document sent with it", async () => {
    await withTempHome(async (home) => {
      await writeDemoSkill(home);
      const document = Buffer.from("The launch is on Monday.");
      const saved = await saveMediaBuffer(document, "text/plain", "inbound", undefined, "notes.txt");
      await send({
        home,
        text: "/skill demo-skill write the plan",
        who: { ...OWNER, MediaPath: saved.path, MediaType: "text/plain" },
        defaults: SKILL_ALIAS_DEFAULTS,
      });

      expect(starts.harness).toHaveBeenCalledOnce();
      const sent = starts.harness.mock.calls[0]?.[0]?.text;
      expect(sent).toContain('Use the "demo-skill" skill');
      expect(sent).toContain("write the plan");
      expect(sent).toContain("The launch is on Monday.");
      expect(sent).not.toContain("/skill");
      expectNoModelStarted();
    });
  });

  it("says so when no skill has the name", async () => {
    await withTempHome(async (home) => {
      await writeDemoSkill(home);
      const { finals } = await send({
        home,
        text: "/skill other-skill write the plan",
        who: OWNER,
        defaults: SKILL_ALIAS_DEFAULTS,
      });

      expect(finals).toEqual([expect.stringContaining("no skill of this agent has that name")]);
      expectNoModelStarted();
      expect(starts.harness).not.toHaveBeenCalled();
    });
  });

  it.each(["/etc/hosts has a wrong line", "what is the plan?"])(
    "gives the harness %s, which is no command",
    async (text) => {
      await withTempHome(async (home) => {
        await send({ home, text, who: OWNER });

        expect(starts.harness).toHaveBeenCalledOnce();
        expect(starts.harness.mock.calls[0]?.[0]?.text).toBe(text);
        expectNoModelStarted();
      });
    },
  );
});

describe("what a harness chat's hand-over leaves as it was", () => {
  installDirectiveBehaviorE2EHooks();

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
