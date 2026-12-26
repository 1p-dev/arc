import "./reply.directive.directive-behavior.e2e-mocks.js";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { resolveAuthStorePath } from "../agents/auth-profiles/paths.js";
import { recommendedModelForProvider } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { loadSessionStore } from "../config/sessions.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import { drainSystemEvents } from "../infra/system-events.js";
import {
  assertModelSelection,
  installDirectiveBehaviorE2EHooks,
  MAIN_SESSION_KEY,
  makeWhatsAppDirectiveConfig,
  replyText,
  runEmbeddedPiAgentMock,
  seedLegacyModelRouting,
  sessionStorePath,
  TEST_MODEL_REF,
  withTempHome,
} from "./reply.directive.directive-behavior.e2e-harness.js";
import { getReplyFromConfig } from "./reply.js";

/**
 * A CURRENT moonshot row, read from the catalogue. Moonshot is a curated
 * provider, so its catalogue is its only model source: an allowlist key naming
 * a row it no longer lists admits nothing (`admittedAllowlistRef` in
 * agents/model-selection.ts). These cases used the retired
 * `kimi-k2-0905-preview` until 2026-09-23, when that stopped admitting it and
 * every `/model kimi` form fell through to "not allowed".
 */
const KIMI = recommendedModelForProvider("moonshot") ?? "";

function makeModelDefinition(id: string, name: string): ModelDefinitionConfig {
  return {
    id,
    name,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
  };
}

/**
 * A provider entry with no models. Anthropic's catalogue row counts as
 * connected only through an account for it (ANTHROPIC_ACCOUNT): a key on the
 * row is retired and removed on load.
 */
function makeConnectedProvider(baseUrl: string) {
  return {
    baseUrl,
    api: "anthropic-messages" as const,
    models: [],
  };
}

/** The account that connects Anthropic for the router (connectedProviderIds). */
const ANTHROPIC_ACCOUNT = {
  profiles: { "anthropic:default": { provider: "anthropic", mode: "api_key" as const } },
};

function makeModelSwitchConfig(home: string) {
  return makeWhatsAppDirectiveConfig(home, {
    model: { primary: "openai/gpt-4.1-mini" },
    models: {
      "openai/gpt-4.1-mini": {},
      [TEST_MODEL_REF]: { alias: "Opus" },
    },
  });
}

function makeMoonshotConfig(home: string, storePath: string) {
  return seedLegacyModelRouting({
    agents: {
      defaults: {
        model: { primary: TEST_MODEL_REF },
        workspace: path.join(home, "player-one"),
        models: {
          [TEST_MODEL_REF]: {},
          [`moonshot/${KIMI}`]: {},
        },
      },
    },
    models: {
      mode: "merge",
      providers: {
        // The chain's primary provider must be CONNECTED or the router drops it
        // and falls through to the implicit chain (which would make the moonshot
        // model the default, turning "Model set to" into "Model reset to").
        anthropic: makeConnectedProvider("https://api.anthropic.com"),
        moonshot: {
          baseUrl: "https://api.moonshot.ai/v1",
          apiKey: "sk-test", // pragma: allowlist secret
          api: "openai-completions",
          models: [makeModelDefinition(KIMI, "Kimi")],
        },
      },
    },
    auth: ANTHROPIC_ACCOUNT,
    session: { store: storePath },
  } as unknown as PlayerOneConfig);
}

describe("directive behavior", () => {
  installDirectiveBehaviorE2EHooks();

  async function runMoonshotModelDirective(params: { home: string; storePath: string; body: string }) {
    return await getReplyFromConfig(
      {
        Body: params.body,
        From: "+1222",
        To: "+1222",
        CommandAuthorized: true,
        SessionOwnerAuthority: true,
      },
      {},
      makeMoonshotConfig(params.home, params.storePath),
    );
  }

  function expectMoonshotSelectionFromResponse(params: {
    response: Awaited<ReturnType<typeof getReplyFromConfig>>;
    storePath: string;
  }) {
    const text = Array.isArray(params.response) ? params.response[0]?.text : params.response?.text;
    expect(text).toContain(`Model set to moonshot/${KIMI}.`);
    assertModelSelection(params.storePath, {
      provider: "moonshot",
      model: KIMI,
    });
    expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
  }

  it("supports unambiguous fuzzy model matches across /model forms", async () => {
    await withTempHome(async (home) => {
      const storePath = path.join(home, "sessions.json");

      expect(KIMI).toMatch(/^kimi/);
      for (const body of ["/model kimi", `/model ${KIMI}`, "/model moonshot/kimi"]) {
        const res = await runMoonshotModelDirective({
          home,
          storePath,
          body,
        });
        expectMoonshotSelectionFromResponse({ response: res, storePath });
      }
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    });
  });
  it("picks the best fuzzy match for global and provider-scoped minimax queries", async () => {
    // MiniMax's rows, by role: its recommended row as the primary, and a
    // current row with a longer-named variant (for example a faster tier), so
    // a partial name both rows contain has a best match.
    const primary = realCatalogue.recommended("minimax");
    const minimaxIds = realCatalogue
      .all()
      .filter((m) => m.provider === "minimax")
      .map((m) => m.id);
    const base = realCatalogue.where("a MiniMax row with a longer-named variant", (row) =>
      Boolean(row.provider === "minimax" && !row.recommended && minimaxIds.some((id) => id.startsWith(`${row.id}-`))),
    );
    const variant = realCatalogue.where(
      `the longer-named variant of ${base.id}`,
      (row) => row.provider === "minimax" && row.id.startsWith(`${base.id}-`),
    );
    // The base id's last segment: a partial name that the variant contains too.
    const partial = base.id.slice(base.id.lastIndexOf("-") + 1).toLowerCase();
    await withTempHome(async (home) => {
      for (const testCase of [
        {
          body: "/model minimax",
          storePath: path.join(home, "sessions-global-fuzzy.json"),
          // Resolves to the chain's primary, so the directive clears the
          // session override rather than pinning one ("reset to default").
          expected: {} as { provider?: string; model?: string },
          config: {
            agents: {
              defaults: {
                model: { primary: primary.ref },
                workspace: path.join(home, "player-one"),
                models: {
                  [primary.ref]: {},
                  [base.ref]: {},
                  [variant.ref]: {},
                  "lmstudio/minimax-m2.5-gs32": {},
                },
              },
            },
            models: {
              mode: "merge",
              providers: {
                minimax: {
                  baseUrl: "https://api.minimax.io/anthropic",
                  apiKey: "sk-test", // pragma: allowlist secret
                  api: "anthropic-messages",
                  models: [
                    makeModelDefinition(primary.id, primary.row.name),
                    makeModelDefinition(base.id, base.row.name),
                  ],
                },
                lmstudio: {
                  baseUrl: "http://127.0.0.1:1234/v1",
                  apiKey: "lmstudio", // pragma: allowlist secret
                  api: "openai-responses",
                  models: [makeModelDefinition("minimax-m2.5-gs32", "MiniMax M2.5 GS32")],
                },
              },
            },
          },
        },
        {
          body: `/model minimax/${partial}`,
          storePath: path.join(home, "sessions-provider-fuzzy.json"),
          // Provider-scoped fuzzy match: the base row beats its longer-named
          // variant and is not the primary, so it is pinned on the session.
          expected: { provider: "minimax", model: base.id },
          config: {
            agents: {
              defaults: {
                model: { primary: primary.ref },
                workspace: path.join(home, "player-one"),
                models: {
                  [primary.ref]: {},
                  [base.ref]: {},
                  [variant.ref]: {},
                },
              },
            },
            models: {
              mode: "merge",
              providers: {
                minimax: {
                  baseUrl: "https://api.minimax.io/anthropic",
                  apiKey: "sk-test", // pragma: allowlist secret
                  api: "anthropic-messages",
                  models: [
                    makeModelDefinition(primary.id, primary.row.name),
                    makeModelDefinition(base.id, base.row.name),
                    makeModelDefinition(variant.id, variant.row.name),
                  ],
                },
              },
            },
          },
        },
      ]) {
        await getReplyFromConfig(
          {
            Body: testCase.body,
            From: "+1222",
            To: "+1222",
            CommandAuthorized: true,
          },
          {},
          seedLegacyModelRouting({
            ...testCase.config,
            session: { store: testCase.storePath },
          } as unknown as PlayerOneConfig),
        );
        assertModelSelection(testCase.storePath, testCase.expected);
      }
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    });
  });
  it("prefers alias matches when fuzzy selection is ambiguous", async () => {
    await withTempHome(async (home) => {
      const storePath = sessionStorePath(home);

      const res = await getReplyFromConfig(
        {
          Body: "/model ki",
          From: "+1222",
          To: "+1222",
          CommandAuthorized: true,
          SessionOwnerAuthority: true,
        },
        {},
        seedLegacyModelRouting({
          agents: {
            defaults: {
              model: { primary: TEST_MODEL_REF },
              workspace: path.join(home, "player-one"),
              models: {
                [TEST_MODEL_REF]: {},
                [`moonshot/${KIMI}`]: { alias: "Kimi" },
                [`lmstudio/${KIMI}`]: {},
              },
            },
          },
          models: {
            mode: "merge",
            providers: {
              // Keeps the chain's primary provider connected -- see makeMoonshotConfig.
              anthropic: makeConnectedProvider("https://api.anthropic.com"),
              moonshot: {
                baseUrl: "https://api.moonshot.ai/v1",
                apiKey: "sk-test", // pragma: allowlist secret
                api: "openai-completions",
                models: [makeModelDefinition(KIMI, "Kimi")],
              },
              lmstudio: {
                baseUrl: "http://127.0.0.1:1234/v1",
                apiKey: "lmstudio", // pragma: allowlist secret
                api: "openai-responses",
                models: [makeModelDefinition(KIMI, "Kimi (Local)")],
              },
            },
          },
          auth: ANTHROPIC_ACCOUNT,
          session: { store: storePath },
        }),
      );

      const text = replyText(res);
      expect(text).toContain(`Model set to Kimi (moonshot/${KIMI}).`);
      assertModelSelection(storePath, {
        provider: "moonshot",
        model: KIMI,
      });
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    });
  });
  it("stores auth profile overrides on /model directive", async () => {
    await withTempHome(async (home) => {
      const storePath = sessionStorePath(home);
      // Auth resolution is single-store by default: it reads ONE canonical
      // HOME-relative file rather than the per-agent copy. Ask the platform
      // resolver where the store lives instead of rebuilding the layout here.
      const authStorePath = resolveAuthStorePath(path.join(home, ".1p", "agents", "main", "agent"));
      await fs.mkdir(path.dirname(authStorePath), {
        recursive: true,
        mode: 0o700,
      });
      await fs.writeFile(
        authStorePath,
        JSON.stringify(
          {
            version: 1,
            profiles: {
              "anthropic:work": {
                type: "api_key",
                provider: "anthropic",
                key: "sk-test-1234567890",
              },
              // The credential store is what connects a provider to the router, so
              // the account that makes Anthropic connected also makes the router
              // enforce the connected set. The config's default chain names
              // openai/gpt-4.1-mini, so openai holds an account too; without one
              // the chain is dropped, and a catalogue the e2e mocks leave
              // unprimed names no implicit model, which refuses the turn.
              "openai:default": {
                type: "api_key",
                provider: "openai",
                key: "openai-test-key",
              },
            },
          },
          null,
          2,
        ),
      );

      const res = await getReplyFromConfig(
        {
          Body: "/model Opus@anthropic:work",
          From: "+1222",
          To: "+1222",
          CommandAuthorized: true,
          SessionOwnerAuthority: true,
        },
        {},
        makeModelSwitchConfig(home),
      );

      const text = replyText(res);
      expect(text).toContain("Auth profile set to anthropic:work");
      const store = loadSessionStore(storePath, "test");
      const entry = store["agent:main:main"];
      expect(entry.authProfileOverride).toBe("anthropic:work");
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    });
  });
  it("queues system events for model, elevated, and reasoning directives", async () => {
    await withTempHome(async (home) => {
      drainSystemEvents(MAIN_SESSION_KEY);
      await getReplyFromConfig(
        {
          Body: "/model Opus",
          From: "+1222",
          To: "+1222",
          CommandAuthorized: true,
          SessionOwnerAuthority: true,
        },
        {},
        makeModelSwitchConfig(home),
      );

      let events = drainSystemEvents(MAIN_SESSION_KEY);
      expect(events).toContain(`Model switched to Opus (${TEST_MODEL_REF}).`);

      drainSystemEvents(MAIN_SESSION_KEY);

      await getReplyFromConfig(
        {
          Body: "/elevated on",
          From: "+1222",
          To: "+1222",
          Provider: "whatsapp",
          CommandAuthorized: true,
          SessionOwnerAuthority: true,
        },
        {},
        makeWhatsAppDirectiveConfig(
          home,
          { model: { primary: "openai/gpt-4.1-mini" } },
          { tools: { elevated: { allowFrom: { whatsapp: ["*"] } } } },
        ),
      );

      events = drainSystemEvents(MAIN_SESSION_KEY);
      expect(events.some((e) => e.includes("Elevated ASK"))).toBe(true);

      drainSystemEvents(MAIN_SESSION_KEY);

      await getReplyFromConfig(
        {
          Body: "/reasoning stream",
          From: "+1222",
          To: "+1222",
          Provider: "whatsapp",
          CommandAuthorized: true,
        },
        {},
        makeWhatsAppDirectiveConfig(home, {
          model: { primary: "openai/gpt-4.1-mini" },
        }),
      );

      events = drainSystemEvents(MAIN_SESSION_KEY);
      expect(events.some((e) => e.includes("Reasoning STREAM"))).toBe(true);
      expect(runEmbeddedPiAgentMock).not.toHaveBeenCalled();
    });
  });
});
