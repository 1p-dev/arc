import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import {
  GOOGLE_ANTIGRAVITY_PROVIDER,
  machineSignInProfileId,
  machineSignInTargetOfProfile,
} from "../../canon/machine-sign-in.js";
import { clearConfigCache } from "../../config/config.js";
import { resolveStorePath } from "../../config/sessions.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { homeOfSignInStore, signInHomeStore } from "../../gateway/harness-pool/sign-in-home-store.js";
import { changeMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { readStoredSessionTarget, writeSessionTarget } from "../../sessions/session-target-store.js";
import { createSessionTarget, parseSessionTarget } from "../../sessions/session-target.js";
import { setAgentHarness } from "../agent-harness/store.js";
import { accountAgentUse, setAccountAgentUse } from "../auth-profiles/agent-use.js";
import { recheckAuthSingleStoreEnabled } from "../auth-profiles/paths.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStore,
  saveAuthProfileStore,
} from "../auth-profiles/store.js";
import { recordMachineSignIn } from "../harnesses/machine-sign-in-account.js";
import { readHarnessAgentUseFacts } from "./agent-use-facts.runtime.js";
import { harnessAgentUseRefusal, isPersonsOwnChatTurn } from "./agent-use.js";
import { harnessTargetRefusal } from "./drive.js";
import { harnessTeammateStartRefusal } from "./start.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([googleAntigravityPlugin]);

const COMPUTER_NAME = "workstation-1";
const COMPUTER_NODE_ID = "node-workstation-1";
const NOW = Date.parse("2026-12-19T12:00:00.000Z");

describe("fixed machine sign-ins: account mapping, distinct homes, and agent-use switch enforcement", () => {
  let stateDir: string;
  let storePath: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;
  let prevSingleStore: string | undefined;

  beforeEach(async () => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    prevSingleStore = process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    stateDir = mkdtempSync(join(tmpdir(), "fixed-sign-in-agent-use-"));
    const configPath = join(stateDir, "1p.json");
    writeFileSync(configPath, "{}", "utf8");
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    process.env.PLAYER_ONE_AUTH_SINGLE_STORE = "0";
    clearConfigCache();
    storePath = resolveStorePath(undefined, { agentId: "ordinary-worker" });
    mkdirSync(dirname(storePath), { recursive: true });
    recheckAuthSingleStoreEnabled();
    clearRuntimeAuthProfileStoreSnapshots();
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
    setSessionsDbPathForTests(join(stateDir, "sessions.db"));

    await changeMachine(COMPUTER_NAME, () => ({
      write: {
        name: COMPUTER_NAME,
        kind: "sidekick",
        nodeId: COMPUTER_NODE_ID,
        setup: [],
        notes: "",
        provenance: {
          createdBy: "operator",
          createdAt: NOW,
          updatedBy: "operator",
          updatedAt: NOW,
        },
      },
      result: undefined,
    }));
  });

  afterEach(() => {
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    clearRuntimeAuthProfileStoreSnapshots();
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.PLAYER_ONE_CONFIG_PATH;
    } else {
      process.env.PLAYER_ONE_CONFIG_PATH = prevConfigPath;
    }
    clearConfigCache();
    if (prevSingleStore === undefined) {
      delete process.env.PLAYER_ONE_AUTH_SINGLE_STORE;
    } else {
      process.env.PLAYER_ONE_AUTH_SINGLE_STORE = prevSingleStore;
    }
    recheckAuthSingleStoreEnabled();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("maps each SessionTarget signIn reference to exactly one canonical stored account id and rejects mismatches", () => {
    const defaultHomeTarget = createSessionTarget({
      sessionKey: "agent:coder-default:acp:run-1",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: COMPUTER_NAME, nodeId: COMPUTER_NODE_ID },
      signIn: {},
      recordedAt: NOW,
    });
    const homeAlphaTarget = createSessionTarget({
      sessionKey: "agent:coder-alpha:acp:run-2",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: COMPUTER_NAME, nodeId: COMPUTER_NODE_ID },
      signIn: { home: "home-alpha" },
      recordedAt: NOW,
    });
    const homeBetaTarget = createSessionTarget({
      sessionKey: "agent:coder-beta:acp:run-3",
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: COMPUTER_NAME, nodeId: COMPUTER_NODE_ID },
      signIn: { home: "home-beta" },
      recordedAt: NOW,
    });

    expect(defaultHomeTarget.ok && homeAlphaTarget.ok && homeBetaTarget.ok).toBe(true);
    if (!defaultHomeTarget.ok || !homeAlphaTarget.ok || !homeBetaTarget.ok) {
      return;
    }
    expect(defaultHomeTarget.target.kind).toBe("harness");
    expect(homeAlphaTarget.target.kind).toBe("harness");
    expect(homeBetaTarget.target.kind).toBe("harness");
    if (
      defaultHomeTarget.target.kind !== "harness" ||
      homeAlphaTarget.target.kind !== "harness" ||
      homeBetaTarget.target.kind !== "harness"
    ) {
      return;
    }

    const defaultId = defaultHomeTarget.target.signIn?.profileId;
    const alphaId = homeAlphaTarget.target.signIn?.profileId;
    const betaId = homeBetaTarget.target.signIn?.profileId;

    expect(defaultId).toBe(machineSignInProfileId(COMPUTER_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER));
    expect(alphaId).toBe(machineSignInProfileId(COMPUTER_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-alpha"));
    expect(betaId).toBe(machineSignInProfileId(COMPUTER_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-beta"));
    expect(new Set([defaultId, alphaId, betaId]).size).toBe(3);

    expect(machineSignInTargetOfProfile(defaultId ?? "", GOOGLE_ANTIGRAVITY_PROVIDER)).toEqual({
      nodeId: COMPUTER_NODE_ID,
    });
    expect(machineSignInTargetOfProfile(alphaId ?? "", GOOGLE_ANTIGRAVITY_PROVIDER)).toEqual({
      nodeId: COMPUTER_NODE_ID,
      home: "home-alpha",
    });
    expect(machineSignInTargetOfProfile(betaId ?? "", GOOGLE_ANTIGRAVITY_PROVIDER)).toEqual({
      nodeId: COMPUTER_NODE_ID,
      home: "home-beta",
    });

    // Distinct sign-in home stores on the same computer round-trip cleanly.
    expect(signInHomeStore("home-alpha").storeId).toBe("home:home-alpha");
    expect(signInHomeStore("home-beta").storeId).toBe("home:home-beta");
    expect(homeOfSignInStore(signInHomeStore("home-alpha").storeId)).toBe("home-alpha");
    expect(homeOfSignInStore(signInHomeStore("home-beta").storeId)).toBe("home-beta");

    // Rejects mismatched nodeId, mismatched home, and routed :via: virtual account ids.
    expect(
      parseSessionTarget({
        ...homeAlphaTarget.target,
        signIn: {
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          home: "home-alpha",
          profileId: machineSignInProfileId(COMPUTER_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-beta"),
        },
      }),
    ).toMatchObject({ ok: false, code: "sign_in_conflict" });

    expect(
      parseSessionTarget({
        ...homeAlphaTarget.target,
        signIn: {
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          home: "home-alpha",
          profileId: machineSignInProfileId("node-other-pc", GOOGLE_ANTIGRAVITY_PROVIDER, "home-alpha"),
        },
      }),
    ).toMatchObject({ ok: false, code: "sign_in_conflict" });

    expect(
      parseSessionTarget({
        ...homeAlphaTarget.target,
        signIn: {
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          profileId: `${GOOGLE_ANTIGRAVITY_PROVIDER}:via:router:a1`,
        },
      }),
    ).toMatchObject({ ok: false, code: "invalid_sign_in" });
  });

  it("keeps a second sign-in home on the same computer as a separate stored account with independent agent-use enforcement", async () => {
    await recordMachineSignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: COMPUTER_NODE_ID,
      home: "home-alpha",
      computerName: COMPUTER_NAME,
      now: NOW,
      change: { kind: "told", status: "signed-in", email: "alpha@example.com" },
    });
    await recordMachineSignIn({
      provider: GOOGLE_ANTIGRAVITY_PROVIDER,
      nodeId: COMPUTER_NODE_ID,
      home: "home-beta",
      computerName: COMPUTER_NAME,
      now: NOW,
      change: { kind: "told", status: "signed-in", email: "beta@example.com" },
    });

    const alphaId = machineSignInProfileId(COMPUTER_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-alpha");
    const betaId = machineSignInProfileId(COMPUTER_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER, "home-beta");

    expect(await setAccountAgentUse({ profileId: alphaId, allowed: false, by: "operator", now: NOW })).toMatchObject({
      ok: true,
      setting: { allowed: false },
    });
    expect(await setAccountAgentUse({ profileId: betaId, allowed: true, by: "operator", now: NOW })).toMatchObject({
      ok: true,
      setting: { allowed: true },
    });

    clearRuntimeAuthProfileStoreSnapshots();
    const store = loadAuthProfileStore();
    expect(accountAgentUse(store, alphaId)?.allowed).toBe(false);
    expect(accountAgentUse(store, betaId)?.allowed).toBe(true);

    await setAgentHarness({
      agentId: "coder-alpha",
      harness: "antigravity",
      machine: COMPUTER_NAME,
      reach: "computer",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
      signInHome: "home-alpha",
    });
    await setAgentHarness({
      agentId: "coder-beta",
      harness: "antigravity",
      machine: COMPUTER_NAME,
      reach: "computer",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
      signInHome: "home-beta",
    });

    // Real facts resolver distinguishes the two homes on the same computer.
    expect(await readHarnessAgentUseFacts("coder-alpha")).toMatchObject({
      kind: "fixed",
      computer: COMPUTER_NAME,
      home: "home-alpha",
      allowed: false,
    });
    expect(await readHarnessAgentUseFacts("coder-beta")).toMatchObject({
      kind: "fixed",
      computer: COMPUTER_NAME,
      home: "home-beta",
      allowed: true,
    });

    // Non-person turns (passed-on, teammate start, teammate send) are refused for home-alpha and allowed for home-beta.
    const passedOnOrigin = { origin: "operator" as const, passedOn: true };
    const alphaRefusal = await harnessAgentUseRefusal({ agentId: "coder-alpha", origin: passedOnOrigin });
    const betaRefusal = await harnessAgentUseRefusal({ agentId: "coder-beta", origin: passedOnOrigin });
    expect(alphaRefusal).toContain("Let my agents use it");
    expect(alphaRefusal).toContain("~/home-alpha");
    expect(betaRefusal).toBeUndefined();

    const startAlpha = await harnessTeammateStartRefusal(
      { starterKey: "agent:lead:main", runId: undefined, cfg: {}, agentId: "coder-alpha" },
      { drives: () => true, mayStartHarness: async () => true },
    );
    const startBeta = await harnessTeammateStartRefusal(
      { starterKey: "agent:lead:main", runId: undefined, cfg: {}, agentId: "coder-beta" },
      { drives: () => true, mayStartHarness: async () => true },
    );
    expect(startAlpha).toMatchObject({ status: "forbidden" });
    expect(startAlpha?.error).toContain("~/home-alpha");
    expect(startBeta).toBeNull();

    const sendAlpha = await harnessTargetRefusal(
      {
        cfg: {},
        targetSessionKey: "agent:coder-alpha:acp:run-2",
        sender: { sessionKey: "agent:lead:main", sandboxed: false, origin: { origin: "operator", passedOn: false } },
      },
      { readTarget: () => ({ origin: "operator" }) },
    );
    const sendBeta = await harnessTargetRefusal(
      {
        cfg: {},
        targetSessionKey: "agent:coder-beta:acp:run-3",
        sender: { sessionKey: "agent:lead:main", sandboxed: false, origin: { origin: "operator", passedOn: false } },
      },
      { readTarget: () => ({ origin: "operator" }) },
    );
    expect(sendAlpha).toContain("Let my agents use it");
    expect(sendAlpha).toContain("~/home-alpha");
    expect(sendBeta).toBeUndefined();

    // Person's own direct chat is allowed even when "Let my agents use it" is off.
    const ownChatOrigin = { origin: "operator" as const, passedOn: false };
    expect(isPersonsOwnChatTurn(ownChatOrigin)).toBe(true);
    expect(await harnessAgentUseRefusal({ agentId: "coder-alpha", origin: ownChatOrigin })).toBeUndefined();

    // Scheduled job / system entry turns are NOT a person's own chat and are refused while switch is off.
    expect(
      await harnessAgentUseRefusal({
        agentId: "coder-alpha",
        origin: { origin: "operator", passedOn: false, scheduledJobs: ["job-1"] },
      }),
    ).toContain("Let my agents use it");
    expect(
      await harnessAgentUseRefusal({
        agentId: "coder-alpha",
        origin: ownChatOrigin,
        inputProvenance: { kind: "internal_system" },
      }),
    ).toContain("Let my agents use it");
  });

  it("fails closed when the fixed sign-in account is missing from the store", async () => {
    // Only the default home is stored and switched on; home-missing is absent.
    const defaultId = machineSignInProfileId(COMPUTER_NODE_ID, GOOGLE_ANTIGRAVITY_PROVIDER);
    saveAuthProfileStore({
      version: 1,
      profiles: {
        [defaultId]: {
          type: "machine",
          provider: GOOGLE_ANTIGRAVITY_PROVIDER,
          nodeId: COMPUTER_NODE_ID,
          status: "signed-in",
          statusAt: NOW,
        },
      },
      agentUse: {
        [defaultId]: { allowed: true, by: "operator", at: "2026-12-19T00:00:00.000Z" },
      },
    });
    clearRuntimeAuthProfileStoreSnapshots();

    await setAgentHarness({
      agentId: "coder-missing-home",
      harness: "antigravity",
      machine: COMPUTER_NAME,
      reach: "computer",
      readOnly: false,
      model: null,
      models: [],
      effort: null,
      mcpServers: [],
      routingProfile: null,
      modelSetBy: null,
      signInHome: "home-missing",
    });

    expect(await readHarnessAgentUseFacts("coder-missing-home")).toMatchObject({
      kind: "fixed",
      computer: COMPUTER_NAME,
      home: "home-missing",
      allowed: false,
    });
    expect(
      await harnessAgentUseRefusal({
        agentId: "coder-missing-home",
        origin: { origin: "operator", passedOn: true },
      }),
    ).toContain("~/home-missing");
  });

  it("agent-use check reads the agent's own setup rather than a session's stored SessionTarget (pins today's behaviour; a known gap to be closed)", async () => {
    // Pins today's behaviour; a known gap to be closed: the agent-use check reads the agent's own setup and ignores a session's stored fixed sign-in target.
    const mixedSessionKey = "agent:ordinary-worker:acp:mixed-1";
    await SessionStore.upsert(storePath, mixedSessionKey, {
      sessionId: "sid-mixed-1",
      updatedAt: NOW,
    });
    const createdTarget = createSessionTarget({
      sessionKey: mixedSessionKey,
      kind: "harness",
      harness: "antigravity",
      place: { kind: "sidekick", name: COMPUTER_NAME, nodeId: COMPUTER_NODE_ID },
      signIn: { home: "home-missing" },
      recordedAt: NOW,
    });
    expect(createdTarget.ok).toBe(true);
    if (!createdTarget.ok) {
      return;
    }
    const write = await writeSessionTarget({
      sessionKey: mixedSessionKey,
      expectedSessionId: "sid-mixed-1",
      target: createdTarget.target,
      storePath,
    });
    expect(write.ok).toBe(true);
    expect(readStoredSessionTarget({ sessionKey: mixedSessionKey, storePath }).status).toBe("valid");
    expect(await readHarnessAgentUseFacts("ordinary-worker")).toEqual({ kind: "untouched" });
    expect(
      await harnessAgentUseRefusal({
        sessionKey: mixedSessionKey,
        origin: { origin: "operator", passedOn: true },
      }),
    ).toBeUndefined();
  });
});
