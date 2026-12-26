import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recheckAuthSingleStoreEnabled } from "../../agents/auth-profiles/paths.js";
import { deleteAuthProfile } from "../../agents/auth-profiles/profiles.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { HarnessChatModels } from "../../agents/harness-chat-model/chat-models.js";
import { writeHarnessChatModel } from "../../agents/harness-chat-model/write.js";
import { setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot, type PlayerOneConfig } from "../../config/config.js";
import { clearSessionStoreCacheForTest, SessionStore } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import {
  type HarnessEndpointModels,
  holdHarnessSessionKey,
  readHarnessSessionEndpointAccess,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import { resolveSessionStorePathForAcp } from "../runtime/session-meta.js";
import type { AcpRuntime } from "../runtime/types.js";
import { AcpSessionManager } from "./manager.js";
import { DEFAULT_DEPS } from "./manager.types.js";

/**
 * The account picked for an open harness session is checked on every turn, also when the session's settings are the
 * ones its harness already has. The turns run through the session manager, on the real session store, account store and
 * removal record.
 */

vi.mock("./harness-mcp.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./harness-mcp.js")>()),
  connectHarnessSessionMcp: () => undefined,
  disconnectHarnessSessionMcp: () => undefined,
}));

const CFG: PlayerOneConfig = {
  acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
  session: { mainKey: "main" },
};
const KEY = "agent:robin:acp:picked-account";
const ACCOUNT = "anthropic:work";
const MODEL = "anthropic/claude-opus-5-5";
/** The models of the routing profile the session starts on: the second is another provider's. */
const PROFILE_CHAIN = [MODEL, "openai/gpt-5.5"];
const ENV_KEYS = [
  "PLAYER_ONE_HOME",
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_AGENT_DIR",
  "PLAYER_ONE_AUTH_SINGLE_STORE",
] as const;

const savedEnv = new Map<string, string | undefined>();
let scratch = "";

function makeRuntime() {
  const runTurn = vi.fn(async function* () {
    yield { type: "done" as const };
  });
  const setMode = vi.fn(async () => {});
  const setConfigOption = vi.fn(async (_input: { key: string; value: string }) => {});
  const endProcesses = vi.fn(async () => true);
  const close = vi.fn(async () => {});
  const runtime: AcpRuntime = {
    ensureSession: vi.fn(async (input) => ({
      sessionKey: input.sessionKey,
      backend: "arc",
      runtimeSessionName: `${input.sessionKey}:runtime`,
    })),
    runTurn,
    getCapabilities: vi.fn(async () => ({
      controls: ["session/set_mode" as const, "session/set_config_option" as const],
    })),
    setMode,
    setConfigOption,
    cancel: vi.fn(async () => {}),
    endProcesses,
    close,
    routesThroughEndpoint: () => true,
  };
  /** Everything the harness was sent so far: its prompts, its mode and its options. */
  const sent = () => ({
    prompts: runTurn.mock.calls.length,
    modes: setMode.mock.calls.length,
    options: setConfigOption.mock.calls.length,
  });
  const modelsSent = () => setConfigOption.mock.calls.filter(([input]) => input.key === "model").length;
  return { runtime, sent, modelsSent, endProcesses, close };
}

/** What the endpoint serves the session: the profile's models to move along at a limit, unless a model is picked. */
function servedModels(pinned: string | undefined): HarnessEndpointModels {
  return {
    main: "claude-opus-5-5",
    provider: "anthropic",
    served: [],
    ...(pinned ? {} : { chain: PROFILE_CHAIN }),
  };
}

async function startOnProfile() {
  const harness = makeRuntime();
  const manager = new AcpSessionManager({
    ...DEFAULT_DEPS,
    requireRuntimeBackend: () => ({ id: "arc", runtime: harness.runtime }),
    isInArc: async () => false,
    loadArcWorkerSkill: async () => undefined,
    harnessAgentRouting: async () => undefined,
    harnessSessionStart: async ({ cwd }) => ({ cwd, additionalDirectories: [], readOnly: false }),
    harnessEndpoint: {
      routingAccount: async () => "routes",
      wasRouted: async () => true,
      servedModels: async ({ pinned }) => servedModels(pinned),
      ensureKey: async ({ sessionKey, harness: name, models }) => {
        holdHarnessSessionKey({
          keyId: "key-1",
          sessionKey,
          harness: name,
          access: { token: "fixture", endpoints: {}, ...(models ? { models } : {}) }, // secret-scan-ok: a fixture
        });
        return true;
      },
      endKey: async () => {},
    },
  });
  await manager.initializeSession({ cfg: CFG, sessionKey: KEY, agent: "claude", mode: "persistent" });
  const turn = async (text: string) =>
    await manager.runTurn({ cfg: CFG, sessionKey: KEY, text, mode: "prompt", requestId: `r-${text}` });
  return { ...harness, turn };
}

/** Picks a model of the chat's own list, by the write every model change of a harness chat goes through. */
async function pick(ref: string): Promise<void> {
  const models: HarnessChatModels = { agentId: "robin", harness: "claude", models: [ref], source: "agent" };
  const { storePath } = resolveSessionStorePathForAcp({ sessionKey: KEY, cfg: CFG });
  await SessionStore.mutate(storePath, KEY, (current) => {
    if (!current) {
      return undefined;
    }
    const next = structuredClone(current);
    expect(writeHarnessChatModel({ next, models, model: ref })).toMatchObject({ kind: "applied", ref });
    return next;
  });
}

async function removeAccount(): Promise<void> {
  expect(await deleteAuthProfile({ profileId: ACCOUNT })).toMatchObject({ status: "deleted" });
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "acp-picked-account-"));
  const stateDir = path.join(scratch, "state");
  const agentDir = path.join(stateDir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_AGENT_DIR = agentDir;
  process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "1";
  recheckAuthSingleStoreEnabled();
  closePlayerOneDb();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(path.join(stateDir, "sessions.sqlite"));
  setRoutingDbPathForTests(path.join(stateDir, "routing.db"));
  resetHarnessSessionKeysForTests();
  setRuntimeConfigSnapshot(CFG);
  clearRuntimeAuthProfileStoreSnapshots();
  saveAuthProfileStore({
    version: 1,
    profiles: { [ACCOUNT]: { type: "api_key", provider: "anthropic", key: "fixture" } }, // secret-scan-ok: a fixture
  });
});

afterEach(() => {
  clearRuntimeConfigSnapshot();
  resetHarnessSessionKeysForTests();
  clearSessionStoreCacheForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  for (const [key, value] of savedEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  recheckAuthSingleStoreEnabled();
  clearRuntimeAuthProfileStoreSnapshots();
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("the picked account of an open harness session", () => {
  it("is checked on a turn with unchanged settings: once removed, the turn is refused and nothing is sent", async () => {
    const { turn, sent, modelsSent } = await startOnProfile();
    await turn("on the profile");
    await pick(`${MODEL}@${ACCOUNT}`);
    await turn("on the picked account");
    expect(modelsSent()).toBe(1);
    // The session still holds the models it started on, another provider's among them.
    expect(readHarnessSessionEndpointAccess(KEY)?.models?.chain).toEqual(PROFILE_CHAIN);

    await removeAccount();
    const before = sent();
    await expect(turn("after the removal")).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
      message: `robin's chosen model ${MODEL} is on removed Claude: change it on the agent's page.`,
    });
    expect(sent()).toEqual(before);
  });

  it("keeps the session once its account is removed: its process ends, and it goes on with the next pick", async () => {
    const { turn, sent, endProcesses, close } = await startOnProfile();
    await pick(`${MODEL}@${ACCOUNT}`);
    await turn("on the picked account");
    await removeAccount();
    await expect(turn("after the removal")).rejects.toMatchObject({ code: "ACP_BACKEND_UNSUPPORTED_CONTROL" });
    expect(endProcesses).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();

    await pick(MODEL);
    const before = sent();
    await turn("on another pick");
    expect(sent().prompts).toBe(before.prompts + 1);
    expect(close).not.toHaveBeenCalled();
  });

  it("runs the turn while the account is there, and sends unchanged settings only once", async () => {
    const { turn, sent, modelsSent } = await startOnProfile();
    await turn("on the profile");
    await pick(`${MODEL}@${ACCOUNT}`);
    await turn("on the picked account");
    expect(modelsSent()).toBe(1);

    const before = sent();
    await turn("again");
    expect(sent()).toEqual({ ...before, prompts: before.prompts + 1 });
  });

  it("is not asked for in a chat that picked a model alone: a removal changes nothing there", async () => {
    const { turn, sent, modelsSent } = await startOnProfile();
    await pick(MODEL);
    await turn("on the picked model");
    expect(modelsSent()).toBe(1);

    await removeAccount();
    const before = sent();
    await turn("after the removal");
    expect(sent()).toEqual({ ...before, prompts: before.prompts + 1 });
  });
});
