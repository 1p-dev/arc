import path from "node:path";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { realCatalogue } from "../../test/helpers/models.js";
import { withTempHome as withTempHomeBase } from "../../test/helpers/temp-home.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStore,
  saveAuthProfileStore,
} from "../agents/auth-profiles.js";
import { AUTH_STORE_VERSION } from "../agents/auth-profiles/constants.js";
import { loadModelCatalog } from "../agents/model-catalog.js";
import { buildMigratedRoutingTable } from "../agents/routing/migrate.js";
import { flushRouterCaches } from "../agents/routing/router.js";
import { closeRoutingStore, writeRoutingTable } from "../agents/routing/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { loadSessionStore } from "../config/sessions.js";
import { runEmbeddedPiAgentMock } from "./reply.directive.directive-behavior.e2e-mocks.js";

export { loadModelCatalog } from "../agents/model-catalog.js";
export { runEmbeddedPiAgentMock } from "./reply.directive.directive-behavior.e2e-mocks.js";

export const MAIN_SESSION_KEY = "agent:main:main";

// The active model for these e2e configs: a connected provider's recommended
// row, read from the catalogue by role, so a catalogue move cannot desync the
// fixture from the model the router resolves. There is no platform default to
// fall back on; a fixture that names no model routes to this one (see
// seedLegacyModelRouting), as an instance with that provider connected would.
const TEST_MODEL = realCatalogue.recommended("anthropic");
export const TEST_MODEL_PROVIDER = TEST_MODEL.provider;
export const TEST_MODEL_ID = TEST_MODEL.id;
export const TEST_MODEL_REF = TEST_MODEL.ref;

export const DEFAULT_TEST_MODEL_CATALOG: Array<{
  id: string;
  name: string;
  provider: string;
}> = [
  { id: TEST_MODEL_ID, name: "Primary", provider: TEST_MODEL_PROVIDER },
  { id: "claude-sonnet-4-1", name: "Sonnet 4.1", provider: "anthropic" },
  { id: "gpt-4.1-mini", name: "GPT-4.1 Mini", provider: "openai" },
];

export type ReplyPayloadText = { text?: string | null } | null | undefined;

export function replyText(res: ReplyPayloadText | ReplyPayloadText[]): string | undefined {
  if (Array.isArray(res)) {
    return typeof res[0]?.text === "string" ? res[0]?.text : undefined;
  }
  return typeof res?.text === "string" ? res.text : undefined;
}

export function replyTexts(res: ReplyPayloadText | ReplyPayloadText[]): string[] {
  const payloads = Array.isArray(res) ? res : [res];
  return payloads
    .map((entry) => (typeof entry?.text === "string" ? entry.text : undefined))
    .filter((value): value is string => Boolean(value));
}

export function makeEmbeddedTextResult(text = "done") {
  return {
    payloads: [{ text }],
    meta: {
      durationMs: 5,
      agentMeta: { sessionId: "s", provider: "p", model: "m" },
    },
  };
}

export function mockEmbeddedTextResult(text = "done") {
  runEmbeddedPiAgentMock.mockResolvedValue(makeEmbeddedTextResult(text));
}

/**
 * The model chain lives in the Model Router's routing store, not in config:
 * `agents.defaults.model` is legacy and the runtime migrates it into the store
 * once at startup (`migrateLegacyRoutingIntoStore`). These fixtures still
 * express the chain the legacy way, so replay that same migration for the
 * config under test -- without it the router ignores the fixture's model and
 * resolves the implicit platform default instead.
 *
 * The store is pointed at a per-temp-home file through PLAYER_ONE_TEST_ROUTING_DB
 * (see `withTempHome` below), because `setRoutingDbPathForTests` only reaches
 * one module instance and these suites run behind a mock graph.
 */
export function seedLegacyModelRouting<T>(cfg: T): T {
  closeRoutingStore();
  flushRouterCaches();
  const table = buildMigratedRoutingTable(cfg as PlayerOneConfig);
  // A fixture that names no model routes to the test model, standing in for
  // the connected provider's recommended row the implicit chain would pick.
  const seeded = table.default ? table : { ...table, default: { models: [TEST_MODEL_REF] } };
  writeRoutingTable(seeded);
  connectRoutedProviders(seeded);
  return cfg;
}

/**
 * The router keeps only connected providers' rows (#1000): store an account,
 * in this case's own agent dir (PLAYER_ONE_AGENT_DIR, set by `withTempHome`),
 * for every provider the seeded table names and every provider in the test
 * catalogue, as an install that chats with them has.
 */
function connectRoutedProviders(table: unknown): void {
  const providers = new Set(DEFAULT_TEST_MODEL_CATALOG.map((entry) => entry.provider));
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      const slash = value.indexOf("/");
      if (slash > 0 && /^[a-z0-9][a-z0-9-]*$/.test(value.slice(0, slash))) {
        providers.add(value.slice(0, slash));
      }
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (value && typeof value === "object") {
      Object.values(value).forEach(visit);
    }
  };
  visit(table);
  // Keep any account the case stored itself (a named profile it switches to).
  const existing = loadAuthProfileStore().profiles;
  const held = new Set(Object.values(existing).map((profile) => profile.provider));
  const added = [...providers]
    .filter((provider) => !held.has(provider))
    .map((provider) => [`${provider}:default`, { type: "api_key" as const, provider, key: "test-key" }]); // secret-scan-ok
  if (added.length === 0) {
    return;
  }
  saveAuthProfileStore({ version: AUTH_STORE_VERSION, profiles: { ...existing, ...Object.fromEntries(added) } });
  clearRuntimeAuthProfileStoreSnapshots();
}

export async function withTempHome<T>(fn: (home: string) => Promise<T>): Promise<T> {
  return withTempHomeBase(
    async (home) => {
      return await fn(home);
    },
    {
      env: {
        PLAYER_ONE_AGENT_DIR: (home) => path.join(home, ".1p", "agent"),
        PI_CODING_AGENT_DIR: (home) => path.join(home, ".1p", "agent"),
        PLAYER_ONE_TEST_ROUTING_DB: (home) => path.join(home, "routing.db"),
      },
      prefix: "player-one-reply-",
    },
  );
}

export function sessionStorePath(home: string): string {
  return path.join(home, "sessions.json");
}

export function makeWhatsAppDirectiveConfig(
  home: string,
  defaults: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) {
  return seedLegacyModelRouting({
    agents: {
      defaults: {
        workspace: path.join(home, "player-one"),
        ...defaults,
      },
    },
    channels: { whatsapp: { allowFrom: ["*"] } },
    session: { store: sessionStorePath(home) },
    ...extra,
  });
}

export const AUTHORIZED_WHATSAPP_COMMAND = {
  From: "+1222",
  To: "+1222",
  Provider: "whatsapp",
  SenderE164: "+1222",
  CommandAuthorized: true,
} as const;

export function makeElevatedDirectiveConfig(home: string) {
  return makeWhatsAppDirectiveConfig(
    home,
    {
      model: TEST_MODEL_REF,
      elevatedDefault: "on",
    },
    {
      tools: {
        elevated: {
          allowFrom: { whatsapp: ["+1222"] },
        },
      },
      channels: { whatsapp: { allowFrom: ["+1222"] } },
      session: { store: sessionStorePath(home) },
    },
  );
}

export function assertModelSelection(storePath: string, selection: { model?: string; provider?: string } = {}) {
  const store = loadSessionStore(storePath, "test");
  const entry = store[MAIN_SESSION_KEY];
  expect(entry).toBeDefined();
  expect(entry?.modelOverride).toBe(selection.model);
  expect(entry?.providerOverride).toBe(selection.provider);
}

export function assertElevatedOffStatusReply(text: string | undefined) {
  expect(text).toContain("Elevated mode disabled.");
  const optionsLine = text?.split("\n").find((line) => line.trim().startsWith("⚙️"));
  expect(optionsLine).toBeTruthy();
  expect(optionsLine).not.toContain("elevated");
}

export function installDirectiveBehaviorE2EHooks() {
  beforeEach(() => {
    runEmbeddedPiAgentMock.mockReset();
    vi.mocked(loadModelCatalog).mockResolvedValue(DEFAULT_TEST_MODEL_CATALOG);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });
}

export function makeRestrictedElevatedDisabledConfig(home: string) {
  return seedLegacyModelRouting({
    agents: {
      defaults: {
        model: TEST_MODEL_REF,
        workspace: path.join(home, "player-one"),
      },
      list: [
        {
          id: "restricted",
          tools: {
            elevated: { enabled: false },
          },
        },
      ],
    },
    tools: {
      elevated: {
        allowFrom: { whatsapp: ["+1222"] },
      },
    },
    channels: { whatsapp: { allowFrom: ["+1222"] } },
    session: { store: path.join(home, "sessions.json") },
  } as const);
}
