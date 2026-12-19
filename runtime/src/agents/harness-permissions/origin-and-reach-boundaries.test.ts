import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions/session-store.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { changeMachine, readMachine } from "../../machines/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { resolveEntryOrigin, type TurnOrigin, turnIsInside } from "../../sessions/message-origin.js";
import { readStoredSessionTarget, writeSessionTarget } from "../../sessions/session-target-store.js";
import { createSessionTarget } from "../../sessions/session-target.js";
import { type AgentHarnessRow, getAgentHarness, setAgentHarness } from "../agent-harness/store.js";
import { planHarnessUpdate, updateHarnessAgent } from "../agent-harness/update.js";
import { toolCallConfirmOf } from "../confirm/call.js";
import {
  invalidateAgentLocalResourcePrincipalCache,
  resolveAgentLocalResourcePrincipal,
} from "../policy/local-resource-principal.js";
import {
  insideSessionMayDrive,
  insideTurnDrives,
  resolveOperatorDeviceDenial,
} from "../tools/policy/operator-devices.js";
import { harnessTargetRefusal, harnessTurnOutsideRefusal } from "./drive.js";
import { harnessScopeVerdict, harnessSettingRefusal } from "./settings.js";
import { harnessCreatorRefusal, harnessSpawnRequesterRefusal, harnessTeammateStartRefusal } from "./start.js";

const NOW = Date.parse("2026-12-19T12:00:00.000Z");
const COMPUTER_NAME = "workstation-1";
const COMPUTER_NODE_ID = "node-workstation-1";

function baseHarnessRow(overrides: Partial<AgentHarnessRow> = {}): AgentHarnessRow {
  return {
    agentId: "builder",
    harness: "claude",
    machine: COMPUTER_NAME,
    reach: "folder",
    readOnly: false,
    model: null,
    models: [],
    effort: null,
    mcpServers: [],
    routingProfile: null,
    modelSetBy: null,
    signInHome: null,
    ...overrides,
  };
}

describe("origin and reach boundaries: outside callers refused regardless of SessionTarget, and agents cannot silently widen reach", () => {
  let stateDir: string;
  let storePath: string;
  let prevStateDir: string | undefined;
  let prevConfigPath: string | undefined;
  let cfg: PlayerOneConfig;

  beforeEach(async () => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    prevConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    stateDir = mkdtempSync(join(tmpdir(), "origin-reach-boundaries-"));
    storePath = join(stateDir, "sessions.json");
    const configPath = join(stateDir, "1p.json");
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;

    cfg = {
      agents: {
        list: [{ id: "local-worker" }, { id: "builder" }, { id: "visitor-bot", sandbox: { mode: "all" } }],
      },
    };
    writeFileSync(configPath, JSON.stringify(cfg), "utf8");
    invalidateAgentLocalResourcePrincipalCache();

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
    await changeMachine("workstation-2", () => ({
      write: {
        name: "workstation-2",
        kind: "sidekick",
        nodeId: "node-workstation-2",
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
    invalidateAgentLocalResourcePrincipalCache();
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
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("refuses channel contact, other instance, API key, and sandboxed callers for harness and paired-computer reach regardless of stored SessionTarget", async () => {
    // Verify real principal resolution from the on-disk 1p.json fixture.
    expect(resolveAgentLocalResourcePrincipal("local-worker")).toBe("local");
    expect(resolveAgentLocalResourcePrincipal("visitor-bot")).toBe("sandboxed");

    // Seed four real session rows with absent, native, gateway-harness, and fixed-sign-in-harness SessionTargets.
    const sessions = [
      { key: "agent:builder:aa:target-absent", sessionId: "sid-absent", target: undefined },
      {
        key: "agent:builder:aa:target-native",
        sessionId: "sid-native",
        target: createSessionTarget({ sessionKey: "agent:builder:aa:target-native", kind: "native", recordedAt: NOW }),
      },
      {
        key: "agent:builder:acp:target-claude",
        sessionId: "sid-claude",
        target: createSessionTarget({
          sessionKey: "agent:builder:acp:target-claude",
          kind: "harness",
          harness: "claude",
          place: { kind: "gateway" },
          recordedAt: NOW,
        }),
      },
      {
        key: "agent:builder:acp:target-antigravity",
        sessionId: "sid-antigravity",
        target: createSessionTarget({
          sessionKey: "agent:builder:acp:target-antigravity",
          kind: "harness",
          harness: "antigravity",
          place: { kind: "sidekick", name: COMPUTER_NAME, nodeId: COMPUTER_NODE_ID },
          signIn: { home: "home-alpha" },
          recordedAt: NOW,
        }),
      },
    ];

    for (const s of sessions) {
      await SessionStore.upsert(storePath, s.key, { sessionId: s.sessionId, updatedAt: NOW });
      if (s.target) {
        expect(s.target.ok).toBe(true);
        if (s.target.ok) {
          const write = await writeSessionTarget({
            sessionKey: s.key,
            expectedSessionId: s.sessionId,
            target: s.target.target,
            storePath,
          });
          expect(write.ok).toBe(true);
        }
      }
    }
    expect(readStoredSessionTarget({ sessionKey: sessions[0].key, storePath }).status).toBe("absent");
    expect(readStoredSessionTarget({ sessionKey: sessions[1].key, storePath }).status).toBe("valid");
    expect(readStoredSessionTarget({ sessionKey: sessions[2].key, storePath }).status).toBe("valid");
    expect(readStoredSessionTarget({ sessionKey: sessions[3].key, storePath }).status).toBe("valid");

    // Derive real outside origins through resolveEntryOrigin.
    const directContactOrigin: TurnOrigin = {
      origin: resolveEntryOrigin({ externalChannel: true, chatType: "direct" }),
      passedOn: false,
    };
    const groupContactOrigin: TurnOrigin = {
      origin: resolveEntryOrigin({ externalChannel: true, chatType: "group" }),
      passedOn: false,
    };
    const phoneOrigin: TurnOrigin = {
      origin: resolveEntryOrigin({ telephonyTurn: true, senderIsOwner: true, ownerAuthoritySource: "owner" }),
      passedOn: false,
    };
    const otherInstanceOrigin: TurnOrigin = {
      origin: resolveEntryOrigin({ provenanceKind: "remote_peer" }),
      passedOn: false,
    };
    const apiKeyOrigin: TurnOrigin = {
      origin: resolveEntryOrigin({ httpApi: true }),
      passedOn: false,
    };
    const operatorInsideOrigin: TurnOrigin = {
      origin: resolveEntryOrigin({ senderIsOwner: true, ownerAuthoritySource: "dashboard" }),
      passedOn: false,
    };

    expect(directContactOrigin.origin).toBe("direct");
    expect(groupContactOrigin.origin).toBe("group");
    expect(phoneOrigin.origin).toBe("phone");
    expect(otherInstanceOrigin.origin).toBe("remote");
    expect(apiKeyOrigin.origin).toBe("api");
    expect(operatorInsideOrigin.origin).toBe("operator");

    // Positive control: local inside operator turn is allowed paired-computer reach and harness starts/delivery.
    const insideKey = "agent:local-worker:main";
    expect(turnIsInside(operatorInsideOrigin)).toBe(true);
    expect(insideTurnDrives({ sessionKey: insideKey, turn: operatorInsideOrigin })).toBe(true);
    expect(
      resolveOperatorDeviceDenial({ sessionKey: insideKey, origin: operatorInsideOrigin, turnAct: true }),
    ).toBeUndefined();
    expect(harnessTurnOutsideRefusal("agent:builder:acp:target-claude", operatorInsideOrigin)).toBeUndefined();
    expect(
      await harnessTeammateStartRefusal(
        { starterKey: insideKey, runId: undefined, cfg },
        {
          drives: () => insideTurnDrives({ sessionKey: insideKey, turn: operatorInsideOrigin }),
          mayStartHarness: async () => true,
        },
      ),
    ).toBeNull();

    // Outside-origin callers (channel contacts, phone, other instance, API key) are refused everywhere.
    const outsideCallers = [
      {
        label: "direct channel contact",
        sessionKey: insideKey,
        origin: directContactOrigin,
        expectedDenial: "channel-stranger",
      },
      {
        label: "group channel contact",
        sessionKey: insideKey,
        origin: groupContactOrigin,
        expectedDenial: "channel-stranger",
      },
      { label: "phone call", sessionKey: insideKey, origin: phoneOrigin, expectedDenial: "phone-caller" },
      {
        label: "other instance (A2A)",
        sessionKey: insideKey,
        origin: otherInstanceOrigin,
        expectedDenial: "hosted-chat",
      },
      { label: "API key", sessionKey: insideKey, origin: apiKeyOrigin, expectedDenial: "outside-entry" },
      {
        label: "unstamped turn",
        sessionKey: insideKey,
        origin: { passedOn: true } as TurnOrigin,
        expectedDenial: "passed-on",
      },
    ] as const;

    for (const caller of outsideCallers) {
      expect(turnIsInside(caller.origin)).toBe(false);
      expect(insideTurnDrives({ sessionKey: caller.sessionKey, turn: caller.origin })).toBe(false);
      expect(resolveOperatorDeviceDenial({ sessionKey: caller.sessionKey, origin: caller.origin, turnAct: true })).toBe(
        caller.expectedDenial,
      );

      // Delivery refusal holds for every stored SessionTarget shape (absent, native, claude, antigravity).
      for (const s of sessions) {
        expect(harnessTurnOutsideRefusal(s.key, caller.origin)).toBeDefined();
      }

      // Teammate start refusal.
      const startRefusal = await harnessTeammateStartRefusal(
        { starterKey: caller.sessionKey, runId: undefined, cfg },
        {
          drives: () => insideTurnDrives({ sessionKey: caller.sessionKey, turn: caller.origin }),
          mayStartHarness: async () => true,
        },
      );
      expect(startRefusal).toMatchObject({ status: "forbidden" });

      // Teammate send refusal to both gateway-harness and fixed-sign-in-harness targets.
      for (const targetKey of ["agent:builder:acp:target-claude", "agent:builder:acp:target-antigravity"]) {
        const sendRefusal = await harnessTargetRefusal(
          {
            cfg,
            targetSessionKey: targetKey,
            sender: { sessionKey: caller.sessionKey, sandboxed: false, origin: caller.origin },
          },
          { readTarget: () => ({ origin: "operator" }) },
        );
        expect(sendRefusal).toBeDefined();
      }
    }

    // Sandboxed agent is refused paired-computer reach, harness spawn, harness start, and harness messaging
    // even when handed an operator-origin turn.
    const sandboxedKey = "agent:visitor-bot:main";
    expect(insideSessionMayDrive(sandboxedKey)).toBe(false);
    expect(insideTurnDrives({ sessionKey: sandboxedKey, turn: operatorInsideOrigin })).toBe(false);
    expect(resolveOperatorDeviceDenial({ sessionKey: sandboxedKey, origin: operatorInsideOrigin, turnAct: true })).toBe(
      "not-local-agent",
    );
    expect(harnessSpawnRequesterRefusal({ cfg, requesterSessionKey: sandboxedKey })).toContain("sandboxed");
    expect(
      await harnessTeammateStartRefusal(
        { starterKey: sandboxedKey, runId: undefined, cfg },
        {
          drives: () => insideTurnDrives({ sessionKey: sandboxedKey, turn: operatorInsideOrigin }),
          mayStartHarness: async () => true,
        },
      ),
    ).toMatchObject({ status: "forbidden" });
    for (const targetKey of ["agent:builder:acp:target-claude", "agent:builder:acp:target-antigravity"]) {
      expect(
        await harnessTargetRefusal(
          {
            cfg,
            targetSessionKey: targetKey,
            sender: { sessionKey: sandboxedKey, sandboxed: false, origin: operatorInsideOrigin },
          },
          { readTarget: () => ({ origin: "operator" }) },
        ),
      ).toContain("sandboxed");
    }
  });

  it("refuses non-confirming agent widening of machine, signInHome, paired-computer reach, and read-only, while allowing narrowing", () => {
    const plainAgent = { kind: "agent" as const };
    const currentFolderOnPc = baseHarnessRow({ machine: COMPUTER_NAME, reach: "folder", readOnly: false });
    const currentReadOnlyOnPc = baseHarnessRow({ machine: COMPUTER_NAME, reach: "folder", readOnly: true });
    const currentAnythingOnPc = baseHarnessRow({ machine: COMPUTER_NAME, reach: "computer", readOnly: false });

    // Direct permission checks refuse widening.
    expect(
      harnessSettingRefusal(plainAgent, { field: "machine", before: COMPUTER_NAME, after: "workstation-2" }),
    ).toMatchObject({ ok: false, error: "harness_machine_operator" });
    expect(
      harnessSettingRefusal(plainAgent, { field: "signInHome", before: "home-alpha", after: "home-beta" }),
    ).toMatchObject({ ok: false, error: "harness_sign_in_home_operator" });
    expect(
      harnessScopeVerdict(plainAgent, { machine: COMPUTER_NAME, before: "folder", after: "anything" }),
    ).toMatchObject({ verdict: "refuse", error: "harness_reach_operator" });
    expect(
      harnessScopeVerdict(plainAgent, { machine: COMPUTER_NAME, before: "nothing", after: "folder" }),
    ).toMatchObject({ verdict: "refuse", error: "harness_read_only_operator" });
    expect(
      harnessScopeVerdict(plainAgent, { machine: COMPUTER_NAME, before: "nothing", after: "anything" }),
    ).toMatchObject({ verdict: "refuse", error: "harness_read_only_operator" });

    // Narrowing is allowed.
    expect(harnessScopeVerdict(plainAgent, { machine: COMPUTER_NAME, before: "anything", after: "folder" })).toEqual({
      verdict: "allow",
    });
    expect(harnessScopeVerdict(plainAgent, { machine: COMPUTER_NAME, before: "folder", after: "nothing" })).toEqual({
      verdict: "allow",
    });

    // End-to-end planHarnessUpdate enforces the same refusals with the real machine store.
    const ctx = { editor: plainAgent, mcpServers: {}, readMachine };
    expect(planHarnessUpdate(currentFolderOnPc, { machine: "workstation-2" }, ctx)).toMatchObject({
      ok: false,
      error: "harness_machine_operator",
    });
    expect(planHarnessUpdate(currentFolderOnPc, { mayChange: "anything" }, ctx)).toMatchObject({
      ok: false,
      error: "harness_reach_operator",
    });
    expect(planHarnessUpdate(currentReadOnlyOnPc, { mayChange: "folder" }, ctx)).toMatchObject({
      ok: false,
      error: "harness_read_only_operator",
    });
    expect(planHarnessUpdate(currentReadOnlyOnPc, { readOnly: false }, ctx)).toMatchObject({
      ok: false,
      error: "harness_read_only_operator",
    });
    expect(planHarnessUpdate(currentAnythingOnPc, { mayChange: "nothing" }, ctx)).toMatchObject({
      ok: true,
      row: { readOnly: true, reach: "folder" },
    });
  });

  it("refuses a coding harness session, a sandboxed agent, and an outside-origin caller from widening its own row in 1p.db", async () => {
    const initial = baseHarnessRow({
      agentId: "builder",
      machine: COMPUTER_NAME,
      reach: "folder",
      readOnly: true,
    });
    await setAgentHarness(initial);

    const makeDeps = (drivesFn: (sessionKey: string) => boolean) => ({
      drives: (sessionKey: string) => drivesFn(sessionKey),
      mayStartHarness: async () => true,
      isSessionSandboxed: (sessionKey: string) =>
        resolveAgentLocalResourcePrincipal(sessionKey.split(":")[1]) === "sandboxed",
      config: () => cfg,
      readMachine,
      getHarness: getAgentHarness,
      setHarness: setAgentHarness,
      announce: () => {},
      endSessions: async () => 0,
    });

    const operatorOrigin: TurnOrigin = { origin: "operator", passedOn: false };

    // 1. A coding harness session trying to widen its own settings is refused even with a confirm handle.
    const harnessOwnSession = "agent:builder:acp:self-1";
    expect(insideSessionMayDrive(harnessOwnSession)).toBe(false);
    const harnessSelfAttempt = await updateHarnessAgent(
      {
        agentId: "builder",
        patch: { mayChange: "anything", machine: "workstation-2" },
        editor: {
          kind: "agent",
          sessionKey: harnessOwnSession,
          confirm: { ...toolCallConfirmOf("harness_agent_update", { agentId: "builder" }), items: [] },
        },
      },
      makeDeps((key) => insideTurnDrives({ sessionKey: key, turn: operatorOrigin })),
    );
    expect(harnessSelfAttempt).toMatchObject({ ok: false, error: "harness_creator_forbidden" });

    // 2. A sandboxed agent is refused by harnessCreatorRefusal.
    const sandboxAttempt = await harnessCreatorRefusal(
      { kind: "agent", sessionKey: "agent:visitor-bot:main" },
      makeDeps((key) => insideTurnDrives({ sessionKey: key, turn: operatorOrigin })),
      { what: "change", done: "Nothing was changed." },
    );
    expect(sandboxAttempt).toMatchObject({ ok: false, error: "harness_creator_forbidden" });

    // 3. An outside-origin caller (API key) is refused by updateHarnessAgent.
    const apiOrigin: TurnOrigin = { origin: "api", passedOn: false };
    const outsideAttempt = await updateHarnessAgent(
      {
        agentId: "builder",
        patch: { mayChange: "folder" },
        editor: { kind: "agent", sessionKey: "agent:local-worker:main" },
      },
      makeDeps((key) => insideTurnDrives({ sessionKey: key, turn: apiOrigin })),
    );
    expect(outsideAttempt).toMatchObject({ ok: false, error: "harness_creator_forbidden" });

    // 4. Document today's boundary for a non-ACP inside agent WITH a confirm handle (as harness_agent_update passes):
    // widening machine/readOnly/reach is blocked unconfirmed with `confirm_required` and leaves 1p.db untouched.
    const unconfirmedInsideAttempt = await updateHarnessAgent(
      {
        agentId: "builder",
        patch: { mayChange: "anything", machine: "workstation-2" },
        editor: {
          kind: "agent",
          sessionKey: "agent:local-worker:main",
          runId: "run-confirm-check",
          confirm: {
            ...toolCallConfirmOf("harness_agent_update", {
              agentId: "builder",
              harness: { mayChange: "anything", machine: "workstation-2" },
            }),
            items: [],
          },
        },
      },
      makeDeps((key) => insideTurnDrives({ sessionKey: key, turn: operatorOrigin })),
    );
    expect(unconfirmedInsideAttempt).toMatchObject({ ok: false, error: "confirm_required" });

    // Real 1p.db row was never modified by any of the refused/unconfirmed attempts.
    expect(getAgentHarness("builder")).toEqual(initial);
  });
});
