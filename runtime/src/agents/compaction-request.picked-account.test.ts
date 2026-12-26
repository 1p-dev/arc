import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProviderExtensionInstalledResolver } from "../canon/provider-extension-installed.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import type { SessionTurnPlace } from "./pi-embedded-runner/run/session-turn-place.js";

// The run that only compacts repeats the session's last turn. That turn can be older than the state it runs in: while
// the picked account's extension is not confirmed installed, the run is held to that account, whatever the turn says.

const runEmbeddedPiAgent = vi.hoisted(() => vi.fn());
const row = vi.hoisted(() => ({
  entry: undefined as SessionEntry | undefined,
  parent: undefined as SessionEntry | undefined,
  key: undefined as string | undefined,
}));

vi.mock("./pi-embedded.js", () => ({ runEmbeddedPiAgent, isEmbeddedPiRunActive: () => false }));
vi.mock("./pi-embedded-runner/run/session-turn-place.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pi-embedded-runner/run/session-turn-place.js")>()),
  readSessionTurnPlace: () => (row.key ? { ...PLACE, sessionKeys: [row.key] } : PLACE),
}));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => ({}),
}));
vi.mock("../config/sessions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/sessions.js")>()),
  getSessionEntry: (_storePath: string, sessionKey: string) =>
    sessionKey === (row.key ?? PLACE.sessionKeys[0]) ? row.entry : row.key ? row.parent : undefined,
}));
vi.mock("./auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => STORE,
}));

const { runCompactOnlyTurn } = await import("./compaction-request.js");

const SESSION_KEY = "agent:main:chat:one";
const PLACE: SessionTurnPlace = {
  sessionKeys: [SESSION_KEY],
  sessionId: "s-1",
  agentId: "main",
  sessionFile: "/state/agents/main/sessions/s-1.jsonl",
  workspaceDir: "/workspaces/main",
  workspaceDirs: ["/workspaces/main"],
  agentDir: "/state/agents/main/agent",
};
const PICKED = "anthropic:acct-b";
const STORE: AuthProfileStore = {
  version: 1,
  profiles: {
    "anthropic:acct-a": { type: "api_key", provider: "anthropic", key: "key-a" }, // secret-scan-ok: test fixture
    [PICKED]: {
      type: "api_key",
      provider: "anthropic",
      key: "key-b", // secret-scan-ok: test fixture
      servedModels: [],
      servedKinds: ["chat"],
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy:default",
        prefix: "b",
        ref: "auth_b",
        label: "CLIProxyAPI",
      },
    },
  },
};
const request = { sessionKey: SESSION_KEY, sessionId: "s-1", source: "user" as const };
const turn = {
  sessionId: "s-1",
  sessionKey: SESSION_KEY,
  agentId: "main",
  sessionFile: PLACE.sessionFile,
  workspaceDir: PLACE.workspaceDir,
  agentDir: PLACE.agentDir,
  provider: "anthropic",
  model: "claude-x",
  // As a turn recorded it for a pick with no recorded source, before the state began.
  authProfileId: PICKED,
  allowedProfileIds: [PICKED, "anthropic:acct-a"],
};

describe("the account the run that only compacts is held to", () => {
  beforeEach(() => {
    // The adapter is not loaded while its extension is there: not known yet.
    setProviderExtensionInstalledResolver(() => true);
    runEmbeddedPiAgent.mockReset().mockResolvedValue({ compactOnly: { compacted: true } });
  });

  afterEach(() => {
    setProviderExtensionInstalledResolver(undefined);
  });

  it("is the picked account alone, for an older pick with no recorded source", async () => {
    row.entry = { sessionId: "s-1", updatedAt: 1, authProfileOverride: PICKED };

    await runCompactOnlyTurn({ turn, request, episodeId: "cmp-1" });

    expect(runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: PICKED, authProfileIdSource: "user", allowedProfileIds: [PICKED] }),
    );
  });

  it.each([
    ["an account Arc placed itself", { authProfileOverride: PICKED, authProfileOverrideSource: "auto" as const }],
    ["a picked account that is ready", { authProfileOverride: "anthropic:acct-a" }],
    ["no account on the chat", {}],
  ])("is the last turn's own choice for %s", async (_label, entry) => {
    row.entry = { sessionId: "s-1", updatedAt: 1, ...entry };

    await runCompactOnlyTurn({ turn, request, episodeId: "cmp-1" });

    expect(runEmbeddedPiAgent).toHaveBeenCalledWith(
      expect.objectContaining({ authProfileId: PICKED, allowedProfileIds: turn.allowedProfileIds }),
    );
    expect(runEmbeddedPiAgent.mock.calls[0]?.[0]).not.toHaveProperty("authProfileIdSource");
  });

  it("is the account of the route the request names", async () => {
    row.entry = { sessionId: "s-1", updatedAt: 1, authProfileOverride: PICKED };
    const route = { provider: "openai", model: "gpt-test", authProfileId: "openai:work" };

    await runCompactOnlyTurn({ turn, request: { ...request, route }, episodeId: "cmp-1" });

    expect(runEmbeddedPiAgent).toHaveBeenCalledWith(expect.objectContaining(route));
  });

  it.each([
    ["Compact now", undefined],
    ["idle", { provider: "anthropic", model: "claude-x", authProfileId: PICKED }],
  ])("hands %s in a thread the account picked with its parent's model", async (_label, route) => {
    row.key = `${SESSION_KEY}:thread:7`;
    row.entry = { sessionId: "s-1", updatedAt: 1 };
    row.parent = { sessionId: "s-0", updatedAt: 1, providerOverride: "anthropic", modelOverride: `claude-x@${PICKED}` };
    try {
      const threadTurn = { ...turn, sessionKey: row.key };
      const threadRequest = { ...request, sessionKey: row.key, ...(route ? { route } : {}) };
      await runCompactOnlyTurn({ turn: threadTurn, request: threadRequest, episodeId: "cmp-1" });
      expect(runEmbeddedPiAgent).toHaveBeenCalledWith(expect.objectContaining({ pickedAccountId: PICKED }));
    } finally {
      row.key = undefined;
      row.parent = undefined;
    }
  });
});
