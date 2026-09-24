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

const { agentScope, instructions, operator, jail, cardFacts, loadConfig } = vi.hoisted(() => ({
  agentScope: { resolveAgentConfig: vi.fn(), resolveAgentWorkspaceDir: vi.fn() },
  instructions: { readPresentInstructionScopes: vi.fn(), rendersInstructionHierarchy: vi.fn(() => true) },
  operator: { withholdsOperatorFacts: vi.fn(() => false) },
  jail: { isAgentJailed: vi.fn(() => false) },
  cardFacts: { readOperatorCardFacts: vi.fn() },
  loadConfig: vi.fn(() => ({})),
}));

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
  REALTIME_INSTRUCTIONS_MAX_CHARS,
  realtimeVoiceEnabled,
  realtimeVoiceFor,
  resolveRealtimeVoiceSession,
} = await import("./realtime-mode.js");

let workspace: string;
const openai = [{ provider: "openai" }];
const elevenlabs = [{ provider: "elevenlabs" }];

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "easy-fast-voice-"));
  agentScope.resolveAgentConfig.mockReturnValue({ name: "Ada" });
  agentScope.resolveAgentWorkspaceDir.mockReturnValue(workspace);
  instructions.readPresentInstructionScopes.mockResolvedValue([]);
  operator.withholdsOperatorFacts.mockReturnValue(false);
  cardFacts.readOperatorCardFacts.mockReturnValue(undefined);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("which calls run on OpenAI Realtime", () => {
  it("is off unless the agent's switch is on, and needs OpenAI connected for voice", () => {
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
      resolveRealtimeVoiceSession({ agentId: "ada", agentVoice: { realtimeMode: true }, credentials: elevenlabs }),
    ).resolves.toBeUndefined();
    const realtime = await resolveRealtimeVoiceSession({
      agentId: "ada",
      sessionKey: "agent:ada:voice:c1",
      agentVoice: { realtimeMode: true },
      credentials: openai,
    });
    expect(realtime).toMatchObject({
      model: realCatalogue.kindDefault("realtime", "openai", "realtime-voice").id,
      voice: OPENAI_REALTIME_DEFAULT_VOICE,
    });
    expect(realtime?.instructions).toContain("You are Ada");
  });

  it("runs the ordinary call when the catalogue names no OpenAI Realtime model", async () => {
    // The fixture catalogue has no OpenAI realtime rows.
    const restore = installFixtureCatalogue();
    try {
      await expect(
        resolveRealtimeVoiceSession({ agentId: "ada", agentVoice: { realtimeMode: true }, credentials: openai }),
      ).resolves.toBeUndefined();
    } finally {
      restore();
    }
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

    expect(text).toContain("You are Ada");
    expect(text).toContain("no tools");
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
    expect(text.length).toBeLessThanOrEqual(REALTIME_INSTRUCTIONS_MAX_CHARS + 2);
  });
});
