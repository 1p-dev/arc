import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../../test/helpers/models.js";
import { AcpSessionManager } from "../../acp/control-plane/manager.core.js";
import { DEFAULT_DEPS as DEFAULT_ACP_MANAGER_DEPS } from "../../acp/control-plane/manager.types.js";
import type { AcpRuntime } from "../../acp/runtime/types.js";
import { playerOneWorkspaceDir } from "../../canon/paths.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore } from "../../config/sessions.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../player-one-db/database.js";
import { readSessionOrigin } from "../../sessions/session-origin.js";
import { writeAccountPool, writeAgentPool } from "../routing/pools-store.js";
import { flushRouterCaches } from "../routing/router.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeRoutingTable } from "../routing/store.js";
import { type OpenHarnessChatDeps, openHarnessAgentChat } from "./open-chat.js";
import { defaultAgentHarnessRow, setAgentHarness } from "./store.js";

// This copy does not carry the sign-in add-on a plan account of this provider needs: answer as an install with it.
vi.mock("../../canon/provider-extension-installed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../canon/provider-extension-installed.js")>()),
  isProviderExtensionInstalled: () => true,
  providerExtensionInstalledState: () => "installed" as const,
}));

/**
 * A person writing into a new chat with a harness agent gives it its ACP
 * metadata, on the agent's harness and in its home; nothing else opens one.
 * A message relayed from another session, a contact, a peer or a job carries
 * provenance and starts no harness process.
 */

const KEY = "agent:robin:acp:4f1c";
const cfg = {} as PlayerOneConfig;
let scratch = "";
let savedHome: string | undefined;

function deps(): OpenHarnessChatDeps & { initialize: ReturnType<typeof vi.fn> } {
  return { initialize: vi.fn(async () => {}) };
}

function open(
  overrides: Partial<Parameters<typeof openHarnessAgentChat>[0]> = {},
  using: OpenHarnessChatDeps = deps(),
): ReturnType<typeof openHarnessAgentChat> {
  return openHarnessAgentChat(
    { cfg, sessionKey: KEY, readEntry: () => undefined, byPerson: true, ...overrides },
    using,
  );
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "harness-open-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  closePlayerOneDb();
  await setAgentHarness({ ...defaultAgentHarnessRow("robin", "claude"), model: "anthropic/claude-opus-4-7" });
});

afterEach(() => {
  closePlayerOneDb();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("opening a chat with a harness agent", () => {
  it("starts its harness in its home, with its default model, when a person writes into a new chat", async () => {
    const using = deps();
    expect(await open({}, using)).toMatchObject({ kind: "opened" });
    expect(using.initialize).toHaveBeenCalledWith({
      cfg,
      sessionKey: KEY,
      agent: "claude",
      cwd: playerOneWorkspaceDir("robin"),
      model: "anthropic/claude-opus-4-7",
      harnessChosenBy: { by: "agent-default" },
      forOperator: true,
    });
  });

  it("says a person's pick or Auto chose the harness, when the new chat named one", async () => {
    const using = deps();
    await open({ requestedHarness: "claude" }, using);
    expect(using.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ harnessChosenBy: { by: "you" } }));
    await open({ askedAuto: true }, using);
    expect(using.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ harnessChosenBy: { by: "auto" } }));
  });

  // The pick a new chat's first message carries (`sessionOverrides.model`): the route is decided by its provider
  // and the chat gets its model pin at start alongside `acp.runtimeOptions.model`.
  it("starts its first session on the model picked for the new chat and pins it, when its list has it", async () => {
    const using = {
      ...deps(),
      models: vi.fn(async () => ({
        agentId: "robin",
        harness: "claude",
        models: ["anthropic/claude-opus-4-7", fixtureModel("named-small").ref],
        source: "agent" as const,
      })),
    };
    const picked = fixtureModel("named-small").ref;
    expect(await open({ model: picked }, using)).toMatchObject({ kind: "opened" });
    expect(using.initialize).toHaveBeenCalledWith(expect.objectContaining({ model: picked, pinModel: true }));
  });

  it("refuses a picked model its list does not have, and starts nothing", async () => {
    const using = {
      ...deps(),
      models: vi.fn(async () => ({
        agentId: "robin",
        harness: "claude",
        models: ["anthropic/claude-opus-4-7"],
        source: "agent" as const,
      })),
    };
    const other = fixtureModel("api-flagship").ref;
    expect(await open({ model: other }, using)).toMatchObject({
      kind: "refused",
      message: expect.stringContaining(`${other} is not one of the models`),
    });
    expect(using.initialize).not.toHaveBeenCalled();
  });

  // Frank, 22 Nov 2026: a new chat's effort, picked with its first message or the agent's default.
  describe("its first session's effort", () => {
    const small = fixtureModel("named-small").ref;
    const listed = (agentDefaultEffort?: string) => ({
      ...deps(),
      models: vi.fn(async () => ({
        agentId: "robin",
        harness: "claude",
        models: ["anthropic/claude-opus-4-7", small],
        source: "agent" as const,
        agentDefault: "anthropic/claude-opus-4-7",
        efforts: { "anthropic/claude-opus-4-7": ["low", "high", "max"], [small]: ["low"] },
        effortLevels: ["low", "high", "max"],
        ...(agentDefaultEffort ? { agentDefaultEffort } : {}),
      })),
    });

    it("is the level picked for the new chat, when its model takes it", async () => {
      const using = listed();
      expect(await open({ effort: "max" }, using)).toMatchObject({ kind: "opened" });
      expect(using.initialize).toHaveBeenCalledWith(
        expect.objectContaining({ model: "anthropic/claude-opus-4-7", effort: "max" }),
      );
      expect(using.initialize).toHaveBeenCalledWith(expect.not.objectContaining({ pinModel: expect.anything() }));
    });

    // Hostile: a level the model does not take starts nothing.
    it("refuses a picked level its model does not take, and starts nothing", async () => {
      const using = listed();
      expect(await open({ model: small, effort: "max" }, using)).toMatchObject({
        kind: "refused",
        message: expect.stringContaining("max is not one of the levels"),
      });
      expect(using.initialize).not.toHaveBeenCalled();
    });

    it("is the agent's default where its model takes it, else none, when nothing is picked", async () => {
      await setAgentHarness({
        ...defaultAgentHarnessRow("robin", "claude"),
        model: "anthropic/claude-opus-4-7",
        effort: "high",
      });
      const onDefault = listed("high");
      await open({}, onDefault);
      expect(onDefault.initialize).toHaveBeenCalledWith(
        expect.objectContaining({ effort: "high", effortFromAgentDefault: true }),
      );
      const onSmall = listed("high");
      await open({ model: small }, onSmall);
      expect(onSmall.initialize).toHaveBeenCalledWith(expect.not.objectContaining({ effort: expect.anything() }));
    });
  });

  it("leaves a chat that already has its harness as it is", async () => {
    const using = deps();
    const entry = { sessionId: "s", updatedAt: 1, acp: { agent: "claude" } } as SessionEntry;
    expect(await open({ readEntry: () => entry }, using)).toEqual({ kind: "ready" });
    expect(using.initialize).not.toHaveBeenCalled();
  });

  it("is nothing to an ordinary agent's chat", async () => {
    const using = deps();
    expect(await open({ sessionKey: "agent:scout:acp:4f1c" }, using)).toEqual({ kind: "none" });
    expect(await open({ sessionKey: "agent:scout:aa:4f1c" }, using)).toEqual({ kind: "none" });
    expect(using.initialize).not.toHaveBeenCalled();
  });

  it("refuses a harness agent's key that is no harness chat, saying what its chats are", async () => {
    const using = deps();
    expect(await open({ sessionKey: "agent:robin:aa:4f1c" }, using)).toMatchObject({
      kind: "refused",
      message: expect.stringContaining("agent:robin:acp:<id>"),
    });
    expect(await open({ sessionKey: "agent:robin:main" }, using)).toMatchObject({ kind: "refused" });
    expect(using.initialize).not.toHaveBeenCalled();
  });

  // Frank, 22 Nov 2026 (Pi) & 15 Dec 2026 (Gemini CLI, D-1215): an agent stored on a retired harness starts
  // nothing in any chat and returns a plain notice, rather than running as an ordinary agent or crashing.
  it("starts nothing for an agent whose harness Arc no longer runs, in any chat, and says why", async () => {
    getPlayerOneDb()
      .prepare(
        `INSERT INTO agent_harness (agent_id, harness, machine, account, reach, read_only, model, models_json, mcp_servers_json, created_at, updated_at)
         VALUES ('pip', 'pi', NULL, 'arc', 'folder', 0, NULL, '[]', '[]', '2026-11-21T00:00:00.000Z', '2026-11-21T00:00:00.000Z'),
                ('gemini-code', 'gemini', NULL, 'arc', 'folder', 0, NULL, '[]', '[]', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
      )
      .run();
    const using = deps();
    for (const sessionKey of ["agent:pip:acp:4f1c", "agent:pip:main", "agent:pip:aa:4f1c"]) {
      expect(await open({ sessionKey }, using), sessionKey).toMatchObject({
        kind: "refused",
        message: "This agent uses a coding harness that is no longer supported, so it no longer runs.",
      });
    }
    for (const sessionKey of ["agent:gemini-code:acp:4f1c", "agent:gemini-code:main", "agent:gemini-code:aa:4f1c"]) {
      expect(await open({ sessionKey }, using), sessionKey).toMatchObject({
        kind: "refused",
        message: "Gemini CLI has been replaced by Antigravity. This agent no longer runs.",
      });
    }
    expect(using.initialize).not.toHaveBeenCalled();
  });

  // Hostile: a contact's, a peer's or another session's message is relayed with provenance.
  it("starts nothing for a message that is not a person's own", async () => {
    const using = deps();
    expect(await open({ byPerson: false }, using)).toMatchObject({
      kind: "refused",
      message: expect.stringContaining("teammate start"),
    });
    expect(using.initialize).not.toHaveBeenCalled();
  });

  it("starts nothing while harness chats are off, or its harness is not allowed", async () => {
    const using = deps();
    expect(await open({ cfg: { acp: { enabled: false } } }, using)).toMatchObject({ kind: "refused" });
    expect(await open({ cfg: { acp: { allowedAgents: ["codex"] } } }, using)).toMatchObject({
      kind: "refused",
      message: expect.stringContaining('"claude"'),
    });
    // Allowing the agent by its own id allows nothing: the list names harnesses.
    expect(await open({ cfg: { acp: { allowedAgents: ["robin"] } } }, using)).toMatchObject({ kind: "refused" });
    expect(using.initialize).not.toHaveBeenCalled();
  });

  it("starts one harness session for two sends at once into the same new chat", async () => {
    let finish: () => void = () => {};
    const using = { initialize: vi.fn(() => new Promise<void>((resolve) => (finish = resolve))) };
    const first = open({}, using);
    const second = open({}, using);
    await vi.waitFor(() => expect(using.initialize).toHaveBeenCalledTimes(1));
    finish();
    expect(await Promise.all([first, second])).toMatchObject([{ kind: "opened" }, { kind: "opened" }]);
    expect(using.initialize).toHaveBeenCalledTimes(1);
  });

  it("says what failed when its harness could not be started", async () => {
    const using = { initialize: vi.fn(async () => Promise.reject(new Error("acpx is not installed"))) };
    expect(await open({}, using)).toEqual({
      kind: "refused",
      message: "Claude Code could not be started for this chat: acpx is not installed",
    });
  });

  it("costs no chat its send while the rows cannot be read", async () => {
    getPlayerOneDb().exec("DROP TABLE agent_harness");
    const using = deps();
    expect(await open({}, using)).toEqual({ kind: "none" });
    expect(using.initialize).not.toHaveBeenCalled();
  });

  // T-1208: dashboard-opened harness sessions record `messageOrigin: "operator"` on their row
  // (only on `open-chat`'s `byPerson` open path, never on refused/ready/failed calls).
  it("stamps messageOrigin='operator' on the session row when opened by a person", async () => {
    const storePath = resolveStorePath(cfg.session?.store, { agentId: "robin" });
    const using: OpenHarnessChatDeps = {
      initialize: vi.fn(async ({ sessionKey, agent }) => {
        await SessionStore.mutate(storePath, sessionKey, () => ({
          sessionId: "sess-robin-1",
          updatedAt: 1_760_000_000_000,
          acp: {
            backend: "arc-harness",
            agent,
            runtimeSessionName: sessionKey,
            mode: "persistent",
            state: "idle",
            lastActivityAt: 1_760_000_000_000,
          },
        }));
      }),
    };

    expect(await open({ byPerson: true }, using)).toMatchObject({ kind: "opened" });
    expect(SessionStore.get(storePath, KEY)?.messageOrigin).toBe("operator");
    expect(readSessionOrigin(KEY)).toBe("operator");
  });

  it("keeps a routing rule's model for the harness it already runs on, and not when a model was picked", async () => {
    const own = "anthropic/claude-opus-4-7";
    const ruled = "anthropic/claude-opus-5-5";
    setRoutingDbPathForTests(path.join(scratch, "routing.db"));
    flushRouterCaches();
    try {
      writeAccountPool({
        id: "rule-pool",
        name: "Rule Pool",
        isDefault: false,
        accountOrder: ["anthropic:plan"],
        strategy: { kind: "inherit" },
      });
      writeAgentPool("robin", "rule-pool");
      writeRoutingTable({
        rules: [
          { id: "r", when: [{ provider: "agent", value: "robin" }], use: { models: [`${ruled}[harness=claude]`] } },
        ],
      });
      const storePath = resolveStorePath(cfg.session?.store, { agentId: "robin" });
      const initialize = vi.fn(async ({ sessionKey }: { sessionKey: string }) => {
        await SessionStore.replace(storePath, sessionKey, { sessionId: "sess-rule", updatedAt: 1 });
      });
      const using: OpenHarnessChatDeps = {
        initialize,
        models: vi.fn(async () => ({ agentId: "robin", harness: "claude", models: [own], source: "agent" as const })),
        store: {
          version: 1,
          profiles: {
            "anthropic:plan": {
              type: "oauth",
              provider: "anthropic",
              access: "tok",
              refresh: "ref",
              expires: Date.now() + 3_600_000,
            },
          },
        },
      };

      expect(await open({}, using)).toMatchObject({ kind: "opened" });
      // The agent's own model still answers.
      expect(initialize).toHaveBeenLastCalledWith(expect.objectContaining({ model: own }));
      expect(SessionStore.get(storePath, KEY)?.ignoredRuleModel).toEqual({
        harness: "claude",
        model: ruled,
        agentModel: own,
      });

      expect(await open({ model: own }, using)).toMatchObject({ kind: "opened" });
      expect(SessionStore.get(storePath, KEY)?.ignoredRuleModel).toBeUndefined();
    } finally {
      closeRoutingStore();
      setRoutingDbPathForTests(null);
      flushRouterCaches();
    }
  });

  it("never stamps messageOrigin when byPerson is false, when already open, or when initialize fails", async () => {
    const stampOperatorOrigin = vi.fn(async () => {});
    const refusedDeps = { ...deps(), stampOperatorOrigin };
    expect(await open({ byPerson: false }, refusedDeps)).toMatchObject({ kind: "refused" });
    expect(stampOperatorOrigin).not.toHaveBeenCalled();

    const readyEntry = {
      sessionId: "sess-existing",
      updatedAt: 1,
      messageOrigin: "contact",
      acp: { agent: "claude" },
    } as SessionEntry;
    expect(await open({ readEntry: () => readyEntry }, refusedDeps)).toEqual({ kind: "ready" });
    expect(stampOperatorOrigin).not.toHaveBeenCalled();

    const failDeps = {
      initialize: vi.fn(async () => Promise.reject(new Error("boom"))),
      stampOperatorOrigin,
    };
    expect(await open({}, failDeps)).toMatchObject({ kind: "refused" });
    expect(stampOperatorOrigin).not.toHaveBeenCalled();
  });

  it("threads forOperator from openHarnessAgentChat into initializeSession so operators see full stopped-entry text while non-operator starts fail closed", async () => {
    await setAgentHarness(defaultAgentHarnessRow("robin", "claude"));
    const fakeRuntime = {
      routesThroughEndpoint: () => true,
      ensureSession: vi.fn(async () => {
        throw new Error("should not reach ensureSession");
      }),
    } as unknown as AcpRuntime;
    const manager = new AcpSessionManager({
      ...DEFAULT_ACP_MANAGER_DEPS,
      requireRuntimeBackend: () => ({ id: "acpx", runtime: fakeRuntime }),
      harnessEndpoint: {
        routingAccount: async () => "no-account",
        wasRouted: async () => false,
        servedModels: async () => ({
          served: [],
          stoppedAtEntry: "anthropic/claude-opus-5-5@anthropic:kept",
          stoppedBecause: "is signed out",
        }),
        ensureKey: async () => false,
        endKey: async () => {},
      },
    });

    // Operator start via openHarnessAgentChat (no turnIsOperator stub, no active turn held yet).
    const opened = await open(
      { byPerson: true },
      {
        initialize: async (p) => {
          await manager.initializeSession({
            cfg: p.cfg,
            sessionKey: p.sessionKey,
            agent: p.agent,
            mode: "persistent",
            cwd: p.cwd,
            ...(p.model ? { model: p.model } : {}),
            ...(p.forOperator === true ? { forOperator: true } : {}),
          });
        },
        stampOperatorOrigin: async () => {},
      },
    );
    expect(opened.kind).toBe("refused");
    if (opened.kind === "refused") {
      expect(opened.message).toContain(
        "the routing entry for anthropic/claude-opus-5-5 names an account that can't be used for it now: it is signed out",
      );
      expect(opened.message).toContain(
        "Make that account usable on Admin, Accounts & Pools and in the chat's account pool",
      );
      expect(opened.message).not.toContain("@anthropic:kept");
    }

    // Non-operator / unknown-sender start (initializeSession with forOperator omitted or false) fails closed.
    for (const forOperator of [undefined, false] as const) {
      const err = await manager
        .initializeSession({
          cfg,
          sessionKey: "agent:robin:acp:other",
          agent: "claude",
          mode: "persistent",
          cwd: playerOneWorkspaceDir("robin"),
          ...(forOperator !== undefined ? { forOperator } : {}),
        })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      const message = (err as Error).message;
      expect(message).toContain(
        "the routing entry for anthropic/claude-opus-5-5 names an account that can't be used for it now, so it was not started. Ask the operator.",
      );
      expect(message).not.toContain("@anthropic:kept");
      expect(message).not.toContain("is signed out");
      expect(message).not.toContain("Admin, Accounts");
      expect(message).not.toContain("take the account out of the entry");
    }
  });

  it("refuses an ordinary-agent row that carries acp metadata without a harness sessionTarget while leaving legacy harness-named rows untouched", async () => {
    const ordinaryKey = "agent:scout:aa:chat-1";
    const ordinaryEntry = {
      sessionId: "sess-ordinary",
      updatedAt: 1,
      acp: { agent: "claude" },
    } as SessionEntry;
    const refusedAbsent = await open(
      {
        sessionKey: ordinaryKey,
        readEntry: () => ordinaryEntry,
      },
      deps(),
    );
    expect(refusedAbsent).toMatchObject({
      kind: "refused",
      message: expect.stringContaining("without a recorded run place"),
    });

    const legacyNamed = await open(
      {
        sessionKey: "agent:codex:acp:legacy-1",
        readEntry: () => ({ sessionId: "sess-legacy", updatedAt: 1, acp: { agent: "codex" } }) as SessionEntry,
      },
      deps(),
    );
    expect(legacyNamed).toEqual({ kind: "none" });
  });
});
