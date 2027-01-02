import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { a2aHostedSessionKey } from "../../../a2a/conversation/admission.js";
import { a2aContextKey } from "../../../a2a/conversation/correlation.js";
import { A2A_LOCAL_ONLY_RETURN_ROUTE } from "../../../a2a/conversation/return-route.js";
import { startOpenTestHarness, openTheLink, type OpenTestHarness } from "../../../a2a/open/open.test-helpers.js";
import { mintA2aOpenVisitorId } from "../../../a2a/open/visitor-ids.js";
import { openA2aContext } from "../../../a2a/store/contexts.js";
import { resolvePlayerOneConfigPath } from "../../../canon/paths.js";
import { deleteAgentEntryFile, writeAgentEntryFileIfChanged } from "../../../config/agent-files.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
  writeConfigFile,
} from "../../../config/config.js";
import { clearConfigSnapshotCache } from "../../../config/io.js";
import { mutateConfigFile } from "../../../config/mutate.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../../config/sessions/sessions-db.js";
import type { PlayerOneConfig } from "../../../config/types.js";
import type { PluginHookBeforePromptBuildResult } from "../../../plugins/types.js";
import type { TurnOrigin } from "../../../sessions/message-origin.js";
import { isImportedAgentId } from "../../policy/imported-agents.js";
import {
  agentHasLocalResourcePrincipal,
  agentRegistryReadable,
  invalidateAgentLocalResourcePrincipalCache,
  readAgentJailStatus,
  resolveAgentLocalResourcePrincipal,
} from "../../policy/local-resource-principal.js";
import { installPromptBuilderHook } from "../../prompt/builder-hook.js";
import { buildToolsPhaseResult } from "../../prompt/tools-phase.js";
import { invalidateAgentRoleCache, resolveAgentSkillRole } from "../../skills/agent-skill-role.js";
import { holdRunTurnOrigin, resetRunTurnOriginsForTest } from "../../turn-origin.js";
import { __resetMcpToolCatalogueForTest, recordAgentMcpServers } from "../registry/mcp-catalogue.js";
import { createToolsSearchTool } from "../tools-search.js";
import {
  __clearAllowlistCache,
  readAgentToolAllowlist,
  readAgentToolAllowlistDetailed,
  readAgentToolAllowlistSync,
  readAgentToolPolicySync,
  warmAgentToolAllowlistCache,
} from "./allowlist.js";
import { readAgentToolLoadCeiling } from "./mcp-tools.js";
import { isOperatorOwnAgentInOwnChat, operatorLastGoodAllowlistOptions } from "./operator-last-good-turn.js";
import { createToolsLoadTool } from "./tools-load.js";
import { JAIL_STATUS_UNREADABLE_ALLOW } from "./turn-allow-list.js";

const WARNING_LINE = "Arc can't read its settings, so it is using the last good ones. Ask me to repair them.";

type SavedEnv = Record<string, string | undefined>;

let rootDir = "";
let stateDir = "";
let configPath = "";
let mainWorkspaceDir = "";
let scoutWorkspaceDir = "";
let shopbotWorkspaceDir = "";
let savedEnv: SavedEnv = {};
let openHarness: OpenTestHarness | null = null;
let lastWriteTimeMs = Date.now();

function nextStamp(): Date {
  lastWriteTimeMs += 5_000;
  return new Date(lastWriteTimeMs);
}

function buildValidConfig(extraMainTools: string[] = []): PlayerOneConfig {
  return {
    agents: {
      list: [
        {
          id: "main",
          default: true,
          workspace: mainWorkspaceDir,
          tools: {
            profile: "full",
            alsoAllow: ["read", "edit", "exec", "site_admin", ...extraMainTools],
          },
        },
        {
          id: "scout",
          workspace: scoutWorkspaceDir,
          tools: {
            profile: "minimal",
            alsoAllow: ["read", "edit", "web_search"],
          },
        },
        {
          id: "shopbot",
          workspace: shopbotWorkspaceDir,
          sandbox: { mode: "all", backend: "docker" },
          tools: {
            profile: "minimal",
            alsoAllow: ["read", "edit"],
          },
        },
        {
          id: "nonmain",
          workspace: scoutWorkspaceDir,
          sandbox: { mode: "non-main" },
          tools: {
            profile: "minimal",
            alsoAllow: ["read", "edit"],
          },
        },
        {
          id: "remote-bot",
          runtime: { type: "a2a", endpoint: "https://peer.example.com" },
          tools: {
            profile: "minimal",
            alsoAllow: ["read", "edit"],
          },
        },
      ],
    },
  } as unknown as PlayerOneConfig;
}

function buildSchemaValidConfig(): PlayerOneConfig {
  return {
    agents: {
      list: [
        {
          id: "main",
          default: true,
          workspace: mainWorkspaceDir,
          tools: {
            profile: "full",
            alsoAllow: ["read", "edit", "exec", "site_admin"],
          },
        },
        {
          id: "scout",
          workspace: scoutWorkspaceDir,
          tools: {
            profile: "minimal",
            alsoAllow: ["read", "edit", "web_search"],
          },
        },
        {
          id: "shopbot",
          workspace: shopbotWorkspaceDir,
          sandbox: { mode: "all", backend: "docker" },
          tools: {
            profile: "minimal",
            alsoAllow: ["read", "edit"],
          },
        },
      ],
    },
  } as unknown as PlayerOneConfig;
}

function writeValidConfig(extraMainTools: string[] = []): PlayerOneConfig {
  const cfg = buildValidConfig(extraMainTools);
  fs.writeFileSync(configPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
  const stamp = nextStamp();
  fs.utimesSync(configPath, stamp, stamp);
  return cfg;
}

function corruptConfig(): void {
  fs.writeFileSync(configPath, '{ "agents": { "list": [ { "id": "main", ', "utf8");
  const stamp = nextStamp();
  fs.utimesSync(configPath, stamp, stamp);
}

function warmCaches(): void {
  expect(readAgentJailStatus("main", { sessionKey: "agent:main:main" })).toBe("not_jailed");
  expect(readAgentJailStatus("scout", { sessionKey: "agent:scout:main" })).toBe("not_jailed");
  expect(readAgentJailStatus("shopbot", { sessionKey: "agent:shopbot:main" })).toBe("jailed");
  expect(readAgentJailStatus("nonmain", { sessionKey: "agent:nonmain:main" })).toBe("not_jailed");
  expect(readAgentJailStatus("nonmain", { sessionKey: "agent:nonmain:aa:other" })).toBe("jailed");
  expect(readAgentToolAllowlistSync("main")).toContain("edit");
  expect(readAgentToolAllowlistSync("scout")).toContain("web_search");
}

function holdTurn(params: {
  runId: string;
  sessionKey: string;
  origin: TurnOrigin;
  senderIsOwner: boolean;
}): () => void {
  return holdRunTurnOrigin(params.runId, params.origin, params.sessionKey, undefined, {
    senderIsOwner: params.senderIsOwner,
  });
}

function createPromptHook(runtimeConfig: PlayerOneConfig) {
  let handler: ((event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>) | null = null;
  installPromptBuilderHook({
    config: runtimeConfig,
    on: (name: string, fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>) => {
      if (name === "before_prompt_build") {
        handler = fn;
      }
    },
  } as never);
  return async (
    event: Record<string, unknown>,
    ctx: Record<string, unknown>,
  ): Promise<PluginHookBeforePromptBuildResult | undefined> => {
    if (!handler) {
      throw new Error("before_prompt_build handler was not registered");
    }
    return (await handler(event, ctx)) as PluginHookBeforePromptBuildResult | undefined;
  };
}

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "allowlist-last-good-"));
  stateDir = path.join(rootDir, "state");
  configPath = path.join(stateDir, "1p.json");
  mainWorkspaceDir = path.join(rootDir, "ws-main");
  scoutWorkspaceDir = path.join(rootDir, "ws-scout");
  shopbotWorkspaceDir = path.join(rootDir, "ws-shopbot");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(mainWorkspaceDir, { recursive: true });
  fs.mkdirSync(scoutWorkspaceDir, { recursive: true });
  fs.mkdirSync(shopbotWorkspaceDir, { recursive: true });

  savedEnv = {
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_DISABLE_CONFIG_CACHE: process.env.PLAYER_ONE_DISABLE_CONFIG_CACHE,
    PLAYER_ONE_AGENT_FILES: process.env.PLAYER_ONE_AGENT_FILES,
  };
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_DISABLE_CONFIG_CACHE = "1";
  __resetMcpToolCatalogueForTest();

  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
  invalidateAgentLocalResourcePrincipalCache();
  invalidateAgentRoleCache();
  __clearAllowlistCache();
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  openHarness?.dispose();
  openHarness = null;
  __resetMcpToolCatalogueForTest();
  resetRunTurnOriginsForTest();
  invalidateAgentLocalResourcePrincipalCache();
  invalidateAgentRoleCache();
  __clearAllowlistCache();
  clearRuntimeConfigSnapshot();
  clearConfigCache();
  clearConfigSnapshotCache();
  closeSessionsDb();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(rootDir, { recursive: true, force: true });
});

describe("last-good tool policy while settings cannot be read", () => {
  it("keeps last-good tools, tools_load, tools_search, and trailing warning for the operator's own agent in his own chat, then clears once repaired", async () => {
    const bootCfg = writeValidConfig();
    setRuntimeConfigSnapshot(bootCfg, bootCfg);
    warmCaches();

    corruptConfig();
    expect(agentRegistryReadable()).toBe(false);
    expect(readAgentJailStatus("main", { sessionKey: "agent:main:main" })).toBe("not_jailed");
    expect(readAgentJailStatus("scout", { sessionKey: "agent:scout:main" })).toBe("not_jailed");

    const mainSession = "agent:main:main";
    const mainRunId = "run-main-owner";
    const mainTurn = { sessionKey: mainSession, senderIsOwner: true, runId: mainRunId };
    const releaseMain = holdTurn({
      runId: mainRunId,
      sessionKey: mainSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });

    const scoutSession = "agent:scout:main";
    const scoutRunId = "run-scout-owner";
    const scoutTurn = { sessionKey: scoutSession, senderIsOwner: true, runId: scoutRunId };
    const releaseScout = holdTurn({
      runId: scoutRunId,
      sessionKey: scoutSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });

    try {
      // Sync and async readers serve the last-good policy for the operator's own turn.
      const mainOpts = operatorLastGoodAllowlistOptions("main", mainTurn);
      const scoutOpts = operatorLastGoodAllowlistOptions("scout", scoutTurn);
      expect(readAgentToolAllowlistSync("main", mainOpts)).toContain("edit");
      expect(readAgentToolAllowlistSync("main", mainOpts)).toContain("site_admin");
      expect(readAgentToolPolicySync("main", mainOpts)?.profile).toBe("full");
      expect(await readAgentToolAllowlist("main", mainOpts)).toContain("edit");
      expect(await readAgentToolLoadCeiling("main", mainTurn)).toContain("edit");

      // Tools phase preserves normal tools instead of collapsing to an empty allowlist.
      const toolsPhase = (await buildToolsPhaseResult({
        agentId: "main",
        sessionKey: mainSession,
        runtimeConfig: bootCfg,
        ctx: { workspaceDir: mainWorkspaceDir, senderIsOwner: true, runId: mainRunId },
      })) as { toolVisibilityInputs?: { allowlist: string[] | null; toolPolicy: { deny?: string[] } | null } };
      expect(toolsPhase.toolVisibilityInputs?.allowlist).toContain("edit");
      expect(toolsPhase.toolVisibilityInputs?.allowlist).toContain("site_admin");
      expect(toolsPhase.toolVisibilityInputs?.toolPolicy?.deny).not.toEqual(["*"]);

      // tools_load can load tools from the last-good allowlist during the broken window.
      const toolsLoad = createToolsLoadTool(mainSession, "main", true, {
        config: bootCfg,
        runId: mainRunId,
      } as never);
      const loadRes = (await toolsLoad.execute("call-1", { tools: ["edit"] })) as {
        status: string;
        loaded?: string[];
      };
      expect(loadRes.status).toBe("ok");

      // tools_search sees the loadable tools from the last-good allowlist.
      const toolsSearch = createToolsSearchTool(mainWorkspaceDir, "main", mainSession, {
        senderIsOwner: true,
        runId: mainRunId,
      });
      const searchRes = (await toolsSearch.execute("call-2", { name: "exec" })) as {
        status: string;
        loadable?: boolean;
        policyDenied?: boolean;
      };
      expect(searchRes.status).toBe("ok");
      expect(searchRes.policyDenied).not.toBe(true);

      // Prompt builder emits the warning line in appendTrailingModelContext (never in cached system prompt)
      // for both orchestration (main) and non-orchestration (scout) agents.
      const runPromptHook = createPromptHook(bootCfg);
      const mainPrompt = await runPromptHook(
        { phase: "context", prompt: "fix it", messages: [] },
        {
          agentId: "main",
          sessionKey: mainSession,
          workspaceDir: mainWorkspaceDir,
          senderIsOwner: true,
          runId: mainRunId,
        },
      );
      expect(mainPrompt?.appendTrailingModelContext).toContain(WARNING_LINE);
      expect(mainPrompt?.systemPrompt ?? "").not.toContain(WARNING_LINE);
      expect(mainPrompt?.appendFinalSystemContext ?? "").not.toContain(WARNING_LINE);

      const scoutPrompt = await runPromptHook(
        { phase: "context", prompt: "fix it", messages: [] },
        {
          agentId: "scout",
          sessionKey: scoutSession,
          workspaceDir: scoutWorkspaceDir,
          senderIsOwner: true,
          runId: scoutRunId,
        },
      );
      expect(scoutPrompt?.appendTrailingModelContext).toContain(WARNING_LINE);
      expect(scoutPrompt?.systemPrompt ?? "").not.toContain(WARNING_LINE);
      expect(scoutPrompt?.appendFinalSystemContext ?? "").not.toContain(WARNING_LINE);
      expect(readAgentToolAllowlistSync("scout", scoutOpts)).toContain("web_search");

      // Custom base prompt path also carries the warning in appendTrailingModelContext, never in systemPrompt.
      const customWs = path.join(rootDir, "ws-custom");
      fs.mkdirSync(customWs, { recursive: true });
      fs.writeFileSync(
        path.join(customWs, "prompt-config.json"),
        JSON.stringify({ basePrompt: { mode: "custom", customText: "Custom base." } }),
        "utf8",
      );
      const customPrompt = await runPromptHook(
        { phase: "context", prompt: "fix it", messages: [] },
        {
          agentId: "scout",
          sessionKey: scoutSession,
          workspaceDir: customWs,
          senderIsOwner: true,
          runId: scoutRunId,
        },
      );
      expect(customPrompt?.appendTrailingModelContext).toContain(WARNING_LINE);
      expect(customPrompt?.systemPrompt ?? "").not.toContain(WARNING_LINE);
      expect(customPrompt?.appendFinalSystemContext ?? "").not.toContain(WARNING_LINE);

      // Repairing the settings file immediately restores fresh reads and drops the warning line.
      writeValidConfig(["web_fetch"]);
      expect(agentRegistryReadable()).toBe(true);
      expect(readAgentToolAllowlistSync("main", mainOpts)).toContain("web_fetch");
      expect(await readAgentToolAllowlist("main", mainOpts)).toContain("web_fetch");

      const repairedPrompt = await runPromptHook(
        { phase: "context", prompt: "done", messages: [] },
        {
          agentId: "main",
          sessionKey: mainSession,
          workspaceDir: mainWorkspaceDir,
          senderIsOwner: true,
          runId: mainRunId,
        },
      );
      expect(repairedPrompt?.appendTrailingModelContext ?? "").not.toContain(WARNING_LINE);
    } finally {
      releaseMain();
      releaseScout();
    }
  });

  it("keeps bare callers and cold caches strictly fail-closed", async () => {
    const bootCfg = writeValidConfig();
    setRuntimeConfigSnapshot(bootCfg, bootCfg);
    warmCaches();
    corruptConfig();

    // Bare calls without turn context still fail closed.
    expect(readAgentToolAllowlistSync("main")).toEqual(new Set());
    expect(readAgentToolPolicySync("main")).toEqual({ deny: ["*"] });
    expect(await readAgentToolAllowlist("main")).toEqual(new Set());
    expect(await readAgentToolAllowlistDetailed("main")).toEqual({ allowlist: new Set(), policyAvailable: false });

    // Cold allowlist cache (no prior good read) fails closed even on an operator turn.
    __clearAllowlistCache();
    const sessionKey = "agent:main:main";
    const runId = "run-cold";
    const release = holdTurn({
      runId,
      sessionKey,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      const turn = operatorLastGoodAllowlistOptions("main", { sessionKey, senderIsOwner: true, runId });
      expect(readAgentToolAllowlistSync("main", turn)).toEqual(new Set());
      expect(readAgentToolPolicySync("main", turn)).toEqual({ deny: ["*"] });
      expect(await readAgentToolAllowlist("main", turn)).toEqual(new Set());
    } finally {
      release();
    }
  });

  it("does not widen jailed, non-main-jailed, remote, or unknown-status agents even on operator turns", async () => {
    const bootCfg = writeValidConfig();
    setRuntimeConfigSnapshot(bootCfg, bootCfg);
    warmCaches();
    corruptConfig();

    const runPromptHook = createPromptHook(bootCfg);

    // Jailed agent in operator's own chat: fails closed, no warning line.
    const jailedSession = "agent:shopbot:main";
    const jailedRun = "run-shopbot";
    const relJailed = holdTurn({
      runId: jailedRun,
      sessionKey: jailedSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });

    // non-main sandbox: main session keeps tools, non-main session fails closed.
    const nonMainAllowedSession = "agent:nonmain:main";
    const nonMainAllowedRun = "run-nonmain-main";
    const relNonMainAllowed = holdTurn({
      runId: nonMainAllowedRun,
      sessionKey: nonMainAllowedSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });

    const nonMainJailedSession = "agent:nonmain:aa:other";
    const nonMainJailedRun = "run-nonmain-other";
    const relNonMainJailed = holdTurn({
      runId: nonMainJailedRun,
      sessionKey: nonMainJailedSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });

    // Imported/remote agent: fails closed.
    const remoteSession = "agent:remote-bot:main";
    const remoteRun = "run-remote";
    const relRemote = holdTurn({
      runId: remoteRun,
      sessionKey: remoteSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });

    // Unknown status agent (absent from last good read): fails closed.
    const unknownSession = "agent:brand-new:main";
    const unknownRun = "run-unknown";
    const relUnknown = holdTurn({
      runId: unknownRun,
      sessionKey: unknownSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });

    try {
      const jailedOpts = operatorLastGoodAllowlistOptions("shopbot", {
        sessionKey: jailedSession,
        senderIsOwner: true,
        runId: jailedRun,
      });
      expect(readAgentToolAllowlistSync("shopbot", jailedOpts)).toEqual(new Set());
      expect(await readAgentToolAllowlist("shopbot", jailedOpts)).toEqual(new Set());
      const jailedPrompt = await runPromptHook(
        { phase: "context", prompt: "hi", messages: [] },
        {
          agentId: "shopbot",
          sessionKey: jailedSession,
          workspaceDir: shopbotWorkspaceDir,
          senderIsOwner: true,
          runId: jailedRun,
        },
      );
      expect(jailedPrompt?.appendTrailingModelContext ?? "").not.toContain(WARNING_LINE);

      expect(
        readAgentToolAllowlistSync(
          "nonmain",
          operatorLastGoodAllowlistOptions("nonmain", {
            sessionKey: nonMainAllowedSession,
            senderIsOwner: true,
            runId: nonMainAllowedRun,
          }),
        ),
      ).toContain("edit");
      expect(
        readAgentToolAllowlistSync(
          "nonmain",
          operatorLastGoodAllowlistOptions("nonmain", {
            sessionKey: nonMainJailedSession,
            senderIsOwner: true,
            runId: nonMainJailedRun,
          }),
        ),
      ).toEqual(new Set());

      expect(
        readAgentToolAllowlistSync(
          "remote-bot",
          operatorLastGoodAllowlistOptions("remote-bot", {
            sessionKey: remoteSession,
            senderIsOwner: true,
            runId: remoteRun,
          }),
        ),
      ).toEqual(new Set());

      expect(readAgentJailStatus("brand-new", { sessionKey: unknownSession })).toBe("unknown");
      expect(
        readAgentToolAllowlistSync(
          "brand-new",
          operatorLastGoodAllowlistOptions("brand-new", {
            sessionKey: unknownSession,
            senderIsOwner: true,
            runId: unknownRun,
          }),
        ),
      ).toEqual(new Set());
      const unknownToolsPhase = await buildToolsPhaseResult({
        agentId: "brand-new",
        sessionKey: unknownSession,
        runtimeConfig: bootCfg,
        ctx: { workspaceDir: mainWorkspaceDir, senderIsOwner: true, runId: unknownRun },
      });
      expect(unknownToolsPhase).toEqual({ tools: { allow: [...JAIL_STATUS_UNREADABLE_ALLOW] } });

      // Cross-agent spoofing: sessionKey belongs to nonmain, agentId claims main.
      expect(
        readAgentToolAllowlistSync(
          "main",
          operatorLastGoodAllowlistOptions("main", {
            sessionKey: nonMainAllowedSession,
            senderIsOwner: true,
            runId: nonMainAllowedRun,
          }),
        ),
      ).toEqual(new Set());
    } finally {
      relJailed();
      relNonMainAllowed();
      relNonMainJailed();
      relRemote();
      relUnknown();
    }
  });

  it("does not widen outside turns, non-owner turns, shared/contact chats, or hosted public links", async () => {
    const bootCfg = writeValidConfig();
    setRuntimeConfigSnapshot(bootCfg, bootCfg);
    warmCaches();
    corruptConfig();

    const runPromptHook = createPromptHook(bootCfg);
    const cases: Array<{
      name: string;
      sessionKey: string;
      runId: string;
      origin?: TurnOrigin;
      senderIsOwner: boolean;
      hold?: boolean;
      holdSessionKey?: string;
    }> = [
      {
        name: "non-owner turn in main chat",
        sessionKey: "agent:main:main",
        runId: "run-non-owner",
        origin: { origin: "operator", passedOn: false },
        senderIsOwner: false,
        hold: true,
      },
      {
        name: "contact DM",
        sessionKey: "agent:main:telegram:direct:42",
        runId: "run-contact",
        origin: { origin: "direct", passedOn: false },
        senderIsOwner: false,
        hold: true,
      },
      {
        name: "operator writing in a contact DM",
        sessionKey: "agent:main:telegram:direct:42",
        runId: "run-op-in-contact",
        origin: { origin: "operator", passedOn: false },
        senderIsOwner: true,
        hold: true,
      },
      {
        name: "group chat with owner flag",
        sessionKey: "agent:main:telegram:group:-1001",
        runId: "run-group",
        origin: { origin: "operator", passedOn: false },
        senderIsOwner: true,
        hold: true,
      },
      {
        name: "webhook turn",
        sessionKey: "agent:main:main",
        runId: "run-hook",
        origin: { origin: "hook", passedOn: false },
        senderIsOwner: true,
        hold: true,
      },
      {
        name: "API turn",
        sessionKey: "agent:main:main",
        runId: "run-api",
        origin: { origin: "api", passedOn: false },
        senderIsOwner: true,
        hold: true,
      },
      {
        name: "remote peer turn",
        sessionKey: "agent:main:main",
        runId: "run-remote-peer",
        origin: { origin: "remote", passedOn: false },
        senderIsOwner: true,
        hold: true,
      },
      {
        name: "trusted contact turn",
        sessionKey: "agent:main:main",
        runId: "run-trusted",
        origin: { origin: "trusted", passedOn: false },
        senderIsOwner: true,
        hold: true,
      },
      {
        name: "doorDefault turn",
        sessionKey: "agent:main:main",
        runId: "run-door-default",
        origin: { origin: "operator", passedOn: false, doorDefault: true },
        senderIsOwner: true,
        hold: true,
      },
      {
        name: "sessionRefused turn",
        sessionKey: "agent:main:main",
        runId: "run-session-refused",
        origin: { origin: "operator", passedOn: false, sessionRefused: true },
        senderIsOwner: true,
        hold: true,
      },
      {
        name: "unheld runId",
        sessionKey: "agent:main:main",
        runId: "run-unheld",
        senderIsOwner: true,
        hold: false,
      },
      {
        name: "runId held for a different session",
        sessionKey: "agent:main:main",
        holdSessionKey: "agent:main:other",
        runId: "run-wrong-session",
        origin: { origin: "operator", passedOn: false },
        senderIsOwner: true,
        hold: true,
      },
    ];

    for (const c of cases) {
      const release = c.hold
        ? holdTurn({
            runId: c.runId,
            sessionKey: c.holdSessionKey ?? c.sessionKey,
            origin: c.origin!,
            senderIsOwner: c.senderIsOwner,
          })
        : () => {};
      try {
        const turn = operatorLastGoodAllowlistOptions("main", {
          sessionKey: c.sessionKey,
          senderIsOwner: c.senderIsOwner,
          runId: c.runId,
        });
        expect(readAgentToolAllowlistSync("main", turn), c.name).toEqual(new Set());
        expect(readAgentToolPolicySync("main", turn), c.name).toEqual({ deny: ["*"] });
        expect(await readAgentToolAllowlist("main", turn), c.name).toEqual(new Set());
        const prompt = await runPromptHook(
          { phase: "context", prompt: "hi", messages: [] },
          {
            agentId: "main",
            sessionKey: c.sessionKey,
            workspaceDir: mainWorkspaceDir,
            senderIsOwner: c.senderIsOwner,
            runId: c.runId,
          },
        );
        expect(prompt?.appendTrailingModelContext ?? "", c.name).not.toContain(WARNING_LINE);
      } finally {
        release();
      }
    }

    // Hosted public link and connection chats fail closed and get no warning line even if senderIsOwner were set.
    openHarness = await startOpenTestHarness({
      prefix: "allowlist-last-good-open-",
      extraAgents: [
        {
          id: "main",
          default: true,
          workspace: mainWorkspaceDir,
          tools: { profile: "full", alsoAllow: ["read", "edit", "exec"] },
        },
      ],
    });
    const link = await openTheLink(openHarness);
    const peerContextId = mintA2aOpenVisitorId().storedId;
    const visitorChat = a2aHostedSessionKey({
      localAgentId: "main",
      contextKey: a2aContextKey(link.grantId, peerContextId),
    });
    await openA2aContext({
      grantId: link.grantId,
      role: "server",
      peerContextId,
      localSessionKey: visitorChat,
      localAgentId: "main",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    const connectionChat = a2aHostedSessionKey({
      localAgentId: "main",
      contextKey: a2aContextKey("conn-grant-1", "peer-ctx-1"),
    });
    await openA2aContext({
      grantId: "conn-grant-1",
      role: "server",
      peerContextId: "peer-ctx-1",
      localSessionKey: connectionChat,
      localAgentId: "main",
      returnRoute: A2A_LOCAL_ONLY_RETURN_ROUTE,
    });
    const openCfgPath = resolvePlayerOneConfigPath();
    const openCfg = JSON.parse(fs.readFileSync(openCfgPath, "utf8")) as PlayerOneConfig;
    setRuntimeConfigSnapshot(openCfg, openCfg);
    invalidateAgentLocalResourcePrincipalCache();
    __clearAllowlistCache();
    expect(readAgentJailStatus("main", { sessionKey: "agent:main:main" })).toBe("not_jailed");
    expect(readAgentToolAllowlistSync("main")).toContain("edit");

    // Now corrupt the harness config file while the runtime snapshot stays in memory.
    fs.writeFileSync(openCfgPath, '{ "agents": { "list": [ { "id": "main", ', "utf8");
    const corruptStamp = nextStamp();
    fs.utimesSync(openCfgPath, corruptStamp, corruptStamp);

    const openPromptHook = createPromptHook(openCfg);
    const relControl = holdTurn({
      runId: "run-open-control",
      sessionKey: "agent:main:main",
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    const relOpen = holdTurn({
      runId: "run-open-link",
      sessionKey: visitorChat,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    const relConn = holdTurn({
      runId: "run-conn-chat",
      sessionKey: connectionChat,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      // Control: operator's own main chat keeps its tools under the exact same broken harness config.
      expect(
        readAgentToolAllowlistSync(
          "main",
          operatorLastGoodAllowlistOptions("main", {
            sessionKey: "agent:main:main",
            senderIsOwner: true,
            runId: "run-open-control",
          }),
        ),
      ).toContain("edit");

      for (const [label, sessionKey, runId] of [
        ["public link", visitorChat, "run-open-link"],
        ["connection chat", connectionChat, "run-conn-chat"],
      ] as const) {
        const turn = operatorLastGoodAllowlistOptions("main", { sessionKey, senderIsOwner: true, runId });
        expect(readAgentToolAllowlistSync("main", turn), label).toEqual(new Set());
        expect(readAgentToolPolicySync("main", turn), label).toEqual({ deny: ["*"] });
        expect(await readAgentToolAllowlist("main", turn), label).toEqual(new Set());
        const hostedPrompt = await openPromptHook(
          { phase: "context", prompt: "hi", messages: [] },
          { agentId: "main", sessionKey, workspaceDir: mainWorkspaceDir, senderIsOwner: true, runId },
        );
        expect(hostedPrompt?.appendTrailingModelContext ?? "", label).not.toContain(WARNING_LINE);
      }
    } finally {
      relControl();
      relOpen();
      relConn();
    }
  });

  it("does not resurrect removed tools, denied MCP tools, or newly jailed/deleted agents under files-only storage", async () => {
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    const c0 = buildSchemaValidConfig();
    await writeConfigFile(c0);
    setRuntimeConfigSnapshot(c0, c0);
    recordAgentMcpServers("main", [
      {
        serverName: "ops",
        ownerOnly: false,
        resident: false,
        tools: [{ name: "publish", description: "Publish." }],
      },
    ]);
    warmAgentToolAllowlistCache();
    expect(readAgentToolAllowlistSync("main")).toContain("exec");
    expect(await readAgentToolLoadCeiling("main")).toContain("publish");
    expect(readAgentJailStatus("scout", { sessionKey: "agent:scout:main" })).toBe("not_jailed");

    // Narrow main (remove exec, deny MCP tool publish) and jail scout via mutateConfigFile,
    // WITHOUT any intervening allowlist or principal read before 1p.json becomes unreadable.
    await mutateConfigFile((cfg) => {
      const list1 = (cfg.agents as { list: Array<Record<string, unknown>> }).list;
      const mainEntry = list1.find((a) => a.id === "main")!;
      mainEntry.tools = { profile: "full", alsoAllow: ["read", "edit"], deny: ["publish"] };
      const scoutEntry = list1.find((a) => a.id === "scout")!;
      scoutEntry.sandbox = { mode: "all", backend: "docker" };
    });

    // Corrupt 1p.json immediately before any turn reads allowlist.ts or principalCache.
    corruptConfig();

    const mainSession = "agent:main:main";
    const mainRun = "run-p1-main";
    const scoutSession = "agent:scout:main";
    const scoutRun = "run-p1-scout";
    const relMain = holdTurn({
      runId: mainRun,
      sessionKey: mainSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    const relScout = holdTurn({
      runId: scoutRun,
      sessionKey: scoutSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      const mainTurn = { sessionKey: mainSession, senderIsOwner: true, runId: mainRun };
      const mainOpts = operatorLastGoodAllowlistOptions("main", mainTurn);
      const mainSync = readAgentToolAllowlistSync("main", mainOpts);
      expect(mainSync).toContain("edit");
      expect(mainSync).not.toContain("exec");
      const mainCeiling = await readAgentToolLoadCeiling("main", mainTurn);
      expect(mainCeiling).toContain("edit");
      expect(mainCeiling).not.toContain("exec");
      expect(mainCeiling).not.toContain("publish");

      // Newly jailed scout must NOT stay not_jailed or keep pre-jail tools.
      expect(readAgentJailStatus("scout", { sessionKey: scoutSession })).toBe("jailed");
      const scoutOpts = operatorLastGoodAllowlistOptions("scout", {
        sessionKey: scoutSession,
        senderIsOwner: true,
        runId: scoutRun,
      });
      expect(readAgentToolAllowlistSync("scout", scoutOpts)).toEqual(new Set());
      expect(await readAgentToolAllowlist("scout", scoutOpts)).toEqual(new Set());
    } finally {
      relMain();
      relScout();
    }

    // Direct agent-file mutation (writeAgentEntryFileIfChanged / deleteAgentEntryFile) without writeConfigFile
    // must advance generation so stale caches fail closed instead of resurrecting pre-write policy.
    fs.rmSync(configPath, { force: true });
    fs.rmSync(path.join(stateDir, "agents"), { recursive: true, force: true });
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearConfigSnapshotCache();
    invalidateAgentLocalResourcePrincipalCache();
    __clearAllowlistCache();
    const fresh1 = buildSchemaValidConfig();
    await writeConfigFile(fresh1);
    setRuntimeConfigSnapshot(fresh1, fresh1);
    warmAgentToolAllowlistCache();
    expect(readAgentToolAllowlistSync("scout")).toContain("web_search");
    writeAgentEntryFileIfChanged({
      id: "scout",
      workspace: scoutWorkspaceDir,
      sandbox: { mode: "all", backend: "docker" },
      tools: { profile: "minimal", alsoAllow: ["read"] },
    } as never);
    corruptConfig();
    const relScout2 = holdTurn({
      runId: "run-p1-scout-direct",
      sessionKey: scoutSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      expect(readAgentJailStatus("scout", { sessionKey: scoutSession })).toBe("unknown");
      expect(
        readAgentToolAllowlistSync(
          "scout",
          operatorLastGoodAllowlistOptions("scout", {
            sessionKey: scoutSession,
            senderIsOwner: true,
            runId: "run-p1-scout-direct",
          }),
        ),
      ).toEqual(new Set());
    } finally {
      relScout2();
    }

    // Deleted agent must not be resurrected from stale lastGoodConfig.
    fs.rmSync(configPath, { force: true });
    fs.rmSync(path.join(stateDir, "agents"), { recursive: true, force: true });
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearConfigSnapshotCache();
    invalidateAgentLocalResourcePrincipalCache();
    __clearAllowlistCache();
    const fresh2 = buildSchemaValidConfig();
    await writeConfigFile(fresh2);
    setRuntimeConfigSnapshot(fresh2, fresh2);
    warmAgentToolAllowlistCache();
    expect(readAgentToolAllowlistSync("scout")).toContain("web_search");
    deleteAgentEntryFile("scout");
    corruptConfig();
    const relScout3 = holdTurn({
      runId: "run-p1-scout-deleted",
      sessionKey: scoutSession,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      expect(readAgentJailStatus("scout", { sessionKey: scoutSession })).toBe("unknown");
      expect(
        readAgentToolAllowlistSync(
          "scout",
          operatorLastGoodAllowlistOptions("scout", {
            sessionKey: scoutSession,
            senderIsOwner: true,
            runId: "run-p1-scout-deleted",
          }),
        ),
      ).toEqual(new Set());
    } finally {
      relScout3();
    }
  });

  it("keeps async and sync caches consistent on out-of-process agent.json edits and MCP denies", async () => {
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    const c0 = buildSchemaValidConfig();
    await writeConfigFile(c0);
    recordAgentMcpServers("main", [
      {
        serverName: "ops",
        ownerOnly: false,
        resident: false,
        tools: [{ name: "publish", description: "Publish." }],
      },
    ]);
    // Warm sync cache on C0.
    expect(readAgentToolAllowlistSync("main")).toContain("edit");
    expect(await readAgentToolLoadCeiling("main")).toContain("publish");

    // Simulate an out-of-process in-place edit to agents/main/agent.json without touching 1p.json or agents dir mtime.
    const agentFile = path.join(stateDir, "agents", "main", "agent.json");
    const raw = JSON.parse(fs.readFileSync(agentFile, "utf8")) as { agent: Record<string, unknown> };
    raw.agent.tools = { profile: "full", alsoAllow: ["read"], deny: ["publish"] };
    fs.writeFileSync(agentFile, `${JSON.stringify(raw, null, 2)}\n`, "utf8");

    // Async load ceiling reads fresh C1 and must deny publish AND refresh the sync cache so sync readers agree.
    const ceiling = await readAgentToolLoadCeiling("main");
    expect(ceiling).not.toContain("publish");
    expect(ceiling).not.toContain("edit");
    expect(readAgentToolAllowlistSync("main")).not.toContain("edit");
    expect(readAgentToolPolicySync("main")?.deny).toContain("publish");
  });

  it("refuses :a2a: session key shapes even with no a2a_contexts server row", async () => {
    const bootCfg = writeValidConfig();
    setRuntimeConfigSnapshot(bootCfg, bootCfg);
    warmCaches();
    corruptConfig();

    const orphanA2aKey = "agent:main:a2a:orphan-digest-no-row";
    const runId = "run-orphan-a2a";
    const release = holdTurn({
      runId,
      sessionKey: orphanA2aKey,
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    const runPromptHook = createPromptHook(bootCfg);
    try {
      const turn = operatorLastGoodAllowlistOptions("main", { sessionKey: orphanA2aKey, senderIsOwner: true, runId });
      expect(readAgentToolAllowlistSync("main", turn)).toEqual(new Set());
      expect(await readAgentToolAllowlist("main", turn)).toEqual(new Set());
      const prompt = await runPromptHook(
        { phase: "context", prompt: "hi", messages: [] },
        { agentId: "main", sessionKey: orphanA2aKey, workspaceDir: mainWorkspaceDir, senderIsOwner: true, runId },
      );
      expect(prompt?.appendTrailingModelContext ?? "").not.toContain(WARNING_LINE);
    } finally {
      release();
    }
  });

  it("keeps allowlist.ts free of static import cycles through hosted-turn, turn-origin, or inside-session", () => {
    const allowlistPath = path.resolve(import.meta.dirname, "allowlist.ts");
    const visited = new Set<string>();
    const queue = [allowlistPath];
    const cyclicTargets = new Set([
      path.resolve(import.meta.dirname, "../../../a2a/conversation/hosted-turn.ts"),
      path.resolve(import.meta.dirname, "../../turn-origin.ts"),
      path.resolve(import.meta.dirname, "inside-session.ts"),
      path.resolve(import.meta.dirname, "../../team-chat/reply-tool.ts"),
    ]);
    const hits: string[] = [];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) {
        continue;
      }
      visited.add(current);
      const src = fs.readFileSync(current, "utf8");
      const importRe = /(?:import|export)\s+(?!type\b)[^;]*?\s+from\s+["'](\.[^"']+)["']/g;
      let match: RegExpExecArray | null;
      while ((match = importRe.exec(src)) !== null) {
        const spec = match[1].replace(/\.js$/, ".ts");
        const resolved = path.resolve(path.dirname(current), spec);
        if (!fs.existsSync(resolved)) {
          continue;
        }
        if (cyclicTargets.has(resolved)) {
          hits.push(`${path.basename(current)} -> ${path.basename(resolved)}`);
        }
        if (!visited.has(resolved)) {
          queue.push(resolved);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  it("warms principalCache at boot, blocks ENOENT cold-principal fallback, and omits warning when lastGood is absent", async () => {
    process.env.PLAYER_ONE_AGENT_FILES = "off";
    const bootCfg = writeValidConfig();
    setRuntimeConfigSnapshot(bootCfg, bootCfg);

    // Boot warming warms BOTH allowlist and principalCache.
    invalidateAgentLocalResourcePrincipalCache();
    __clearAllowlistCache();
    warmAgentToolAllowlistCache();
    corruptConfig();
    expect(readAgentJailStatus("main", { sessionKey: "agent:main:main" })).toBe("not_jailed");
    expect(readAgentJailStatus("shopbot", { sessionKey: "agent:shopbot:main" })).toBe("jailed");

    // When allowlist lastGood is absent (cold) while principalCache is warm and config is corrupt,
    // warning must NOT claim last-good tools are in use.
    __clearAllowlistCache();
    const runPromptHook = createPromptHook(bootCfg);
    const relColdWarn = holdTurn({
      runId: "run-cold-warn",
      sessionKey: "agent:main:main",
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      const prompt = await runPromptHook(
        { phase: "context", prompt: "hi", messages: [] },
        {
          agentId: "main",
          sessionKey: "agent:main:main",
          workspaceDir: mainWorkspaceDir,
          senderIsOwner: true,
          runId: "run-cold-warn",
        },
      );
      expect(prompt?.appendTrailingModelContext ?? "").not.toContain(WARNING_LINE);
    } finally {
      relColdWarn();
    }

    // ENOENT with warm allowlist but cold principalCache under files=off must still fail closed for jailed/remote agents.
    writeValidConfig();
    expect(readAgentToolAllowlistSync("main")).toContain("edit");
    invalidateAgentLocalResourcePrincipalCache();
    fs.unlinkSync(configPath);
    const relRemote = holdTurn({
      runId: "run-enoent-remote",
      sessionKey: "agent:remote-bot:main",
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    const relJailed = holdTurn({
      runId: "run-enoent-jailed",
      sessionKey: "agent:shopbot:main",
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      expect(
        readAgentToolAllowlistSync(
          "remote-bot",
          operatorLastGoodAllowlistOptions("remote-bot", {
            sessionKey: "agent:remote-bot:main",
            senderIsOwner: true,
            runId: "run-enoent-remote",
          }),
        ),
      ).toEqual(new Set());
      expect(
        readAgentToolAllowlistSync(
          "shopbot",
          operatorLastGoodAllowlistOptions("shopbot", {
            sessionKey: "agent:shopbot:main",
            senderIsOwner: true,
            runId: "run-enoent-jailed",
          }),
        ),
      ).toEqual(new Set());
    } finally {
      relRemote();
      relJailed();
    }
  });

  it("refuses ownerAuthorityWithheld, passedOn relays, cron, and subagent turns", async () => {
    const bootCfg = writeValidConfig();
    setRuntimeConfigSnapshot(bootCfg, bootCfg);
    warmCaches();
    corruptConfig();
    const runPromptHook = createPromptHook(bootCfg);

    const cases: Array<{ name: string; sessionKey: string; runId: string; origin: TurnOrigin }> = [
      {
        name: "ownerAuthorityWithheld",
        sessionKey: "agent:main:main",
        runId: "run-withheld",
        origin: { origin: "operator", passedOn: false, ownerAuthorityWithheld: true },
      },
      {
        name: "passedOn relay turn",
        sessionKey: "agent:main:main",
        runId: "run-passed-on",
        origin: { origin: "operator", passedOn: true },
      },
      {
        name: "isolated cron session",
        sessionKey: "agent:main:cron:job-1:run:run-1",
        runId: "run-cron-session",
        origin: { origin: "operator", passedOn: false },
      },
      {
        name: "subagent relay session",
        sessionKey: "agent:main:subagent:relay-1",
        runId: "run-subagent-session",
        origin: { origin: "operator", passedOn: false },
      },
    ];

    for (const c of cases) {
      const release = holdTurn({
        runId: c.runId,
        sessionKey: c.sessionKey,
        origin: c.origin,
        senderIsOwner: true,
      });
      try {
        const turn = operatorLastGoodAllowlistOptions("main", {
          sessionKey: c.sessionKey,
          senderIsOwner: true,
          runId: c.runId,
        });
        expect(readAgentToolAllowlistSync("main", turn), c.name).toEqual(new Set());
        expect(await readAgentToolAllowlist("main", turn), c.name).toEqual(new Set());
        const prompt = await runPromptHook(
          { phase: "context", prompt: "hi", messages: [] },
          {
            agentId: "main",
            sessionKey: c.sessionKey,
            workspaceDir: mainWorkspaceDir,
            senderIsOwner: true,
            runId: c.runId,
          },
        );
        expect(prompt?.appendTrailingModelContext ?? "", c.name).not.toContain(WARNING_LINE);
      } finally {
        release();
      }
    }
  });

  it("preserves jailed and imported agent restrictions when generation advances before settings become unreadable", () => {
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    const bootCfg = writeValidConfig();
    setRuntimeConfigSnapshot(bootCfg, bootCfg);
    warmCaches();
    expect(resolveAgentLocalResourcePrincipal("shopbot")).toBe("sandboxed");
    expect(resolveAgentLocalResourcePrincipal("remote-bot")).toBe("none");
    expect(agentHasLocalResourcePrincipal("remote-bot")).toBe(false);
    expect(isImportedAgentId("remote-bot")).toBe(true);
    expect(resolveAgentSkillRole("shopbot")).toBe("sandbox");

    const triggers: Array<{ label: string; run: () => void }> = [
      {
        label: "writeAgentEntryFileIfChanged",
        run: () =>
          writeAgentEntryFileIfChanged({
            id: "scout",
            workspace: scoutWorkspaceDir,
            tools: { profile: "minimal", alsoAllow: ["read"] },
          } as never),
      },
      {
        label: "deleteAgentEntryFile",
        run: () => deleteAgentEntryFile("scout"),
      },
      {
        label: "clearConfigSnapshotCache",
        run: () => clearConfigSnapshotCache(),
      },
    ];

    for (const trigger of triggers) {
      fs.rmSync(path.join(stateDir, "agents"), { recursive: true, force: true });
      writeValidConfig();
      invalidateAgentLocalResourcePrincipalCache();
      invalidateAgentRoleCache();
      __clearAllowlistCache();
      warmCaches();
      expect(resolveAgentSkillRole("shopbot"), trigger.label).toBe("sandbox");

      trigger.run();
      corruptConfig();

      // Already-known sandboxed and imported restrictions MUST NEVER widen to "local".
      expect(resolveAgentLocalResourcePrincipal("shopbot"), trigger.label).toBe("sandboxed");
      expect(resolveAgentLocalResourcePrincipal("remote-bot"), trigger.label).toBe("none");
      expect(agentHasLocalResourcePrincipal("remote-bot"), trigger.label).toBe(false);
      expect(isImportedAgentId("remote-bot"), trigger.label).toBe(true);
      expect(resolveAgentSkillRole("shopbot"), trigger.label).toBe("sandbox");
      expect(readAgentJailStatus("shopbot", { sessionKey: "agent:shopbot:main" }), trigger.label).toBe("jailed");

      // Unjailed agents must still fail closed after a generation bump without a clean commit sync.
      expect(readAgentJailStatus("main", { sessionKey: "agent:main:main" }), trigger.label).toBe("unknown");
      const runId = `run-gen-stale-${trigger.label}`;
      const release = holdTurn({
        runId,
        sessionKey: "agent:main:main",
        origin: { origin: "operator", passedOn: false },
        senderIsOwner: true,
      });
      try {
        const turn = { sessionKey: "agent:main:main", senderIsOwner: true, runId };
        expect(isOperatorOwnAgentInOwnChat("main", turn), trigger.label).toBe(false);
        expect(
          readAgentToolAllowlistSync("main", operatorLastGoodAllowlistOptions("main", turn)),
          trigger.label,
        ).toEqual(new Set());
      } finally {
        release();
      }
    }
  });

  it("never lets setRuntimeConfigSnapshot roll back or re-stamp stale policy over disk state", () => {
    process.env.PLAYER_ONE_AGENT_FILES = "off";
    const c0 = buildSchemaValidConfig();
    fs.writeFileSync(configPath, `${JSON.stringify(c0, null, 2)}\n`, "utf8");
    const stamp0 = nextStamp();
    fs.utimesSync(configPath, stamp0, stamp0);
    setRuntimeConfigSnapshot(c0, c0);
    warmAgentToolAllowlistCache();
    expect(readAgentToolAllowlistSync("main")).toContain("exec");
    expect(readAgentJailStatus("main", { sessionKey: "agent:main:main" })).toBe("not_jailed");

    // Hot reload commits stricter c1 on disk (removes exec and sets defaults.sandbox.mode = "all"),
    // then rolls runtimeConfigSnapshot back to c0, then 1p.json becomes unreadable.
    const c1 = {
      agents: {
        defaults: { sandbox: { mode: "all", backend: "docker" } },
        list: [
          {
            id: "main",
            default: true,
            workspace: mainWorkspaceDir,
            tools: { profile: "full", alsoAllow: ["read", "edit"] },
          },
        ],
      },
    } as unknown as PlayerOneConfig;
    fs.writeFileSync(configPath, `${JSON.stringify(c1, null, 2)}\n`, "utf8");
    const stamp1 = nextStamp();
    fs.utimesSync(configPath, stamp1, stamp1);
    setRuntimeConfigSnapshot(c1, c1);
    setRuntimeConfigSnapshot(c0, c0);
    corruptConfig();

    const relRollback = holdTurn({
      runId: "run-rollback",
      sessionKey: "agent:main:main",
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      expect(readAgentJailStatus("main", { sessionKey: "agent:main:main" })).toBe("jailed");
      const rollbackOpts = operatorLastGoodAllowlistOptions("main", {
        sessionKey: "agent:main:main",
        senderIsOwner: true,
        runId: "run-rollback",
      });
      expect(readAgentToolAllowlistSync("main", rollbackOpts)).toEqual(new Set());
    } finally {
      relRollback();
    }

    // Re-stamping a stale snapshot while 1p.json is already corrupt after a generation bump must stay fail-closed.
    fs.writeFileSync(configPath, `${JSON.stringify(c0, null, 2)}\n`, "utf8");
    const stamp2 = nextStamp();
    fs.utimesSync(configPath, stamp2, stamp2);
    invalidateAgentLocalResourcePrincipalCache();
    __clearAllowlistCache();
    warmAgentToolAllowlistCache();
    expect(readAgentToolAllowlistSync("main")).toContain("exec");

    deleteAgentEntryFile("main");
    corruptConfig();
    setRuntimeConfigSnapshot(c0, c0);

    const relRestamp = holdTurn({
      runId: "run-restamp",
      sessionKey: "agent:main:main",
      origin: { origin: "operator", passedOn: false },
      senderIsOwner: true,
    });
    try {
      expect(readAgentJailStatus("main", { sessionKey: "agent:main:main" })).toBe("unknown");
      const restampOpts = operatorLastGoodAllowlistOptions("main", {
        sessionKey: "agent:main:main",
        senderIsOwner: true,
        runId: "run-restamp",
      });
      expect(readAgentToolAllowlistSync("main", restampOpts)).toEqual(new Set());
    } finally {
      relRestamp();
    }
  });
});
