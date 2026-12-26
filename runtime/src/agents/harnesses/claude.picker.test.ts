import { describe, expect, it, vi } from "vitest";

// Claude Code's model picker settings behind Arc's endpoint (`claudeCodeForeignModelSettings`), with a catalogue in
// which Opus 5.6 took the default and the Claude names from Opus 5.5 (`defaultFrom`). Probed with claude-agent-acp
// 0.109.0 against a local stand-in endpoint (22 Dec 2026): a picker entry's `behavesAs` applies to that model by id,
// the session's own included, and without one a model the bundled Claude Code does not know is handled as an unknown
// one.

vi.mock("../../catalog/curated-models.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../catalog/curated-models.js")>();
  const rows = [
    { id: "claude-opus-5-5" },
    {
      id: "claude-opus-5-6",
      harnessNames: { claude: "opus", "claude-cli": "opus" },
      defaultFromTaken: {
        requires: "harness-default-evidence",
        recommended: "claude-opus-5-5",
        harnessNames: { claude: "claude-opus-5-5", "claude-cli": "claude-opus-5-5" },
      },
    },
    { id: "claude-sonnet-5-5" },
    {
      id: "claude-sonnet-5-6",
      harnessNames: { claude: "sonnet", "claude-cli": "sonnet" },
      defaultFromTaken: {
        requires: "harness-default-evidence",
        harnessNames: { claude: "claude-sonnet-5-5", "claude-cli": "claude-sonnet-5-5" },
      },
    },
  ];
  return {
    ...actual,
    curatedRowsForProvider: (provider: string) =>
      provider === "anthropic" ? rows.map((row) => ({ ...row, provider })) : [],
  };
});

const { claudeCodeForeignModelSettings } = await import("./claude.js");
const { harnessEndpointModelValue } = await import("./endpoint.js");

type Options = Array<{ model: string; label?: string; behavesAs?: string }>;
const optionsOf = (settings: Record<string, unknown> | undefined) =>
  (settings as { modelPicker?: { options: Options } } | undefined)?.modelPicker?.options;

describe("the picker settings of a Claude Code session behind Arc's endpoint", () => {
  it("handles a row that took a default as the row that held it, the session's own model included", () => {
    const options = optionsOf(
      claudeCodeForeignModelSettings({
        main: "claude-opus-5-6",
        provider: "anthropic",
        served: [
          { id: "claude-opus-5-6", names: { claude: "opus", "claude-cli": "opus" } },
          { id: "claude-opus-5-5", names: {} },
          { id: "claude-sonnet-5-6", names: { claude: "sonnet", "claude-cli": "sonnet" } },
          { id: "claude-sonnet-5-5", names: {} },
        ],
      }),
    );
    expect(options).toEqual([
      { model: "claude-opus-5-6", label: "claude-opus-5-6", behavesAs: "claude-opus-5-5" },
      { model: "claude-sonnet-5-6", label: "claude-sonnet-5-6", behavesAs: "claude-sonnet-5-5" },
      { model: "claude-opus-5-5", label: "claude-opus-5-5" },
      { model: "claude-sonnet-5-5", label: "claude-sonnet-5-5" },
    ]);
  });

  // Once `opus` names Opus 5.6, Opus 5.5 has no name of Claude Code's, and Arc sends only a model the harness lists, so
  // an open session could not go back to it. Each served model with no name is listed by its id.
  it("lists a row that moved off its name, so an open session can still be switched to it", () => {
    const moved = {
      main: "claude-opus-5-6",
      provider: "anthropic",
      served: [
        { id: "claude-opus-5-6", names: { claude: "opus", "claude-cli": "opus" } },
        { id: "claude-opus-5-5", names: {} },
        { id: "claude-sonnet-4-6", names: {} },
      ],
    };
    expect(optionsOf(claudeCodeForeignModelSettings(moved))).toEqual([
      { model: "claude-opus-5-6", label: "claude-opus-5-6", behavesAs: "claude-opus-5-5" },
      { model: "claude-opus-5-5", label: "claude-opus-5-5" },
      { model: "claude-sonnet-4-6", label: "claude-sonnet-4-6" },
    ]);
    // A pick of it is sent by its id, which the listed entry carries.
    const access = { token: "t", endpoints: {}, models: moved } as never;
    expect(harnessEndpointModelValue("claude", access, "claude-opus-5-5")).toBe("claude-opus-5-5");
  });

  it("lists on its own strict surface only rows that surface serves, for a provider on several wires", () => {
    // Player One Provider serves Claude, GPT, Gemini and Grok rows: on the strict surface a GPT row would be served as
    // the session's own Claude model.
    const options = optionsOf(
      claudeCodeForeignModelSettings({
        main: "claude-opus-5-5",
        provider: "player-one-provider",
        served: [
          { id: "claude-opus-5-5", names: { claude: "opus", "claude-cli": "opus" }, api: "anthropic-messages" },
          { id: "claude-sonnet-4-6", names: {}, api: "anthropic-messages" },
          { id: "gpt-6.2-sol", names: {}, api: "openai-responses" },
          { id: "gemini-4-neon", names: {}, api: "google-generative-ai" },
          { id: "grok-5", names: {}, api: "openai-responses" },
        ],
      }),
    );
    expect(options?.map((option) => option.model)).toEqual(["claude-sonnet-4-6"]);
  });

  it("lists on its own strict surface only the session provider's models", () => {
    // A profile that mixes providers: a GPT model listed by its bare id there would be served as the session's own.
    const options = optionsOf(
      claudeCodeForeignModelSettings({
        main: "claude-opus-5-5",
        provider: "anthropic",
        served: [
          { id: "claude-opus-5-5", provider: "anthropic", names: { claude: "opus", "claude-cli": "opus" } },
          { id: "claude-sonnet-4-6", provider: "anthropic", names: {} },
          { id: "gpt-6.2-sol", provider: "openai-codex", names: {} },
        ],
      }),
    );
    expect(options?.map((option) => option.model)).toEqual(["claude-sonnet-4-6"]);
  });

  it("handles a row that took a default as the row that held it on the translating surface too, by its qualified id", () => {
    const options = optionsOf(
      claudeCodeForeignModelSettings({
        main: "gpt-6.2-sol",
        provider: "openai-codex",
        surface: "anthropic-any",
        served: [
          { id: "gpt-6.2-sol", provider: "openai-codex", names: {} },
          { id: "claude-opus-5-6", provider: "anthropic", names: { claude: "opus", "claude-cli": "opus" } },
        ],
      }),
    );
    expect(options).toEqual([
      { model: "anthropic/claude-opus-5-6", label: "anthropic/claude-opus-5-6", behavesAs: "claude-opus-5-5" },
      { model: "openai-codex/gpt-6.2-sol", label: "openai-codex/gpt-6.2-sol", behavesAs: "claude-sonnet-5-5" },
    ]);
  });

  it("keeps the rows that took a default when the picker's limit is reached", () => {
    const many = Array.from({ length: 45 }, (_, i) => ({ id: `claude-extra-${i}`, names: {} }));
    const options = optionsOf(
      claudeCodeForeignModelSettings({
        main: "claude-opus-5-6",
        provider: "anthropic",
        served: [
          ...many,
          { id: "claude-opus-5-6", names: { claude: "opus", "claude-cli": "opus" } },
          { id: "claude-sonnet-5-6", names: { claude: "sonnet", "claude-cli": "sonnet" } },
        ],
      }),
    );
    expect(options).toHaveLength(40);
    expect(options?.slice(0, 2).map((option) => option.model)).toEqual(["claude-opus-5-6", "claude-sonnet-5-6"]);
  });

  // A GPT session in Claude Code on an install where no account has Sonnet 5.6 (it isn't even served): its models are
  // still handled as the row that held `sonnet`, which this Claude Code knows, not as whatever `sonnet` names now.
  it("maps a foreign model on the translating surface to the row that held `sonnet`, with no 5.6 served", () => {
    const options = optionsOf(
      claudeCodeForeignModelSettings({
        main: "gpt-6.2-sol",
        provider: "openai-codex",
        surface: "anthropic-any",
        served: [{ id: "gpt-6.2-sol", provider: "openai-codex", names: {} }],
      }),
    );
    expect(options).toEqual([
      { model: "openai-codex/gpt-6.2-sol", label: "openai-codex/gpt-6.2-sol", behavesAs: "claude-sonnet-5-5" },
    ]);
  });
});
