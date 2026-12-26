import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createProjectPoolFixture } from "../../../test/helpers/project-pools.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { getPlayerOneDb } from "../../player-one-db/database.js";
import { setSessionProjectId } from "../../projects/store.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

/**
 * `/compact` falls back to the separate compactor on the session's own account
 * through the shared compaction account helper (`agents/compaction-account.ts`),
 * never through `resolveSessionAuthProfileOverride`: it keeps the session's
 * recorded account (`harness-pin` or `last-turn`), never writes or moves an
 * override onto a sibling account, and respects each sign-in account's "Let my
 * agents use it" switch when compaction runs for an agent turn.
 */

const compactEmbeddedPiSession = vi.hoisted(() => vi.fn());
const runEmbeddedPiAgent = vi.hoisted(() => vi.fn());
vi.mock("../../agents/pi-embedded.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/pi-embedded.js")>()),
  compactEmbeddedPiSession,
  isEmbeddedPiRunActive: vi.fn().mockReturnValue(false),
  runEmbeddedPiAgent,
}));

const accounts = vi.hoisted(() => ({
  store: {
    version: 1,
    profiles: {
      "anthropic:d2": { type: "oauth", provider: "anthropic", access: "tok-d2", refresh: "ref-d2", expires: 9e12 }, // secret-scan-ok: inert fixture
      "anthropic:d4": { type: "oauth", provider: "anthropic", access: "tok-d4", refresh: "ref-d4", expires: 9e12 }, // secret-scan-ok: inert fixture
    },
  } as AuthProfileStore,
  order: ["anthropic:d2", "anthropic:d4"] as string[],
  cooled: [] as string[],
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  ensureAuthProfileStore: () => accounts.store,
}));
vi.mock("../../agents/auth-profiles/order.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/order.js")>()),
  resolveAuthProfileOrder: () => accounts.order,
}));
vi.mock("../../agents/auth-profiles/usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/usage.js")>()),
  isProfileInCooldown: (_store: unknown, profileId: string) => accounts.cooled.includes(profileId),
}));

vi.mock("./session-updates.js", () => ({
  incrementCompactionCount: vi.fn(),
}));

const { handleCompactCommand } = await import("./commands-compact.js");

const SESSION_KEY = "agent:main:main";

const baseCfg = {
  commands: { text: true },
  session: { store: "/tmp/player-one-commands-compact-account.json" },
} as PlayerOneConfig;

const lastTurn: SessionEntry["lastTurn"] = {
  sessionId: "session-1",
  turn: {
    sessionId: "session-1",
    sessionKey: SESSION_KEY,
    sessionFile: "/tmp/player-one-commands-compact-account.jsonl",
    workspaceDir: "/tmp/player-one-commands-compact-workspace",
    provider: "anthropic",
    model: "claude-x",
    timeoutMs: 60_000,
  },
  request: {
    startedAt: 1,
    provider: "anthropic",
    model: "claude-x",
    authProfileId: "anthropic:d2",
    promptTokens: 5,
  },
};

function makeParams(opts: { entry?: Partial<SessionEntry>; agentTurn?: boolean; provider?: string; body?: string }) {
  const built = buildCommandTestParams(opts.body ?? "/compact: keep decisions", baseCfg, {
    Provider: "webchat",
    Surface: "webchat",
    ...(opts.agentTurn
      ? {
          InputProvenance: {
            kind: "inter_session",
            sourceSessionKey: "agent:main:subagent:lead",
            origin: "operator",
          },
        }
      : {
          InputProvenance: {
            kind: "external_user",
            origin: "operator",
          },
        }),
  });
  const sessionEntry: SessionEntry = {
    sessionId: "session-1",
    updatedAt: 1,
    modelProvider: opts.provider ?? "anthropic",
    model: "claude-x",
    ...opts.entry,
  };
  const sessionStore: Record<string, SessionEntry> = { [SESSION_KEY]: sessionEntry };
  return {
    ...built,
    provider: opts.provider ?? "anthropic",
    model: "claude-x",
    agentDir: "/tmp/player-one-commands-compact-agent",
    sessionKey: SESSION_KEY,
    sessionEntry,
    sessionStore,
    command: {
      ...built.command,
      channel: "webchat",
      isAuthorizedSender: true,
      senderIsOwner: true,
      ownerAuthoritySource: "connection" as const,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  accounts.store = {
    version: 1,
    profiles: {
      "anthropic:d2": { type: "oauth", provider: "anthropic", access: "tok-d2", refresh: "ref-d2", expires: 9e12 }, // secret-scan-ok: inert fixture
      "anthropic:d4": { type: "oauth", provider: "anthropic", access: "tok-d4", refresh: "ref-d4", expires: 9e12 }, // secret-scan-ok: inert fixture
    },
  };
  accounts.order = ["anthropic:d2", "anthropic:d4"];
  accounts.cooled = [];
  compactEmbeddedPiSession.mockResolvedValue({ ok: true, compacted: true });
});

describe("handleCompactCommand account selection", () => {
  it("uses the session's recorded lastTurn account without mutating authProfileOverride", async () => {
    // Put sibling d4 first in the order: the old override placer would have picked and written d4.
    accounts.order = ["anthropic:d4", "anthropic:d2"];
    const params = makeParams({ entry: { lastTurn } });

    await handleCompactCommand(params, true);

    expect(compactEmbeddedPiSession).toHaveBeenCalledOnce();
    expect(compactEmbeddedPiSession).toHaveBeenCalledWith(expect.objectContaining({ authProfileId: "anthropic:d2" }));
    expect(params.sessionEntry.authProfileOverride).toBeUndefined();
    expect(params.sessionEntry.authProfileOverrideSource).toBeUndefined();
  });

  it("uses the session's harness-pin account without mutating authProfileOverride", async () => {
    accounts.order = ["anthropic:d4", "anthropic:d2"];
    const params = makeParams({
      entry: {
        harnessAccounts: { anthropic: { profileId: "anthropic:d2", at: 100 } },
      },
    });

    await handleCompactCommand(params, true);

    expect(compactEmbeddedPiSession).toHaveBeenCalledOnce();
    expect(compactEmbeddedPiSession).toHaveBeenCalledWith(expect.objectContaining({ authProfileId: "anthropic:d2" }));
    expect(params.sessionEntry.authProfileOverride).toBeUndefined();
  });

  it("skips with account_unavailable and never takes a sibling when the recorded account is resting or out of order", async () => {
    accounts.cooled = ["anthropic:d2"];
    const restingParams = makeParams({ entry: { lastTurn } });

    const restingResult = await handleCompactCommand(restingParams, true);

    expect(compactEmbeddedPiSession).not.toHaveBeenCalled();
    expect(restingParams.sessionEntry.authProfileOverride).toBeUndefined();
    expect(restingResult?.reply?.text).toContain("account_unavailable");

    accounts.cooled = [];
    accounts.order = ["anthropic:d4"];
    const missingParams = makeParams({ entry: { lastTurn } });

    const missingResult = await handleCompactCommand(missingParams, true);

    expect(compactEmbeddedPiSession).not.toHaveBeenCalled();
    expect(missingParams.sessionEntry.authProfileOverride).toBeUndefined();
    expect(missingResult?.reply?.text).toContain("account_unavailable");
  });

  it("respects the 'Let my agents use it' switch on an agent turn, while allowing a person's own chat", async () => {
    accounts.store = {
      ...accounts.store,
      agentUse: {
        "anthropic:d2": { allowed: false, by: "operator", at: "2026-11-27T00:00:00.000Z" },
      },
    };

    // Agent turn (inter_session): recorded lastTurn account with switch off -> skipped, never moved to sibling d4.
    const agentRecorded = makeParams({ entry: { lastTurn }, agentTurn: true });
    const agentRecordedResult = await handleCompactCommand(agentRecorded, true);
    expect(compactEmbeddedPiSession).not.toHaveBeenCalled();
    expect(agentRecordedResult?.reply?.text).toContain("account_unavailable");

    // Agent turn (inter_session): override pointing at an account with switch off -> skipped, never lent to agent.
    const agentOverride = makeParams({ entry: { authProfileOverride: "anthropic:d2" }, agentTurn: true });
    const agentOverrideResult = await handleCompactCommand(agentOverride, true);
    expect(compactEmbeddedPiSession).not.toHaveBeenCalled();
    expect(agentOverrideResult?.reply?.text).toContain("account_unavailable");

    // Person's own chat turn: operator may compact on their own off-for-agents account.
    const personRecorded = makeParams({ entry: { lastTurn }, agentTurn: false });
    await handleCompactCommand(personRecorded, true);
    expect(compactEmbeddedPiSession).toHaveBeenCalledOnce();
    expect(compactEmbeddedPiSession).toHaveBeenCalledWith(expect.objectContaining({ authProfileId: "anthropic:d2" }));
  });

  it("for an agent turn on an unplaced session, passes the first ready allowed chat account and skips when none is left", async () => {
    // First ready allowed account is named explicitly (never undefined).
    accounts.order = ["anthropic:d2", "anthropic:d4"];
    const agentReady = makeParams({ entry: {}, agentTurn: true });
    await handleCompactCommand(agentReady, true);
    expect(compactEmbeddedPiSession).toHaveBeenCalledOnce();
    expect(compactEmbeddedPiSession).toHaveBeenCalledWith(expect.objectContaining({ authProfileId: "anthropic:d2" }));
    compactEmbeddedPiSession.mockClear();

    // Only account in order has agent-use off -> skips, never calls compactEmbeddedPiSession.
    accounts.store = {
      version: 1,
      profiles: {
        "anthropic:d2": { type: "oauth", provider: "anthropic", access: "tok-d2", refresh: "ref-d2", expires: 9e12 }, // secret-scan-ok: inert fixture
      },
      agentUse: {
        "anthropic:d2": { allowed: false, by: "operator", at: "2026-11-27T00:00:00.000Z" },
      },
    };
    accounts.order = ["anthropic:d2"];

    const agentUnplaced = makeParams({ entry: {}, agentTurn: true });
    const result = await handleCompactCommand(agentUnplaced, true);

    expect(compactEmbeddedPiSession).not.toHaveBeenCalled();
    expect(result?.reply?.text).toContain("account_unavailable");
  });

  it("falls back to {} on a person's own /compact when authProfileOverride is gone or out of order", async () => {
    accounts.order = ["anthropic:d4"];
    const params = makeParams({
      entry: { authProfileOverride: "anthropic:gone", authProfileOverrideSource: "user" },
      agentTurn: false,
    });

    await handleCompactCommand(params, true);

    expect(compactEmbeddedPiSession).toHaveBeenCalledOnce();
    expect(compactEmbeddedPiSession).toHaveBeenCalledWith(expect.objectContaining({ authProfileId: undefined }));
  });

  it("runs the pre-compaction check on /compact and threads confirmedPins into the compactor fallback", async () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "commands-compact-pre-pins-"));
    try {
      const storePath = path.join(tempRoot, "sessions.json");
      const sessionFile = path.join(tempRoot, "session-1.jsonl");
      const workspaceDir = path.join(tempRoot, "workspace");
      const agentDir = path.join(tempRoot, "agent");
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(
        sessionFile,
        `${JSON.stringify({ type: "session", version: 3, id: "session-1", timestamp: new Date().toISOString(), cwd: workspaceDir })}\n`,
      );
      const pin = {
        id: "text:p1",
        kind: "text" as const,
        value: "Save learnings before compacting.",
        by: { operator: true as const },
        at: 1_000,
        triggers: ["pre-compaction" as const],
      };
      const localLastTurn: SessionEntry["lastTurn"] = {
        sessionId: "session-1",
        turn: {
          sessionId: "session-1",
          sessionKey: SESSION_KEY,
          sessionFile,
          workspaceDir,
          agentDir,
          provider: "anthropic",
          model: "claude-x",
          timeoutMs: 60_000,
        },
        request: {
          startedAt: 1,
          provider: "anthropic",
          model: "claude-x",
          authProfileId: "anthropic:d2",
          promptTokens: 5,
        },
      };
      await SessionStore.upsert(storePath, SESSION_KEY, {
        sessionId: "session-1",
        sessionFile,
        updatedAt: 1,
        modelProvider: "anthropic",
        model: "claude-x",
        lastTurn: localLastTurn,
        pins: [pin],
      });
      const cfg = {
        commands: { text: true },
        session: { store: storePath },
        agents: { defaults: { workspace: workspaceDir }, list: [{ id: "main", workspace: workspaceDir, agentDir }] },
      } as PlayerOneConfig;
      const built = buildCommandTestParams("/compact: keep decisions", cfg, {
        Provider: "webchat",
        Surface: "webchat",
        InputProvenance: { kind: "external_user", origin: "operator" },
      });
      const sessionEntry = SessionStore.get(storePath, SESSION_KEY)!;
      runEmbeddedPiAgent.mockImplementationOnce(
        async (args: {
          inputSystemEntry?: { type?: string };
          onPreCompactionConfirmed?: (ids: readonly string[]) => void;
        }) => {
          expect(args.inputSystemEntry?.type).toBe("pre-compaction-check");
          args.onPreCompactionConfirmed?.([pin.id]);
          return { payloads: [], meta: {} };
        },
      );

      await handleCompactCommand(
        {
          ...built,
          provider: "anthropic",
          model: "claude-x",
          agentDir,
          workspaceDir,
          storePath,
          sessionKey: SESSION_KEY,
          sessionEntry,
          sessionStore: { [SESSION_KEY]: sessionEntry },
          command: {
            ...built.command,
            channel: "webchat",
            isAuthorizedSender: true,
            senderIsOwner: true,
            ownerAuthoritySource: "connection" as const,
          },
        },
        true,
      );

      expect(runEmbeddedPiAgent).toHaveBeenCalledOnce();
      expect(compactEmbeddedPiSession).toHaveBeenCalledWith(
        expect.objectContaining({
          requestSource: "user",
          confirmedPins: [pin.id],
        }),
      );
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("handleCompactCommand while the chat's account pools can't be read", () => {
  it("compacts with nobody's account and says how to fix it", async () => {
    const pools = createProjectPoolFixture();
    pools.setUp();
    try {
      setSessionProjectId(SESSION_KEY, pools.pooledProjectId);
      getPlayerOneDb()
        .prepare("UPDATE projects SET allowed_pools_json = ? WHERE id = ?")
        .run("{}", pools.pooledProjectId);

      const result = await handleCompactCommand(makeParams({ entry: { lastTurn } }), true);

      expect(compactEmbeddedPiSession).not.toHaveBeenCalled();
      expect(runEmbeddedPiAgent).not.toHaveBeenCalled();
      expect(result?.reply?.text).toContain("Could not read the account pools");
      expect(result?.reply?.text).toContain("choose its pools again under Account pools");
    } finally {
      pools.tearDown();
    }
  });
});
