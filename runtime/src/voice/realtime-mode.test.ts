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
import { installFixtureVoiceProviderAs } from "./voice-models.test-support.js";

const { agentName, agentScope, instructions, operator, jail, cardFacts, loadConfig } = vi.hoisted(() => ({
  // The agent's name is its contact card's (`agents/agent-name.ts`).
  agentName: { resolveAgentName: vi.fn(() => "Ada") },
  agentScope: { resolveAgentWorkspaceDir: vi.fn() },
  instructions: { readPresentInstructionScopes: vi.fn(), rendersInstructionHierarchy: vi.fn(() => true) },
  operator: { withholdsOperatorFacts: vi.fn(() => false) },
  jail: { isAgentJailed: vi.fn(() => false) },
  cardFacts: { readOperatorCardFacts: vi.fn() },
  loadConfig: vi.fn(() => ({})),
}));

vi.mock("../agents/agent-name.js", () => agentName);
vi.mock("../agents/agent-scope.js", () => agentScope);
vi.mock("../agents/prompt-config/instruction-files.js", () => instructions);
vi.mock("../agents/prompt/operator-section.js", () => operator);
vi.mock("../agents/policy/local-resource-principal.js", () => jail);
vi.mock("../infra/operator-card-facts.js", () => cardFacts);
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
  FAST_VOICE_FRAME_WITH_TOOLS,
  REALTIME_INSTRUCTIONS_MAX_CHARS,
  realtimeVoiceEnabled,
  realtimeVoiceFor,
  resolveRealtimeVoiceSession,
} = await import("./realtime-mode.js");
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
    expect(realtime?.instructions).toContain("You speak as Ada");
    // A voice-bot that has not announced Fast voice's tools gets none, and the voice is told it has none.
    expect(realtime?.tools).toEqual([]);
    expect(realtime?.instructions.startsWith(FAST_VOICE_FRAME)).toBe(true);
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

    expect(text).toContain("You speak as Ada");
    expect(text).toContain("Finds sources and checks them.");
    expect(text).toContain("Use British English.");
    expect(text).toContain("Always cite the source.");
    expect(text).toContain("The operator is Sam.");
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

    const text = await buildRealtimeVoiceInstructions({ agentId: "jailed", sessionKey: "agent:jailed:voice:c1" });

    expect(text).toContain("The operator is Sam.");
    expect(text).not.toContain("Private detail.");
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

    expect(text.startsWith(`${FAST_VOICE_FRAME}\n\n${renderHostRuleBlocks([])}\n\nYou speak as Ada`)).toBe(true);
    expect(text).toContain("## nano-guard/SKILL.md\n\n# Guard rules");
  });

  it("carry a package's replacement guard and its additions, ahead of the agent's own part", async () => {
    install();

    const text = await buildRealtimeVoiceInstructions({ agentId: "ada" });

    expect(text.startsWith(`${FAST_VOICE_FRAME}\n\n${FIXTURE_HOST_RULES}\n\nYou speak as Ada`)).toBe(true);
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
});

describe("the fixed Fast voice frame", () => {
  it("says the call is audio only, is not the Player One agent, and is a simpler model", () => {
    expect(FAST_VOICE_FRAME).toContain("audio-only conversation");
    expect(FAST_VOICE_FRAME).toContain("no tools, no camera or screen, no files, and nothing you can look up or do");
    expect(FAST_VOICE_FRAME).toContain("Fast voice is not part of the Player One agent system");
    expect(FAST_VOICE_FRAME).toContain("only for conversation and for gathering notes");
    expect(FAST_VOICE_FRAME).toContain("the normal chat or the normal voice mode");
    expect(FAST_VOICE_FRAME).toContain("This conversation is saved in Player One");
    expect(FAST_VOICE_FRAME).toContain("tell me now, and your agent can take it from there after the call");
    expect(FAST_VOICE_FRAME).toContain("can make basic mistakes");
    expect(FAST_VOICE_FRAME).toContain("does not apply on this call");
  });

  it("has the voice warn the caller in its first reply that it is not the full agent, with tools or without", () => {
    for (const frame of [FAST_VOICE_FRAME, FAST_VOICE_FRAME_WITH_TOOLS]) {
      expect(frame).toContain("In your first reply of the call, before anything else, tell the caller");
      expect(frame).toContain("it is not the full agent");
    }
  });

  it("with tools, names the two tools, sends work to the agent, and claims nothing before the agent's answer", () => {
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain("you are not the full Player One agent");
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain("look_up searches the agent's memory");
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain("ask_agent hands a request to the full agent");
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain(
      "Never say the agent has done something, or found something, before its answer says so",
    );
    expect(FAST_VOICE_FRAME_WITH_TOOLS).toContain("describes the full agent, not you: reach it with ask_agent");
    expect(FAST_VOICE_FRAME_WITH_TOOLS).not.toContain("no tools");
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
      "You speak as Ada",
      "## Your role",
      "## Your standing instructions",
      "## About the operator",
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
});
