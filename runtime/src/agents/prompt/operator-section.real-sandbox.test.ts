import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

import type { PlayerOneConfig } from "../../config/config.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { restoreStateDirEnv, setStateDirEnv, snapshotStateDirEnv } from "../../test-helpers/state-dir-env.js";
import {
  invalidateAgentLocalResourcePrincipalCache,
  isAgentJailed,
  isAgentJailedByItsOwnBlock,
} from "../policy/local-resource-principal.js";
import { registerChannelChatOwnerCheck } from "../tools/policy/inside-session.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../turn-origin.js";
import { isOutsideOwnerViewTurn } from "./operator-section.js";

let snapshot: ReturnType<typeof snapshotStateDirEnv>;
let stateDir: string;
let configPath: string;
let savedConfigPath: string | undefined;

beforeEach(() => {
  snapshot = snapshotStateDirEnv();
  savedConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "operator-section-real-sandbox-"));
  configPath = path.join(stateDir, "1p.json");
  setStateDirEnv(stateDir);
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  invalidateAgentLocalResourcePrincipalCache();
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  resetRunTurnOriginsForTest();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  invalidateAgentLocalResourcePrincipalCache();
  if (savedConfigPath === undefined) {
    delete process.env.PLAYER_ONE_CONFIG_PATH;
  } else {
    process.env.PLAYER_ONE_CONFIG_PATH = savedConfigPath;
  }
  restoreStateDirEnv(snapshot);
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("isOutsideOwnerViewTurn against real on-disk sandbox configs", () => {
  it("keeps owner view for default-sandboxed trusted agents (mode all and non-main) while hiding dedicated jailed agents and strangers", () => {
    const allModeCfg = {
      commands: { ownerAllowFrom: ["telegram:owner-1"] },
      channels: { telegram: { dmPolicy: "open", allowFrom: ["*"] } },
      agents: {
        defaults: { sandbox: { mode: "all" } },
        list: [
          { id: "main", default: true },
          { id: "shopbot", sandbox: { mode: "all" } },
        ],
      },
    } as PlayerOneConfig;
    fs.writeFileSync(configPath, JSON.stringify(allModeCfg));
    invalidateAgentLocalResourcePrincipalCache();
    registerChannelChatOwnerCheck((chat) => chat.channel === "telegram" && chat.peerId === "owner-1");

    // Confirm real on-disk config marks default-sandboxed main as jailed while its own block is not.
    expect([isAgentJailed("main", { sessionKey: "agent:main:main" }), isAgentJailedByItsOwnBlock("main")]).toEqual([
      true,
      false,
    ]);
    expect([
      isAgentJailed("shopbot", { sessionKey: "agent:shopbot:main" }),
      isAgentJailedByItsOwnBlock("shopbot"),
    ]).toEqual([true, true]);

    // Web app, named-owner DM (active and turnless compaction), and scheduled jobs keep owner view under defaults.sandbox.mode = "all".
    expect(
      isOutsideOwnerViewTurn({
        cfg: allModeCfg,
        agentId: "main",
        sessionKey: "agent:main:main",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);
    expect(
      isOutsideOwnerViewTurn({
        cfg: allModeCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:owner-1",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);
    expect(
      isOutsideOwnerViewTurn({
        cfg: allModeCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:owner-1",
        sandboxed: true,
        sessionOrigin: "operator",
      }),
    ).toBe(false);
    expect(
      isOutsideOwnerViewTurn({
        cfg: allModeCfg,
        agentId: "main",
        sessionKey: "agent:main:cron:daily",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);

    // Dedicated agent with its own sandbox: { mode: "all" } stays outside even on main/offline compaction.
    expect(
      isOutsideOwnerViewTurn({
        cfg: allModeCfg,
        agentId: "shopbot",
        sessionKey: "agent:shopbot:main",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(true);
    expect(
      isOutsideOwnerViewTurn({
        cfg: allModeCfg,
        agentId: "shopbot",
        sessionKey: "agent:shopbot:main",
      }),
    ).toBe(true);

    // Non-owner stranger DM and group chat stay outside under defaults.sandbox.mode = "all".
    expect(
      isOutsideOwnerViewTurn({
        cfg: allModeCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:visitor-1",
        senderIsOwner: false,
        sandboxed: true,
      }),
    ).toBe(true);
    expect(
      isOutsideOwnerViewTurn({
        cfg: allModeCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:group:g-1",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(true);

    // Named-owner DM and scheduled job also keep owner view under defaults.sandbox.mode = "non-main",
    // while unowned sandboxed DMs stay outside.
    const nonMainCfg = {
      channels: { telegram: { dmPolicy: "pairing" } },
      agents: {
        defaults: { sandbox: { mode: "non-main" } },
        list: [{ id: "main", default: true }],
      },
    } as PlayerOneConfig;
    fs.writeFileSync(configPath, JSON.stringify(nonMainCfg));
    invalidateAgentLocalResourcePrincipalCache();

    expect(isAgentJailed("main", { sessionKey: "agent:main:telegram:default:direct:owner-1" })).toBe(true);
    expect(
      isOutsideOwnerViewTurn({
        cfg: { ...nonMainCfg, commands: { ownerAllowFrom: ["telegram:owner-1"] } } as PlayerOneConfig,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:owner-1",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);
    expect(
      isOutsideOwnerViewTurn({
        cfg: nonMainCfg,
        agentId: "main",
        sessionKey: "agent:main:cron:daily",
        senderIsOwner: true,
        sandboxed: true,
      }),
    ).toBe(false);
    expect(
      isOutsideOwnerViewTurn({
        cfg: nonMainCfg,
        agentId: "main",
        sessionKey: "agent:main:telegram:default:direct:user-1",
        senderIsOwner: false,
        sandboxed: true,
      }),
    ).toBe(true);
  });

  it("fails closed on unreadable config and disqualified held turn origins", () => {
    fs.writeFileSync(configPath, '{"agents": {"list": [{"id": "shopbot", "sandbox": {"mo');
    invalidateAgentLocalResourcePrincipalCache();
    expect(
      isOutsideOwnerViewTurn({
        cfg: {} as PlayerOneConfig,
        agentId: "main",
        sessionKey: "agent:main:main",
        senderIsOwner: true,
      }),
    ).toBe(true);

    // Restore valid config and verify unreadable/unverified held turn origin fails closed when senderIsOwner is absent.
    fs.writeFileSync(configPath, JSON.stringify({ agents: { list: [{ id: "main", default: true }] } }));
    invalidateAgentLocalResourcePrincipalCache();
    const release = holdRunTurnOrigin("run-unreadable", { origin: "operator", passedOn: false, unreadable: true });
    try {
      expect(
        isOutsideOwnerViewTurn({
          cfg: {} as PlayerOneConfig,
          agentId: "main",
          sessionKey: "agent:main:main",
          runId: "run-unreadable",
        }),
      ).toBe(true);
    } finally {
      release();
    }
  });
});
