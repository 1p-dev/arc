import { describe, expect, it } from "vitest";
import { EMPTY_READD_RECORD, decideProviderReadd, type ReaddRecord } from "./provider-readd-check.js";
import { envKeysWithoutConnection } from "./provider-readd-env-keys.js";
import { captureRetiredProviderSettings } from "./provider-readd-record.js";

/**
 * A provider that ran on a key in the environment alone stopped when chat
 * stopped reading it (plan one-provider-connection, phase 7): the re-add
 * notice names the key, by name, until the provider is connected.
 */
const CANDIDATES = {
  openai: ["OPENAI_API_KEY"],
  anthropic: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  "github-copilot": ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
  fal: ["FAL_KEY"],
  voyage: ["VOYAGE_API_KEY"],
  perplexity: ["PERPLEXITY_API_KEY"],
  ollama: ["OLLAMA_API_KEY"],
  clawhub: ["CLAWHUB_TOKEN"],
  kimi: ["KIMI_API_KEY"],
  "kimi-coding": ["KIMI_API_KEY"],
  "xiaomi-token-plan": ["XIAOMI_TOKEN_PLAN_API_KEY"],
  "amazon-bedrock": ["AWS_BEARER_TOKEN_BEDROCK"],
};

describe("the environment keys whose provider is not connected", () => {
  it("names each key whose provider has no connection, under the feature it served", () => {
    const found = envKeysWithoutConnection({
      present: new Set(["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "FAL_KEY", "VOYAGE_API_KEY", "PERPLEXITY_API_KEY"]),
      candidates: CANDIDATES,
      connected: () => false,
    });
    expect(found).toEqual([
      { purpose: "chat", setting: "env.OPENAI_API_KEY" },
      { purpose: "chat", setting: "env.ANTHROPIC_API_KEY" },
      { purpose: "image-generation", setting: "env.FAL_KEY" },
      { purpose: "embedding", setting: "env.VOYAGE_API_KEY" },
      // Perplexity has chat models: its key is named under chat, which stopped reading it.
      { purpose: "chat", setting: "env.PERPLEXITY_API_KEY" },
    ]);
  });

  it("names none for a connected provider, whatever the environment still holds", () => {
    expect(
      envKeysWithoutConnection({
        present: new Set(["OPENAI_API_KEY"]),
        candidates: CANDIDATES,
        connected: (provider) => provider === "openai",
      }),
    ).toEqual([]);
  });

  it("never names a platform credential, a token, Ollama's placeholder or ClawHub's", () => {
    expect(
      envKeysWithoutConnection({
        present: new Set([
          "GOOGLE_API_KEY",
          "GH_TOKEN",
          "GITHUB_TOKEN",
          "ANTHROPIC_OAUTH_TOKEN",
          "OLLAMA_API_KEY",
          "CLAWHUB_TOKEN",
        ]),
        candidates: CANDIDATES,
        connected: () => false,
      }),
    ).toEqual([]);
  });

  it("names an API key whose name merely contains TOKEN, and never Bedrock's host credential", () => {
    expect(
      envKeysWithoutConnection({
        present: new Set(["XIAOMI_TOKEN_PLAN_API_KEY", "AWS_BEARER_TOKEN_BEDROCK"]),
        candidates: CANDIDATES,
        connected: () => false,
      }),
    ).toEqual([{ purpose: "chat", setting: "env.XIAOMI_TOKEN_PLAN_API_KEY" }]);
  });

  it("names a key two providers share once", () => {
    expect(
      envKeysWithoutConnection({ present: new Set(["KIMI_API_KEY"]), candidates: CANDIDATES, connected: () => false }),
    ).toEqual([{ purpose: "chat", setting: "env.KIMI_API_KEY" }]);
  });
});

describe("the boot's capture of them", () => {
  function memoryStore(initial: ReaddRecord = EMPTY_READD_RECORD) {
    let record = initial;
    return {
      readRecord: async () => record,
      writeRecord: async (next: ReaddRecord) => {
        record = next;
      },
      current: () => record,
    };
  }

  it("records them with the retired settings, names only, and the notice keeps them once announced", async () => {
    const store = memoryStore();
    const found = await captureRetiredProviderSettings(
      { env: { vars: { OPENAI_API_KEY: "fixture-env-value" } } }, // secret-scan-ok: inert fixture
      {
        ...store,
        retiredInAgentFiles: () => [],
        envKeysWithoutConnection: () => [{ purpose: "chat", setting: "env.OPENAI_API_KEY" }],
      },
    );
    expect(found).toEqual([{ purpose: "chat", setting: "env.OPENAI_API_KEY" }]);
    expect(JSON.stringify(store.current())).not.toContain("fixture-env-value");

    const first = decideProviderReadd({
      record: store.current(),
      noticePending: false,
      choices: [],
      retiredNow: found,
    });
    expect(first.action).toBe("announce");
    // Found again at the next boot, while the provider is still not connected: kept, not announced twice.
    const second = decideProviderReadd({
      record: { ...first.record, requestId: "fixture" },
      noticePending: false,
      choices: [],
      retiredNow: found,
    });
    expect(second.action).toBe("keep");
    // Connected: not found any more, and settled once its notice has left the bell.
    const third = decideProviderReadd({ record: second.record, noticePending: false, choices: [], retiredNow: [] });
    expect(third.action).toBe("clear");
  });
});
