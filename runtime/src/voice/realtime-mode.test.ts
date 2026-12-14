import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * Fast voice (#821): which calls run on OpenAI Realtime, and what the
 * Realtime session is told. The gateway decides both; the browser does not.
 */
import { installFixtureCatalogue, realCatalogue } from "../../test/helpers/models.js";
import { OPENAI_REALTIME_DEFAULT_VOICE } from "../canon/voice-speech-models.js";
import { FAST_VOICE_ASSISTANT_NAME, fastVoiceOpening } from "./fast-voice-opening.js";
import { FAST_VOICE_TOOLS } from "./fast-voice-tool-specs.js";
import { installFixtureVoiceProviderAs } from "./voice-models.test-support.js";

const { agentName, agentScope, instructions, operator, jail, cardFacts, timeZone, loadConfig } = vi.hoisted(() => ({
  // The agent's name is its contact card's (`agents/agent-name.ts`).
  agentName: { resolveAgentName: vi.fn(() => "Ada") },
  agentScope: { resolveAgentWorkspaceDir: vi.fn() },
  instructions: { readPresentInstructionScopes: vi.fn(), rendersInstructionHierarchy: vi.fn(() => true) },
  operator: {
    withholdsOperatorFacts: vi.fn((_params?: { telephonyTurn?: boolean; senderIsOwner?: boolean }) => false),
  },
  jail: { isAgentJailed: vi.fn(() => false) },
  cardFacts: { readOperatorCardFacts: vi.fn() },
  timeZone: {
    resolveOperatorTimeZone: vi.fn((): { timeZone: string; source: "card" | "hint" } | undefined => undefined),
  },
  loadConfig: vi.fn(() => ({})),
}));

vi.mock("../agents/agent-name.js", () => agentName);
vi.mock("../agents/agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope.js")>()),
  ...agentScope,
}));
vi.mock("../agents/prompt-config/instruction-files.js", () => instructions);
vi.mock("../agents/prompt/operator-section.js", () => operator);
vi.mock("../agents/policy/local-resource-principal.js", () => jail);
vi.mock("../infra/operator-card-facts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/operator-card-facts.js")>()),
  ...cardFacts,
}));
vi.mock("../infra/operator-time-zone.js", () => timeZone);
// A partial mock: config.js is a high-traffic barrel, and replacing it
// wholesale drops exports a sibling sharing the fork needs.
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig,
}));

const {
  buildRealtimeVoiceInstructions,
  FAST_VOICE_CLOSING,
  FAST_VOICE_CLOSING_WITH_TOOLS,
  FAST_VOICE_FRAME,
  FAST_VOICE_END_CALL_LINE,
  FAST_VOICE_FRAME_WITH_TOOLS,
  FAST_VOICE_LANGUAGE_LINE,
  fastVoiceAnswering,
  fastVoiceHandling,
  fastVoiceIdentity,
  openingSection,
  recentChatSection,
  REALTIME_INSTRUCTIONS_MAX_CHARS,
  resolveRealtimeVoiceSession,
} = await import("./realtime-mode.js");
// The rule itself is the voice resolver's: resolveRealtimeVoiceSession asks it.
const { realtimeVoiceEnabled, realtimeVoiceFor } = await import("./resolver/realtime.js");
const { setOperatorExtensionsForTest } = await import("../plugins/operator-extensions/state.js");
const { renderHostRuleBlocks, resetHostRulesForTest } = await import("../plugins/operator-extensions/host-rules.js");
const { FIXTURE_HOST_RULES, writeHostRulesPackage } =
  await import("../plugins/operator-extensions/package.test-fixtures.js");

let workspace: string;
const openai = ["openai"];
const elevenlabs = ["elevenlabs"];

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "player-one-fast-voice-"));
  agentScope.resolveAgentWorkspaceDir.mockReturnValue(workspace);
  instructions.readPresentInstructionScopes.mockResolvedValue([]);
  operator.withholdsOperatorFacts.mockReturnValue(false);
  timeZone.resolveOperatorTimeZone.mockReturnValue(undefined);
  cardFacts.readOperatorCardFacts.mockReturnValue(undefined);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("which calls run on OpenAI Realtime", () => {
  it("is off unless the agent's switch is on, and needs OpenAI's connection to serve", () => {
    expect(realtimeVoiceEnabled(undefined, openai)).toBe(false);
    expect(realtimeVoiceEnabled({}, openai)).toBe(false);
    expect(realtimeVoiceEnabled({ realtimeMode: false }, openai)).toBe(false);
    // An all-OpenAI agent without the switch still runs the ordinary call.
    expect(realtimeVoiceEnabled({ ttsProvider: "openai", sttProvider: "openai" }, openai)).toBe(false);
    expect(realtimeVoiceEnabled({ realtimeMode: true }, elevenlabs)).toBe(false);
    expect(realtimeVoiceEnabled({ realtimeMode: true }, [...elevenlabs, ...openai])).toBe(true);
  });

  it("speaks in the agent's own OpenAI voice when a Realtime session has it, else the default", () => {
    // The voices are the catalogue's Realtime model's.
    const voices = realCatalogue.kindDefault("realtime", "openai", "realtime-voice").row.voices ?? [];
    expect(voices).toContain(OPENAI_REALTIME_DEFAULT_VOICE);
    const own = voices.find((voice) => voice !== OPENAI_REALTIME_DEFAULT_VOICE) ?? "";
    expect(own).not.toBe("");
    expect(realtimeVoiceFor({ ttsProvider: "openai", ttsVoiceId: own.toUpperCase() })).toBe(own);
    expect(realtimeVoiceFor({ ttsProvider: "openai", ttsVoiceId: "nova" })).toBe(OPENAI_REALTIME_DEFAULT_VOICE);
    // An ElevenLabs voice id means nothing to OpenAI.
    expect(realtimeVoiceFor({ ttsProvider: "elevenlabs", ttsVoiceId: "Xb7hH8" })).toBe(OPENAI_REALTIME_DEFAULT_VOICE);
    expect(realtimeVoiceFor(undefined)).toBe(OPENAI_REALTIME_DEFAULT_VOICE);
  });

  it("gives an enabled call the catalogue's Realtime model, the voice and instructions", async () => {
    await expect(
      resolveRealtimeVoiceSession({
        agentId: "ada",
        agentVoice: { realtimeMode: true },
        connectedProviders: elevenlabs,
      }),
    ).resolves.toBeUndefined();
    const realtime = await resolveRealtimeVoiceSession({
      agentId: "ada",
      sessionKey: "agent:ada:voice:c1",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
    });
    expect(realtime).toMatchObject({
      model: realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id,
      voice: OPENAI_REALTIME_DEFAULT_VOICE,
    });
    expect(realtime?.instructions).toContain(
      "You are Fast Chat, a quick voice for the operator that checks things with Ada, their agent.",
    );
    // A voice-bot that has not announced Fast voice's tools gets none, and the voice is told it has none.
    expect(realtime?.tools).toEqual([]);
    expect(realtime?.instructions.startsWith(FAST_VOICE_FRAME)).toBe(true);
  });

  it("reads the chat only for a call that runs on Fast voice, and gives it the opening and the chat's recent part", async () => {
    const readRecentChat = vi.fn(async () => ({
      messages: [
        { role: "user", content: "What's on today?" },
        { role: "assistant", content: [{ type: "text", text: "The dentist at 10." }] },
      ],
    }));
    await expect(
      resolveRealtimeVoiceSession({
        agentId: "ada",
        agentVoice: { realtimeMode: false },
        connectedProviders: openai,
        readRecentChat,
      }),
    ).resolves.toBeUndefined();
    expect(readRecentChat).not.toHaveBeenCalled();

    const realtime = await resolveRealtimeVoiceSession({
      agentId: "ada",
      sessionKey: "agent:ada:chat:c1",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
      contextSupported: true,
      readRecentChat,
    });
    expect(readRecentChat).toHaveBeenCalledOnce();
    expect(realtime?.opening).toBe("Hi, I'm Fast Chat. I can check things with Ada.");
    // A call with no language of its own says both lines in English, as before.
    expect(realtime?.cues).toEqual(["Hi, I'm Fast Chat. I can check things with Ada.", "I'm listening."]);
    expect(realtime?.context).toEqual({
      messages: [
        { role: "user", text: "What's on today?" },
        { role: "assistant", text: "The dentist at 10." },
      ],
    });
    expect(realtime?.instructions).toContain("## This chat so far");
    expect(realtime?.instructions).toContain(
      `When the call connected, the caller heard you say: "Hi, I'm Fast Chat. I can check things with Ada."`,
    );

    // A chat that cannot be read starts the call without its context.
    const unread = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      contextSupported: true,
      readRecentChat: async () => {
        throw new Error("no transcript");
      },
    });
    expect(unread?.context).toBeUndefined();
    expect(unread?.instructions).not.toContain("## This chat so far");
  });

  it("opens a call in its language, tells the voice it said that, and keeps the English opening for an older voice-bot (ARC, 2026-11-17)", async () => {
    const french = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
      contextSupported: true,
      callLanguage: "fr-FR",
    });
    expect(french?.cues).toEqual([
      "Bonjour, je suis Fast Chat. Je peux vérifier des choses avec Ada.",
      "Je vous écoute.",
    ]);
    expect(french?.instructions).toContain(
      `When the call connected, the caller heard you say: "Bonjour, je suis Fast Chat. Je peux vérifier des choses avec Ada."`,
    );
    // A voice-bot that predates the cues says this one, then its own "I'm listening.", as it did.
    expect(french?.opening).toBe("Hi, I'm Fast Chat. I can check things with Ada.");

    // A language with no words of its own opens in English.
    const japanese = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
      contextSupported: true,
      callLanguage: "ja",
    });
    expect(japanese?.cues).toEqual(["Hi, I'm Fast Chat. I can check things with Ada.", "I'm listening."]);
    expect(japanese?.instructions).toContain(
      `When the call connected, the caller heard you say: "Hi, I'm Fast Chat. I can check things with Ada."`,
    );
  });

  it("offers end_call only to a voice-bot that runs it, and tells the voice it can hang up itself (Frank, 2026-11-16)", async () => {
    const withEndCall = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
      endCallSupported: true,
    });
    expect(withEndCall?.tools.map((tool) => tool.name)).toEqual(["look_up", "ask_agent", "end_call"]);
    expect(withEndCall?.instructions).toContain(FAST_VOICE_END_CALL_LINE);
    expect(FAST_VOICE_END_CALL_LINE).toContain("You can end the call yourself with end_call.");
    expect(FAST_VOICE_END_CALL_LINE).toContain("never tell them to press a button");
    expect(FAST_VOICE_END_CALL_LINE).toContain("Never end the call on your own in the middle of the conversation");
    // Live check on xAI (2026-11-16): Grok hung up on "Okay, thank you." while Pip was still working on a request.
    expect(FAST_VOICE_END_CALL_LINE).toContain('A thank-you or an "okay" is not a goodbye: carry on.');
    expect(FAST_VOICE_END_CALL_LINE).toContain(
      "while a request is with the agent, end it only when the caller says goodbye",
    );
    expect(FAST_VOICE_END_CALL_LINE).toContain("tell them the agent will reply in the chat, then end the call");
    const tool = withEndCall?.tools.find((entry) => entry.name === "end_call");
    expect(tool?.description).toContain("You can hang up: never tell the caller to press a button.");
    expect(tool?.description).toContain('a thank-you or an "okay" is not a goodbye');
    expect(tool?.description).toContain("while a request is with the agent, only when the caller says goodbye");

    const without = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
    });
    expect(without?.tools.map((entry) => entry.name)).toEqual(["look_up", "ask_agent"]);
    expect(without?.instructions).not.toContain("end_call");
    // No tools at all: nothing to hang up with.
    const noTools = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      endCallSupported: true,
    });
    expect(noTools?.tools).toEqual([]);
    expect(noTools?.instructions).not.toContain("end_call");
  });

  it("offers set_language only to a voice-bot that runs it, and has the voice switch only once the agent agrees (a call on mai, 2026-11-17)", async () => {
    const withLanguage = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
      endCallSupported: true,
      languageSupported: true,
    });
    expect(withLanguage?.tools.map((tool) => tool.name)).toEqual(["look_up", "ask_agent", "end_call", "set_language"]);
    expect(withLanguage?.instructions).toContain(FAST_VOICE_LANGUAGE_LINE);
    // The caller's request goes to the agent first: the voice switches on the agent's answer, never on its own.
    expect(FAST_VOICE_LANGUAGE_LINE).toContain(
      "ask the agent with ask_agent. Once its answer agrees, call set_language",
    );
    expect(FAST_VOICE_LANGUAGE_LINE).toContain("then speak and listen in it. Never switch on your own.");
    const tool = withLanguage?.tools.find((entry) => entry.name === "set_language");
    expect(tool?.description).toContain("only once the agent's answer from ask_agent agrees");
    expect(tool?.parameters.required).toEqual(["language"]);
    const language = tool?.parameters.properties.language;
    expect(language?.description).toContain("ISO 639-1 code, such as fr");

    const without = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
      endCallSupported: true,
    });
    expect(without?.tools.map((entry) => entry.name)).toEqual(["look_up", "ask_agent", "end_call"]);
    expect(without?.instructions).not.toContain("set_language");
    // No tools at all: nothing to switch with.
    const noTools = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      languageSupported: true,
    });
    expect(noTools?.tools).toEqual([]);
    expect(noTools?.instructions).not.toContain("set_language");
  });

  it("gives a voice-bot that does not speak the opening or replay the chat neither, and has the model introduce itself", async () => {
    const readRecentChat = vi.fn(async () => ({ messages: [{ role: "user", content: "Hello" }] }));
    const realtime = await resolveRealtimeVoiceSession({
      agentId: "ada",
      sessionKey: "agent:ada:chat:c1",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
      readRecentChat,
    });
    expect(readRecentChat).not.toHaveBeenCalled();
    expect(realtime?.opening).toBeUndefined();
    expect(realtime?.cues).toBeUndefined();
    expect(realtime?.context).toBeUndefined();
    expect(realtime?.instructions).toContain(
      `In your first reply, before anything else, say: "Hi, I'm Fast Chat. I can check things with Ada."`,
    );
    expect(realtime?.instructions).not.toContain("the caller heard you say");
    expect(realtime?.instructions).not.toContain("## This chat so far");
  });

  it("gives the tools, and the frame that names them, only to a voice-bot that runs them", async () => {
    const realtime = await resolveRealtimeVoiceSession({
      agentId: "ada",
      sessionKey: "agent:ada:voice:c1",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
      toolsSupported: true,
    });
    expect(realtime?.tools.map((tool) => tool.name)).toEqual(["look_up", "ask_agent"]);
    expect(realtime?.instructions.startsWith(FAST_VOICE_FRAME_WITH_TOOLS)).toBe(true);
    expect(realtime?.instructions.endsWith(FAST_VOICE_CLOSING_WITH_TOOLS)).toBe(true);
  });

  it("runs the ordinary call when the catalogue names no OpenAI Realtime model", async () => {
    // The fixture catalogue has no OpenAI realtime rows.
    const restore = installFixtureCatalogue();
    try {
      await expect(
        resolveRealtimeVoiceSession({ agentId: "ada", agentVoice: { realtimeMode: true }, connectedProviders: openai }),
      ).resolves.toBeUndefined();
    } finally {
      restore();
    }
  });
});

describe("the Realtime model the installation picks", () => {
  // Fast voice runs only on OpenAI, so the fixture's voice provider is
  // served under OpenAI's id: its realtime rows and superseded ids are fake.
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = installFixtureVoiceProviderAs("openai");
  });
  afterEach(() => {
    restore?.();
    loadConfig.mockReturnValue({});
  });

  async function model(realtimeVoice?: Record<string, string>): Promise<string | undefined> {
    loadConfig.mockReturnValue(realtimeVoice ? { agents: { defaults: { voiceModels: { realtimeVoice } } } } : {});
    const session = await resolveRealtimeVoiceSession({
      agentId: "ada",
      agentVoice: { realtimeMode: true },
      connectedProviders: openai,
    });
    return session?.model;
  }

  it("runs on the catalogue's default with nothing set, and on the installation's pick when it names one", async () => {
    expect(await model()).toBe("am-realtime");
    expect(await model({ openai: "am-realtime-next" })).toBe("am-realtime-next");
  });

  it("runs a superseded pick on its successor, and one no longer offered on the default", async () => {
    expect(await model({ openai: "am-realtime-old" })).toBe("am-realtime-next");
    expect(await model({ openai: "am-realtime-gone" })).toBe("am-realtime");
  });
});

describe("what the Realtime session is told", () => {
  it("carries the agent's role, its standing instructions and the operator's notes", async () => {
    writeFileSync(path.join(workspace, "ROLE.md"), "# Researcher\n\nFinds sources and checks them.");
    instructions.readPresentInstructionScopes.mockResolvedValue([
      { fileName: "ALL-AGENTS.md", heading: "ALL-AGENTS.md — Site-wide instructions", content: "Use British English." },
      { fileName: "AGENTS.md", heading: "AGENTS.md — Agent instructions", content: "Always cite the source." },
    ]);
    cardFacts.readOperatorCardFacts.mockReturnValue({ name: "Sam", agentNotes: "Prefers short answers." });

    const text = await buildRealtimeVoiceInstructions({ agentId: "ada", sessionKey: "agent:ada:voice:c1" });

    expect(text).toContain(
      "You are Fast Chat, a quick voice for the operator that checks things with Ada, their agent.",
    );
    expect(text).toContain("Finds sources and checks them.");
    expect(text).toContain("Use British English.");
    expect(text).toContain("Always cite the source.");
    expect(text).toContain("You are talking with Sam, the operator of this instance.");
    expect(text).toContain("Prefers short answers.");
    // The chat's project scope resolves from the call's own chat.
    expect(instructions.readPresentInstructionScopes).toHaveBeenCalledWith({
      sessionKey: "agent:ada:voice:c1",
      workspaceDir: workspace,
      includeAgentScope: true,
    });
    // No file paths or write guidance: this session has no file tools.
    expect(text).not.toContain(workspace);
  });

  it("withholds the operator's notes wherever the agent's own prompt withholds them", async () => {
    cardFacts.readOperatorCardFacts.mockReturnValue({ name: "Sam", agentNotes: "Private detail." });
    operator.withholdsOperatorFacts.mockReturnValue(true);

    timeZone.resolveOperatorTimeZone.mockReturnValue({ timeZone: "Europe/Malta", source: "card" });

    const text = await buildRealtimeVoiceInstructions({ agentId: "jailed", sessionKey: "agent:jailed:voice:c1" });

    // As the agent's own name-only block: who the operator is, not that the caller is them.
    expect(operator.withholdsOperatorFacts).toHaveBeenCalledWith({
      agentId: "jailed",
      sessionKey: "agent:jailed:voice:c1",
    });
    expect(text).toContain("## The operator\n\nThe operator of this instance is Sam.");
    expect(text).not.toContain("You are talking with");
    expect(text).not.toContain("Answer who they are");
    expect(text).not.toContain("Private detail.");
    expect(text).not.toContain("Europe/Malta");
    // The date and time are not private: given in UTC, never the operator's zone or the server's.
    expect(text).toContain("## The date and time");
    expect(text).toMatch(/When this call was set up it was [^.]+ UTC\. You are not given the caller's own time zone/);

    // With no name on the card, nothing about the operator at all.
    cardFacts.readOperatorCardFacts.mockReturnValue({ agentNotes: "Private detail." });
    const nameless = await buildRealtimeVoiceInstructions({ agentId: "jailed", sessionKey: "agent:jailed:voice:c1" });
    expect(nameless).not.toContain("## The operator");
    expect(nameless).not.toContain("operator of this instance");
  });

  it("names the voice Fast Chat, which checks things with the agent and is never the agent (Frank, 2026-11-16)", async () => {
    writeFileSync(path.join(workspace, "ROLE.md"), "# Researcher\n\nFinds sources.");

    const withTools = await buildRealtimeVoiceInstructions({ agentId: "ada", withTools: true });
    expect(FAST_VOICE_ASSISTANT_NAME).toBe("Fast Chat");
    expect(withTools).toContain(fastVoiceIdentity("Ada", true));
    expect(withTools).toContain(
      "You are Fast Chat, a quick voice for the operator that checks things with Ada, their agent. You are not Ada.",
    );
    expect(withTools).toContain("say you are Fast Chat, and that you check things with Ada");
    // It reaches the agent through its tools, and says whose an answer is.
    expect(withTools).toContain("You reach Ada through your tools: ask_agent passes a request to Ada");
    expect(withTools).toContain("When an answer comes back, say it is Ada's.");
    expect(withTools).not.toContain("GPT");
    // The role is the agent's, not the voice's.
    expect(withTools).toContain("## Ada's role");
    expect(withTools).not.toContain("## Your role");
    expect(withTools).toContain(fastVoiceHandling("Ada", true));

    const without = await buildRealtimeVoiceInstructions({ agentId: "ada" });
    expect(without).toContain("You cannot reach Ada during this call");
    expect(without).not.toContain("ask_agent");
  });

  it("opens the call in Frank's words, with the agent's name", () => {
    expect(fastVoiceOpening("Mai")).toBe("Hi, I'm Fast Chat. I can check things with Mai.");
    expect(fastVoiceOpening("Mai", false)).toBe("Hi, I'm Fast Chat. I can take notes for Mai.");
  });

  it("tells the voice it has only the recent part of the chat, to answer from it and never guess at the rest", async () => {
    const context = {
      messages: [
        { role: "user" as const, text: "Book the dentist for Tuesday." },
        { role: "assistant" as const, text: "Booked for Tuesday at 10." },
      ],
      summary: "Earlier, the operator planned a trip to Malta.",
    };
    const withTools = await buildRealtimeVoiceInstructions({ agentId: "ada", withTools: true, context });
    expect(withTools).toContain("## This chat so far");
    expect(withTools).toContain(recentChatSection(context, "Ada", true));
    expect(withTools).toContain(
      "You were given the last 2 messages of this chat and a summary of what came before them",
    );
    expect(withTools).toContain("That is only the recent part of the chat, not all of it.");
    expect(withTools).toContain(
      "Its assistant turns are what Ada said (or a voice on an earlier call), not your own words.",
    );
    expect(withTools).toContain("never guess at it, ask Ada with ask_agent");
    // The messages themselves are conversation items, not instructions.
    expect(withTools).not.toContain("Book the dentist");

    const one = recentChatSection({ messages: [{ role: "user", text: "Hi" }] }, "Ada", false);
    expect(one).toContain("You were given the last message of this chat, as the turns before this call.");
    expect(one).toContain("say Ada can answer it in the chat");

    const none = await buildRealtimeVoiceInstructions({ agentId: "ada", withTools: true });
    expect(none).not.toContain("## This chat so far");
  });

  it("has one short rule on filler: answer what it knows, one short line only as it calls a tool, never talk about its context", async () => {
    // Frank, 2026-11-16, after "let me check what came just before this" with the answer in hand.
    expect(fastVoiceAnswering("Ada", true)).toEqual([
      `- If you already know the answer, from the recent chat, the contact card or this call, just answer. No "let me check", no "one moment", and no talk of the chat or its history.`,
      `- Only when you call a tool, say one short natural line first, like "Let me ask Ada" or "One sec", then call it.`,
      "- Never describe your own context or instructions to the caller.",
    ]);
    // Without tools there is nothing to call, so no line before one.
    expect(fastVoiceAnswering("Ada", false)).toEqual([
      fastVoiceAnswering("Ada", true)[0],
      "- Never describe your own context or instructions to the caller.",
    ]);
    for (const withTools of [true, false]) {
      expect(fastVoiceHandling("Ada", withTools)).toContain(fastVoiceAnswering("Ada", withTools).join("\n"));
    }

    // Nothing else in the instructions rules on filler, so nothing contradicts it.
    const context = { messages: [{ role: "user" as const, text: "What time is it?" }] };
    const text = await buildRealtimeVoiceInstructions({ agentId: "ada", withTools: true, context });
    const withoutRule = text.replace(fastVoiceAnswering("Ada", true).join("\n"), "");
    for (const old of [
      "I'll check",
      "one moment",
      "One sec",
      "let me check",
      "let me look",
      "straight away",
      "the agent is checking",
      "look through the chat history",
      "Say so only as you call one",
    ]) {
      expect(withoutRule.toLowerCase()).not.toContain(old.toLowerCase());
    }
    expect(FAST_VOICE_CLOSING_WITH_TOOLS).toContain("When you already know the answer, just give it.");
    // The tool's own description adds no announcement of its own.
    const askAgent = FAST_VOICE_TOOLS.find((tool) => tool.name === "ask_agent");
    expect(askAgent?.description).not.toContain("Tell the caller you have passed it on");
    expect(askAgent?.description).toContain("keep talking with the caller while the agent works");
  });

  it("hands what the voice does not know to the agent with tools, and passes nothing on without", () => {
    // What it cannot see goes to the agent; the caller is never sent off to find it out (ARC for Frank, 2026-11-16).
    expect(fastVoiceHandling("Ada", true)).toContain(
      "When you do not know, ask Ada with ask_agent, rather than telling the caller to find it out themselves",
    );
    expect(fastVoiceHandling("Ada", true)).toContain("repeat it back and wait for a clear yes");
    // What the caller wants the agent to do or change, its language included, is the agent's (Frank's call on mai, 2026-11-16).
    expect(fastVoiceHandling("Ada", true)).toContain(
      "anything the caller wants Ada to do or change, its language included, goes to Ada too, at once.",
    );
    // The agent's mid-call updates are expected only on a voice-bot that tells them.
    expect(fastVoiceHandling("Ada", true, { endCall: true, updates: true })).toContain('starting with "Ada says"');
    expect(fastVoiceHandling("Ada", true, { endCall: true })).not.toContain("Ada says");
    expect(fastVoiceHandling("Ada", false)).toContain("Say plainly when you do not know.");
    expect(fastVoiceHandling("Ada", false)).not.toContain("pass on");
  });

  it("tells the voice who the caller is from their card, and the date and time on every call, to answer without a tool", async () => {
    cardFacts.readOperatorCardFacts.mockReturnValue({ name: "contributor", agentNotes: "Goes by Frank." });
    timeZone.resolveOperatorTimeZone.mockReturnValue({ timeZone: "Europe/Malta", source: "card" });
    const now = new Date("2026-11-15T21:30:00Z");

    const withTools = await buildRealtimeVoiceInstructions({ agentId: "ada", withTools: true, now });
    expect(withTools).toContain("## Who you are talking to");
    expect(withTools).toContain("You are talking with contributor, the operator of this instance.");
    expect(withTools).toContain("Goes by Frank.");
    expect(withTools).toContain(
      "## The date and time\n\nWhen this call was set up it was Sunday, 15 November 2026 at 22:30 for the caller (Europe/Malta). Answer the date and time from this, without a tool.",
    );
    expect(withTools).toContain(
      "Answer who they are from this card, without a tool. Anything else about them goes to Ada with ask_agent.",
    );
    // The card sits in the fixed part, ahead of the agent's own role.
    expect(withTools.indexOf("## Who you are talking to")).toBeLessThan(
      withTools.indexOf(FAST_VOICE_CLOSING_WITH_TOOLS),
    );

    // A zone only the browser gave is said as a hint, as the agent's own prompt does.
    timeZone.resolveOperatorTimeZone.mockReturnValue({ timeZone: "Europe/Malta", source: "hint" });
    const hinted = await buildRealtimeVoiceInstructions({ agentId: "ada", now });
    expect(hinted).toContain("by their browser's zone (Europe/Malta), which their card does not confirm");

    // No card at all still says who is calling, and no zone still gives the time, in UTC, saying so.
    cardFacts.readOperatorCardFacts.mockReturnValue(undefined);
    timeZone.resolveOperatorTimeZone.mockReturnValue(undefined);
    const bare = await buildRealtimeVoiceInstructions({ agentId: "ada", now });
    expect(bare).toContain("Their name is not on their contact card yet.");
    expect(bare).toContain(
      "When this call was set up it was Sunday, 15 November 2026 at 21:30 UTC. You are not given the caller's own time zone, so say a time is UTC when you give it.",
    );

    // Wherever the agent's own prompt withholds the card, the time is still given, in UTC, not the operator's zone.
    timeZone.resolveOperatorTimeZone.mockReturnValue({ timeZone: "Europe/Malta", source: "card" });
    operator.withholdsOperatorFacts.mockReturnValue(true);
    const withheld = await buildRealtimeVoiceInstructions({ agentId: "jailed", withTools: true, now });
    expect(withheld).toContain("When this call was set up it was Sunday, 15 November 2026 at 21:30 UTC.");
    expect(withheld).not.toContain("Europe/Malta");
    expect(withheld).not.toContain("22:30");
  });

  it("masks secrets in the agent's files and the card's notes", async () => {
    const key = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789"; // secret-scan-ok: test fixture
    writeFileSync(path.join(workspace, "ROLE.md"), `# Ops\n\nThe deploy key is ${key}.`);
    instructions.readPresentInstructionScopes.mockResolvedValue([
      { fileName: "AGENTS.md", heading: "AGENTS.md", content: `Token: ${key}` },
    ]);
    cardFacts.readOperatorCardFacts.mockReturnValue({ name: "Sam", agentNotes: `My key is ${key}` });

    const text = await buildRealtimeVoiceInstructions({ agentId: "ada" });

    expect(text).not.toContain(key);
    // In full: no part of it, not even the start and end a log mask keeps.
    expect(text).not.toContain(key.slice(0, 6));
    expect(text).not.toContain(key.slice(-4));
    expect(text).toContain("The deploy key is ***");
  });

  it("stays within its ceiling however long the files are", async () => {
    instructions.readPresentInstructionScopes.mockResolvedValue([
      { fileName: "AGENTS.md", heading: "AGENTS.md", content: "x".repeat(40_000) },
    ]);
    const text = await buildRealtimeVoiceInstructions({ agentId: "ada" });
    expect(text.length).toBeLessThanOrEqual(REALTIME_INSTRUCTIONS_MAX_CHARS);
    // Only the agent's part is cut: the frame and the closing line survive whole.
    expect(text.startsWith(FAST_VOICE_FRAME)).toBe(true);
    expect(text.endsWith(FAST_VOICE_CLOSING)).toBe(true);
  });

  it("stays within its ceiling with every tool the voice-bot runs told: the agent's part and the card's notes give way", async () => {
    instructions.readPresentInstructionScopes.mockResolvedValue([
      { fileName: "AGENTS.md", heading: "AGENTS.md", content: "x".repeat(40_000) },
    ]);
    cardFacts.readOperatorCardFacts.mockReturnValue({ name: "Sam", agentNotes: "n".repeat(20_000) });
    writeFileSync(path.join(workspace, "ROLE.md"), `# Role\n\n${"r".repeat(20_000)}`);
    const text = await buildRealtimeVoiceInstructions({
      agentId: "ada",
      withTools: true,
      openingSpoken: true,
      context: { messages: [{ role: "user", text: "Hello" }], summary: "Earlier they planned the week." },
      endCall: true,
      updates: true,
      language: true,
    });
    expect(text.length).toBeLessThanOrEqual(REALTIME_INSTRUCTIONS_MAX_CHARS);
    expect(text).toContain(FAST_VOICE_LANGUAGE_LINE);
    expect(text).toContain(FAST_VOICE_END_CALL_LINE);
    expect(text.endsWith(FAST_VOICE_CLOSING_WITH_TOOLS)).toBe(true);
  });
});

describe("the host rules on a Fast voice call", () => {
  let packageBase: string;

  beforeEach(() => {
    packageBase = mkdtempSync(path.join(tmpdir(), "player-one-fast-voice-package-"));
    resetHostRulesForTest();
  });

  afterEach(() => {
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });
    resetHostRulesForTest();
    rmSync(packageBase, { recursive: true, force: true });
  });

  const install = (pkg = writeHostRulesPackage(packageBase)) =>
    setOperatorExtensionsForTest({ dirs: [packageBase], packages: [pkg], refused: [] });

  it("carry the bundled guard after the frame on an install with no packages", async () => {
    setOperatorExtensionsForTest({ dirs: [], packages: [], refused: [] });

    const text = await buildRealtimeVoiceInstructions({ agentId: "ada" });

    expect(text.startsWith(`${FAST_VOICE_FRAME}\n\n${renderHostRuleBlocks([])}\n\n## Who you are`)).toBe(true);
    expect(text).toContain("## nano-guard/SKILL.md\n\n# Guard rules");
  });

  it("carry a package's replacement guard and its additions, ahead of the agent's own part", async () => {
    install();

    const text = await buildRealtimeVoiceInstructions({ agentId: "ada" });

    expect(text.startsWith(`${FAST_VOICE_FRAME}\n\n${FIXTURE_HOST_RULES}\n\n## Who you are`)).toBe(true);
  });

  it("are never clipped: the agent's part gives way", async () => {
    const pkg = writeHostRulesPackage(packageBase);
    const longRules = `# Hosting rules\n\n${"Policy line. ".repeat(500).trim()}`;
    writeFileSync(
      path.join(pkg.skillDataDir as string, "nano-acme-hosting", "SKILL.md"),
      `---\nname: nano-acme-hosting\n---\n\n${longRules}\n`,
    );
    install(pkg);
    instructions.readPresentInstructionScopes.mockResolvedValue([
      { fileName: "AGENTS.md", heading: "AGENTS.md", content: "x".repeat(40_000) },
    ]);

    const text = await buildRealtimeVoiceInstructions({ agentId: "ada" });

    expect(text.length).toBeLessThanOrEqual(REALTIME_INSTRUCTIONS_MAX_CHARS);
    expect(text).toContain(longRules);
    expect(text.endsWith(FAST_VOICE_CLOSING)).toBe(true);
  });

  it("keep the whole within its ceiling with long rules and a long card: the card's notes and the agent's part give way", async () => {
    const pkg = writeHostRulesPackage(packageBase);
    const longRules = `# Hosting rules\n\n${"Policy line. ".repeat(900).trim()}`;
    writeFileSync(
      path.join(pkg.skillDataDir as string, "nano-acme-hosting", "SKILL.md"),
      `---\nname: nano-acme-hosting\n---\n\n${longRules}\n`,
    );
    install(pkg);
    cardFacts.readOperatorCardFacts.mockReturnValue({ name: "Sam", agentNotes: "n".repeat(20_000) });
    writeFileSync(path.join(workspace, "ROLE.md"), `# Role\n\n${"r".repeat(20_000)}`);

    const text = await buildRealtimeVoiceInstructions({ agentId: "ada", withTools: true });

    expect(text.length).toBeLessThanOrEqual(REALTIME_INSTRUCTIONS_MAX_CHARS);
    expect(text).toContain(longRules);
    expect(text).toContain("You are talking with Sam");
    expect(text.endsWith(FAST_VOICE_CLOSING_WITH_TOOLS)).toBe(true);
    // The card's notes gave way to the rules, never past their own ceiling.
    expect(text).not.toContain("n".repeat(3_001));
  });
});

describe("the fixed Fast voice frame", () => {
  it("says the call is audio only, is not the Arc agent, and is a simpler model", () => {
    expect(FAST_VOICE_FRAME).toContain("audio-only conversation");
    expect(FAST_VOICE_FRAME).toContain("no tools, no camera or screen, no files, and nothing you can look up or do");
    expect(FAST_VOICE_FRAME).toContain("Fast voice is not part of the Arc agent system");
    expect(FAST_VOICE_FRAME).toContain("only for conversation and for gathering notes");
    expect(FAST_VOICE_FRAME).toContain("the normal chat or the normal voice mode");
    expect(FAST_VOICE_FRAME).toContain("This conversation is saved in Arc");
    expect(FAST_VOICE_FRAME).toContain("tell me now, and your agent can take it from there after the call");
    expect(FAST_VOICE_FRAME).toContain("can make basic mistakes");
    expect(FAST_VOICE_FRAME).toContain("does not apply on this call");
  });

  it("opens once: the voice-bot's opening, or the model's first reply, and says what it is only when asked (Frank, 2026-11-16)", () => {
    const opening = fastVoiceOpening("Ada");
    const spoken = openingSection({ opening, spokenByVoiceBot: true, withTools: true });
    expect(spoken).toContain(`When the call connected, the caller heard you say: "${opening}"`);
    expect(spoken).toContain("do not introduce yourself again or open with a warning");
    expect(spoken).toContain("When they ask what you are or what you can do, tell them plainly");
    const said = openingSection({ opening, spokenByVoiceBot: false, withTools: true });
    expect(said).toContain(`In your first reply, before anything else, say: "${opening}" Say it once`);
    const noTools = openingSection({
      opening: fastVoiceOpening("Ada", false),
      spokenByVoiceBot: true,
      withTools: false,
    });
    expect(noTools).toContain("Hi, I'm Fast Chat. I can take notes for Ada.");
    expect(noTools).toContain("cannot look things up or do things");
    for (const frame of [FAST_VOICE_FRAME, FAST_VOICE_FRAME_WITH_TOOLS]) {
      expect(frame).not.toContain("In your first reply");
      expect(frame).not.toContain("introduce yourself");
    }
  });

  it("with tools, names the two tools, sends work to the agent, and claims nothing before the agent's answer", () => {
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain("you are not the full Arc agent");
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain("look_up searches the agent's notes for a quick stored fact");
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain("ask_agent hands a request to the full agent");
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain(
      "Never say the agent has done something, or found something, before its answer says so",
    );
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain("describes the full agent, not you: reach it with ask_agent");
    expect(FAST_VOICE_FRAME_WITH_TOOLS).not.toContain("no tools");
    // Anything about the past goes to the full agent, never answered by the voice or from look_up (Frank, 2026-11-15).
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain(
      "Apart from the recent part of this chat you may have been given, you remember nothing from before this call",
    );
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain(
      "never guess at it, and do not answer it from look_up: use ask_agent",
    );
    expect(FAST_VOICE_CLOSING_WITH_TOOLS).toContain(
      "ask_agent for anything to be done and for anything about the past that is not in the recent part of this chat you were given",
    );
    expect(FAST_VOICE_FRAME).toContain(
      "Apart from the recent part of this chat you may have been given, you remember nothing from before this call",
    );
    expect(FAST_VOICE_CLOSING_WITH_TOOLS).toContain("not the full agent");
  });

  it.each([
    ["an agent with no role or instructions", "", [] as Array<{ fileName: string; heading: string; content: string }>],
    [
      "an agent whose role says it can run commands",
      "# Sysadmin\n\nYou can run commands on the host and read any file.",
      [{ fileName: "AGENTS.md", heading: "AGENTS.md", content: "Use the browser for research." }],
    ],
  ])("frames every agent: first, before its role, and again last (%s)", async (_label, role, scopes) => {
    if (role) {
      writeFileSync(path.join(workspace, "ROLE.md"), role);
    }
    instructions.readPresentInstructionScopes.mockResolvedValue(scopes);
    cardFacts.readOperatorCardFacts.mockReturnValue({ name: "Sam", agentNotes: "Likes detail." });

    const text = await buildRealtimeVoiceInstructions({ agentId: "ada", sessionKey: "agent:ada:voice:c1" });

    expect(text.startsWith(FAST_VOICE_FRAME)).toBe(true);
    expect(text.endsWith(FAST_VOICE_CLOSING)).toBe(true);
    const frameEnd = FAST_VOICE_FRAME.length;
    for (const later of [
      "## Who you are",
      "## Who you are talking to",
      "## Ada's role",
      "## Ada's standing instructions",
    ]) {
      if (text.includes(later)) {
        expect(text.indexOf(later)).toBeGreaterThanOrEqual(frameEnd);
      }
    }
    if (role) {
      // The role's claim stays as background, framed by the rule that it does not apply here.
      expect(text).toContain("You can run commands on the host");
      expect(text.indexOf("does not apply on this call")).toBeLessThan(
        text.indexOf("You can run commands on the host"),
      );
    }
  });

  it("passes telephonyTurn and senderIsOwner to withholdsOperatorFacts so non-owner phone calls lose card facts", async () => {
    cardFacts.readOperatorCardFacts.mockReturnValue({ name: "Sam", agentNotes: "Private notes." });
    timeZone.resolveOperatorTimeZone.mockReturnValue({ timeZone: "Europe/Malta", source: "card" });
    operator.withholdsOperatorFacts.mockImplementation(
      (params?: { telephonyTurn?: boolean; senderIsOwner?: boolean }) =>
        params?.telephonyTurn === true && params?.senderIsOwner !== true,
    );

    const nonOwner = await buildRealtimeVoiceInstructions({
      agentId: "ada",
      sessionKey: "agent:ada:main",
      telephonyTurn: true,
      senderIsOwner: false,
      now: new Date("2026-12-13T12:00:00Z"),
    });
    expect(nonOwner).not.toContain("Private notes.");
    expect(nonOwner).not.toContain("Europe/Malta");
    expect(nonOwner).toContain("UTC");

    const owner = await buildRealtimeVoiceInstructions({
      agentId: "ada",
      sessionKey: "agent:ada:main",
      telephonyTurn: true,
      senderIsOwner: true,
      now: new Date("2026-12-13T12:00:00Z"),
    });
    expect(owner).toContain("Private notes.");
    expect(owner).toContain("Europe/Malta");
  });
});
