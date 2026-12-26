import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A side question in a chat on the harness's own sign-in (Antigravity CLI) is never sent on an account that can add to
 * a bill. The account store, the pool, the route and the key lookup are the real ones; only the transcript, the model
 * registry and the model call stand in, and the key a call is given says which account would have paid.
 */

const streamSimple = vi.hoisted(() => vi.fn());

vi.mock("./pi-api-registry.js", () => ({ streamSimple }));
vi.mock("./simple-completion-transport.js", () => ({
  prepareModelForSimpleCompletion: ({ model }: { model: unknown }) => model,
}));
vi.mock("@earendil-works/pi-coding-agent/core/session-manager", () => ({
  SessionManager: {
    open: () => ({
      getLeafEntry: () => null,
      buildSessionContext: () => ({
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      }),
    }),
  },
}));
vi.mock("./models-config.js", () => ({ ensurePlayerOneModelsJson: async () => {} }));
vi.mock("./pi-model-discovery.js", () => ({ discoverAuthStorage: () => ({}), discoverModels: async () => ({}) }));
vi.mock("./pi-embedded-runner/model.js", () => ({
  resolveModelWithRegistry: ({ provider, modelId }: { provider: string; modelId: string }) => ({
    provider,
    id: modelId,
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    baseUrl: "https://api.anthropic.com",
  }),
}));

import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "./auth-profiles/store.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { sideQuestionBillingRefusal } from "./btw-billing-refusal.js";
import { runBtwSideQuestion } from "./btw.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "./model-auth-markers.js";
import type { ResolvedProviderAuth } from "./model-auth.js";
import { closeProvidersStore, setProvidersDbPathForTests, upsertProvider } from "./providers/store.js";
import { writeAccountPool } from "./routing/pools-store.js";
import { flushRouterCaches } from "./routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "./routing/store.js";
import { runInTurnUseScope } from "./turn-use-scope.js";

const MODEL = "claude-opus-5-5";
const CHAT = "agent:main:main";
const KEY = "anthropic:key";
const PLAN = "anthropic:plan";
const OWN_TURN = { outside: false, unattended: false };

const KEY_ACCOUNT = { type: "api_key" as const, provider: "anthropic", key: "key-paid" }; // secret-scan-ok: test fixture
const PLAN_ACCOUNT = { type: "token" as const, provider: "anthropic", token: "key-plan" }; // secret-scan-ok: test fixture

function chatOn(agent: string | undefined, entry: Partial<SessionEntry> = {}): SessionEntry {
  return {
    sessionId: "s-1",
    sessionFile: "s-1.jsonl",
    updatedAt: 1,
    ...(agent
      ? {
          acp: {
            backend: "arc",
            agent,
            runtimeSessionName: "s-1",
            mode: "persistent" as const,
            state: "idle" as const,
            lastActivityAt: 1,
          },
        }
      : {}),
    ...entry,
  };
}

describe("a side question in a chat on the harness's own sign-in", () => {
  let tmpDir = "";
  let agentDir = "";

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "btw-own-sign-in-"));
    agentDir = path.join(tmpDir, "agents", "main", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    vi.stubEnv("PLAYER_ONE_STATE_DIR", tmpDir);
    setPlayerOneDbPathForTests(path.join(tmpDir, "1p.db"));
    setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
    setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
    clearRuntimeAuthProfileStoreSnapshots();
    setProviderExtensionInstalledResolver(() => true);
    upsertProvider({ id: "anthropic", type: "anthropic", enabled: true, discovery: false }, "operator");
    streamSimple.mockReset().mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "text_delta", delta: "Side answer." };
      },
    }));
  });

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
    closeRoutingStore();
    closeProvidersStore();
    closePlayerOneDb();
    setRoutingDbPathForTests(null);
    setProvidersDbPathForTests(null);
    setPlayerOneDbPathForTests(null);
    flushRouterCaches();
    clearRuntimeAuthProfileStoreSnapshots();
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function seed(profiles: AuthProfileStore["profiles"], routed = `anthropic/${MODEL}`) {
    const ids = Object.keys(profiles);
    const store: AuthProfileStore = {
      version: 1,
      profiles,
      accountPlace: Object.fromEntries(ids.map((id) => [id, "routable" as const])),
    };
    saveAuthProfileStore(store);
    saveAuthProfileStore(store, agentDir);
    writeAccountPool({
      id: "default",
      name: "Default Pool",
      isDefault: true,
      accountOrder: ids,
      strategy: { kind: "inherit" },
    });
    writeRoutingTable({ default: { models: [routed] } });
    flushRouterCaches();
  }

  /** Asks as the command does: on the model the chat's route gives, which is Arc's own whatever the harness runs. */
  async function ask(
    sessionEntry: SessionEntry,
    turn = OWN_TURN,
    asked = { provider: "anthropic", model: MODEL },
    cfg: PlayerOneConfig = {},
  ) {
    return await runInTurnUseScope(turn, () =>
      runBtwSideQuestion({
        cfg,
        agentDir,
        ...asked,
        question: "Quick question?",
        sessionEntry,
        sessionStore: { [CHAT]: sessionEntry },
        sessionKey: CHAT,
        resolvedReasoningLevel: "off",
        isNewSession: false,
      }),
    );
  }

  const keysUsed = () => streamSimple.mock.calls.map((call) => (call[2] as { apiKey?: string } | undefined)?.apiKey);

  it.each([
    ["no model saved", {}],
    ["one of the harness's models saved", { providerOverride: "antigravity", modelOverride: "gemini-4-neon" }],
  ])("isn't sent on an API key, with %s", async (_label, saved) => {
    seed({ [KEY]: KEY_ACCOUNT });

    const reply = await ask(chatOn("antigravity", saved));

    expect(streamSimple).not.toHaveBeenCalled();
    expect(reply).toEqual({
      text:
        "⚠️ /btw was not sent: in this chat it would be answered by Claude Opus 5.5 on Claude (API key), which bills per use." +
        " Send the question as a normal message and Antigravity CLI answers it on its own sign-in.",
      isError: true,
    });
  });

  it("isn't sent on a plan that is drawing paid extra usage", async () => {
    seed({ [PLAN]: { ...PLAN_ACCOUNT, metadata: { paidExtra: "on" } } });

    const reply = await ask(chatOn("antigravity"));

    expect(streamSimple).not.toHaveBeenCalled();
    expect(reply?.isError).toBe(true);
    expect(reply?.text).toContain("which can cost extra on top of its plan.");
  });

  it("is answered on a plan", async () => {
    seed({ [PLAN]: PLAN_ACCOUNT });

    expect(await ask(chatOn("antigravity"))).toEqual({ text: "Side answer." });
    expect(keysUsed()).toEqual(["key-plan"]);
  });

  it("doesn't move from a plan at its limit to an API key", async () => {
    seed({ [PLAN]: PLAN_ACCOUNT, [KEY]: KEY_ACCOUNT }, `anthropic/${MODEL}@${PLAN}`);
    streamSimple.mockImplementation(() => {
      throw Object.assign(new Error("429 rate limit exceeded"), { status: 429 });
    });

    const reply = await ask(chatOn("antigravity"));

    expect(keysUsed()).toEqual(["key-plan"]);
    expect(reply?.isError).toBe(true);
    expect(reply?.text).toContain("which bills per use.");
  });

  it.each([
    [
      "is answered on the coding plan's model, with the key stored as the vendor's",
      "volcengine-plan",
      "volcengine",
      false,
    ],
    [
      "isn't sent on the vendor's own model, with the key stored as the coding plan's",
      "volcengine",
      "volcengine-plan",
      true,
    ],
  ])("with one Volcengine key %s", async (_label, provider, storedAs, refused) => {
    upsertProvider({ id: storedAs, type: storedAs, enabled: true, discovery: false }, "operator");
    const account = { type: "api_key" as const, provider: storedAs, key: "key-shared" }; // secret-scan-ok: test fixture
    seed({ [`${storedAs}:default`]: account });

    const reply = await ask(chatOn("antigravity"), OWN_TURN, { provider, model: "doubao-seed-2.1-pro" });

    expect(reply?.isError === true).toBe(refused);
    expect(keysUsed()).toEqual(refused ? [] : ["key-shared"]);
  });

  it("doesn't name the account to someone else", async () => {
    seed({ [KEY]: KEY_ACCOUNT });

    const reply = await ask(chatOn("antigravity"), { outside: true, unattended: false });

    expect(streamSimple).not.toHaveBeenCalled();
    expect(reply?.text).toContain("on one of Arc's accounts, which bills per use.");
    expect(reply?.text).not.toContain("API key");
  });

  it("names the account to the owner, but not in a sandboxed chat", async () => {
    seed({ [KEY]: { ...KEY_ACCOUNT, metadata: { displayName: "Sam" } } });
    const refusalIn = async (mode: "all" | "off") =>
      (await ask(chatOn("antigravity"), OWN_TURN, undefined, { agents: { defaults: { sandbox: { mode } } } }))?.text;

    expect(await refusalIn("off")).toContain("Sam");
    const sandboxed = await refusalIn("all");
    expect(sandboxed).toContain("on one of Arc's accounts, which bills per use.");
    expect(sandboxed).not.toContain("Sam");
    expect(streamSimple).not.toHaveBeenCalled();
  });

  it.each([
    ["Claude Code", "claude"],
    ["Codex", "codex"],
    ["Arc", undefined],
  ])("is still answered on an API key in a chat on %s", async (_label, agent) => {
    seed({ [KEY]: KEY_ACCOUNT });

    expect(await ask(chatOn(agent))).toEqual({ text: "Side answer." });
    expect(keysUsed()).toEqual(["key-paid"]);
  });

  it.each([
    ["is free on a local endpoint", "my-server", { apiKey: CUSTOM_LOCAL_AUTH_MARKER, mode: "api-key" }, false],
    ["bills on the host's own cloud identity", "amazon-bedrock", { mode: "aws-sdk" }, true],
    ["is taken to bill when its account is gone", "anthropic", { profileId: "anthropic:gone", mode: "api-key" }, true],
  ] as const)("a key with no stored account %s", (_label, provider, auth, refused) => {
    seed({ [KEY]: KEY_ACCOUNT });

    const refusal = sideQuestionBillingRefusal({
      sessionEntry: chatOn("antigravity"),
      agentDir,
      model: { provider, id: "some-model", name: "Some Model" } as Model<Api>,
      auth: { source: "test", ...auth } satisfies ResolvedProviderAuth,
    });

    expect(refusal !== undefined).toBe(refused);
  });
});
