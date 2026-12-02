// End-to-end integration test of harness hand-over delivery for teammate-started arc workers through AcpSessionManager
// and ArcHarnessRuntime against the stand-in ACP adapter, using the real hand-over builder, session store, arc-team
// store and shipped arc-worker skill: verifies both first-prompt (Antigravity) and systemPrompt (Claude Code) delivery,
// and that each delivery emits one `evt=harness_hand_over` info log with session, via, hash, inArc and arcSkill.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultAgentHarnessRow, setAgentHarness } from "../../agents/agent-harness/store.js";
import {
  ANTIGRAVITY_HARNESS,
  CLAUDE_HARNESS,
  type HarnessDefinition,
  KIMI_HARNESS,
} from "../../canon/harnesses/index.js";
import { playerOneConfigHomePath, playerOneWorkspaceDir } from "../../canon/paths.js";
import { clearConfigCache, type PlayerOneConfig } from "../../config/config.js";
import { resolveStorePath, SessionStore, type SessionEntry } from "../../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../../config/sessions/sessions-db.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { resetHarnessSessionCredentialsForTests } from "../../mcp-server/harness-session/credential.js";
import { closePlayerOneDb } from "../../player-one-db/database.js";
import {
  holdHarnessSessionKey,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import { writeArcTeam } from "../../sessions/arc-team-store.js";
import { AcpSessionManager } from "../control-plane/manager.js";
import type { AcpSessionManagerDeps } from "../control-plane/manager.types.js";
import { readAcpSessionEntry, upsertAcpSessionMeta } from "../runtime/session-meta.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";

const FAKE_AGENT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "test-fixtures",
  "fake-acp-agent.mjs",
);
const SHIPPED_ARC_WORKER = path.resolve(
  import.meta.dirname,
  "../../../assets/skill-data/arc-worker/SKILL.md",
);
const SHIPPED_ARC_CODING = path.resolve(
  import.meta.dirname,
  "../../../assets/skill-data/arc-coding/SKILL.md",
);

const LEAD_KEY = "agent:arc-manager:subagent:a2a-11111111-1111-4111-8111-111111111111";
const DIVISION = "arc-000000000000";
const FIRST_PROMPT_KEY = "agent:first-prompt-coder:acp:22222222-2222-4222-8222-222222222222";
const CLAUDE_KEY = "agent:arc-coder:acp:33333333-3333-4333-8333-333333333333";
const PLAIN_KEY = "agent:first-prompt-coder:acp:44444444-4444-4444-8444-444444444444";

const cfg: PlayerOneConfig = {
  acp: { enabled: true, backend: "arc", dispatch: { enabled: true } },
};

type LoggedAcp = { pid: number; method: string; params: Record<string, unknown> };

let scratch = "";
let logDir = "";
let logPath = "";
let runtime: ArcHarnessRuntime;
let logRecords: string[] = [];
let unregisterLog: (() => void) | undefined;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-hand-over-arc-log-"));
  setLoggerOverride({ level: "info", file: path.join(logDir, "gateway.log") });
  unregisterLog = registerLogTransport((record) => {
    logRecords.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregisterLog?.();
  unregisterLog = undefined;
  resetLogger();
  fs.rmSync(logDir, { recursive: true, force: true });
});

function loggedAcp(method: string): LoggedAcp[] {
  if (!fs.existsSync(logPath)) {
    return [];
  }
  return fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LoggedAcp)
    .filter((entry) => entry.method === method);
}

function handOverLogs(): string[] {
  return logRecords.filter((line) => line.includes("evt=harness_hand_over"));
}

async function seedSessionRow(
  agentId: string,
  sessionKey: string,
  entry: SessionEntry,
): Promise<void> {
  const storePath = resolveStorePath(cfg.session?.store, { agentId });
  await SessionStore.upsert(storePath, sessionKey, entry);
}

function createManager(): AcpSessionManager {
  const deps: AcpSessionManagerDeps = {
    listAcpSessions: vi.fn(async () => []),
    readSessionEntry: ({ cfg: readCfg, sessionKey }) =>
      readAcpSessionEntry({ cfg: readCfg, sessionKey }),
    upsertSessionMeta: async (params) => await upsertAcpSessionMeta(params),
    requireRuntimeBackend: () => ({ id: "arc", runtime }),
    isInArc: vi.fn(async () => false),
    loadArcWorkerSkill: vi.fn(async () => undefined),
    harnessAgentRouting: vi.fn(async () => undefined),
    harnessEndpoint: {
      routingAccount: vi.fn(async () => "routes" as const),
      wasRouted: vi.fn(async () => true),
      servedModels: vi.fn(async () => ({ main: "claude-opus-5-5", served: [] })),
      ensureKey: vi.fn(async ({ sessionKey, harness }: { sessionKey: string; harness: string }) => {
        holdHarnessSessionKey({
          keyId: `k-${sessionKey}`,
          sessionKey,
          harness,
          access: {
            token: "ehk-hand-over-arc-fixture", // secret-scan-ok: a fixture, no real key
            endpoints: {
              anthropic: "http://127.0.0.1:9/anthropic",
              openai: "http://127.0.0.1:9/openai/v1",
            },
          },
        });
        return true;
      }),
      endKey: vi.fn(async () => {}),
    },
  };
  return new AcpSessionManager(deps);
}

async function runTurn(
  manager: AcpSessionManager,
  sessionKey: string,
  text: string,
): Promise<AcpRuntimeEvent[]> {
  const events: AcpRuntimeEvent[] = [];
  await manager.runTurn({
    cfg,
    sessionKey,
    text,
    mode: "prompt",
    requestId: `req-${text}`,
    onEvent: (event) => void events.push(event),
  });
  return events;
}

beforeEach(async () => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "p1-hand-over-arc-"));
  logPath = path.join(scratch, "agent.jsonl");
  for (const key of ["PLAYER_ONE_HOME", "PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    savedEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(scratch, "state", "player-one.json");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify(cfg), "utf8");
  clearConfigCache();
  closePlayerOneDb();
  closeSessionsDb();
  setSessionsDbPathForTests(path.join(scratch, "state", "sessions.db"));
  resetHarnessSessionCredentialsForTests();
  resetHarnessSessionKeysForTests();

  // Install the shipped arc-worker and arc-coding skills where the runtime resolves child skills.
  const installedWorkerSkill = playerOneConfigHomePath("skill-data", "arc-worker", "SKILL.md");
  fs.mkdirSync(path.dirname(installedWorkerSkill), { recursive: true });
  fs.copyFileSync(SHIPPED_ARC_WORKER, installedWorkerSkill);
  const installedCodingSkill = playerOneConfigHomePath("skill-data", "arc-coding", "SKILL.md");
  fs.mkdirSync(path.dirname(installedCodingSkill), { recursive: true });
  fs.copyFileSync(SHIPPED_ARC_CODING, installedCodingSkill);

  await setAgentHarness(defaultAgentHarnessRow("first-prompt-coder", "kimi"));
  await setAgentHarness(defaultAgentHarnessRow("arc-coder", "claude"));
  fs.mkdirSync(playerOneWorkspaceDir("first-prompt-coder"), { recursive: true });
  fs.mkdirSync(playerOneWorkspaceDir("arc-coder"), { recursive: true });

  await seedSessionRow("arc-manager", LEAD_KEY, {
    sessionId: "lead-1",
    updatedAt: Date.now(),
    label: `${DIVISION}:lead`,
    arcTeam: DIVISION,
    role: "manager",
    arcTeamsLed: [DIVISION],
  });

  const claudeDef: HarnessDefinition = {
    ...CLAUDE_HARNESS,
    acp: { ...CLAUDE_HARNESS.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath}` },
  };
  const firstPromptDef: HarnessDefinition = {
    ...KIMI_HARNESS,
    acp: { ...KIMI_HARNESS.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath}` },
  };
  runtime = new ArcHarnessRuntime({
    definitionOf: (agent) =>
      agent === "claude" ? claudeDef : agent === "kimi" ? firstPromptDef : undefined,
    sharedProcessCwd: () => scratch,
  });

  logRecords = [];
});

afterEach(async () => {
  await runtime.stop();
  resetHarnessSessionCredentialsForTests();
  resetHarnessSessionKeysForTests();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closePlayerOneDb();
  clearConfigCache();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("teammate-started harness workers in an arc", () => {
  it("delivers manager lines and arc-worker on Turn 1 for first-prompt harnesses (Antigravity path, via=first-prompt) and logs once", async () => {
    expect(ANTIGRAVITY_HARNESS.systemPrompt).toEqual({ via: "first-prompt" });
    expect(KIMI_HARNESS.systemPrompt).toEqual({ via: "first-prompt" });

    await seedSessionRow("first-prompt-coder", FIRST_PROMPT_KEY, {
      sessionId: "fp-1",
      updatedAt: Date.now(),
      spawnedBy: LEAD_KEY,
    });
    expect(
      await writeArcTeam({ sessionKey: FIRST_PROMPT_KEY, team: DIVISION, role: "worker" }),
    ).toBe(true);

    const manager = createManager();
    const init = await manager.initializeSession({
      cfg,
      sessionKey: FIRST_PROMPT_KEY,
      agent: "kimi",
      mode: "persistent",
    });
    expect(init.meta.handOverPending).toBe(true);
    expect(handOverLogs()).toHaveLength(0);

    await runTurn(manager, FIRST_PROMPT_KEY, "diagnose-task");

    expect(loggedAcp("session/new")[0]?.params.systemPrompt).toBeUndefined();
    const firstPrompt = JSON.stringify(loggedAcp("session/prompt")[0]?.params.prompt);
    expect(firstPrompt).toContain(`Your manager is \\"${DIVISION}:lead\\"`);
    expect(firstPrompt).toContain("<arc-worker skill>");
    expect(firstPrompt).toContain("# Working in an arc");
    expect(firstPrompt).toContain("<arc-coding skill>");
    expect(firstPrompt).toContain("## For the worker");
    expect(firstPrompt).toContain("Can it be solved here?");
    expect(firstPrompt).not.toContain("## For the lead");
    expect(firstPrompt).not.toContain("## For setup");
    expect(firstPrompt.indexOf("<arc-worker skill>")).toBeLessThan(
      firstPrompt.indexOf("<arc-coding skill>"),
    );
    expect(firstPrompt.indexOf("<arc-coding skill>")).toBeLessThan(
      firstPrompt.indexOf("diagnose-task"),
    );

    const hash = readAcpSessionEntry({ cfg, sessionKey: FIRST_PROMPT_KEY })?.acp?.handOverHash;
    expect(hash).toMatch(/^[a-f0-9]{32}$/);
    expect(handOverLogs()).toHaveLength(1);
    const line = handOverLogs()[0] ?? "";
    expect(line).toContain("evt=harness_hand_over");
    expect(line).toContain(`session=${FIRST_PROMPT_KEY}`);
    expect(line).toContain("via=first-prompt");
    expect(line).toContain(`hash=${hash}`);
    expect(line).toContain("inArc=true");
    expect(line).toContain("arcSkill=true");

    await runTurn(manager, FIRST_PROMPT_KEY, "second-turn");
    expect(handOverLogs()).toHaveLength(1);
    const secondPrompt = JSON.stringify(loggedAcp("session/prompt")[1]?.params.prompt);
    expect(secondPrompt).not.toContain("<arc-worker skill>");
  });

  it("delivers manager lines and arc-worker via systemPrompt for Claude Code and logs once", async () => {
    await seedSessionRow("arc-coder", CLAUDE_KEY, {
      sessionId: "claude-1",
      updatedAt: Date.now(),
      spawnedBy: LEAD_KEY,
    });
    expect(await writeArcTeam({ sessionKey: CLAUDE_KEY, team: DIVISION, role: "worker" })).toBe(
      true,
    );

    const manager = createManager();
    const init = await manager.initializeSession({
      cfg,
      sessionKey: CLAUDE_KEY,
      agent: "claude",
      mode: "persistent",
    });
    expect(init.meta.handOverPending).toBeUndefined();
    expect(init.meta.handOverHash).toMatch(/^[a-f0-9]{32}$/);

    expect(handOverLogs()).toHaveLength(1);
    const line = handOverLogs()[0] ?? "";
    expect(line).toContain("evt=harness_hand_over");
    expect(line).toContain(`session=${CLAUDE_KEY}`);
    expect(line).toContain("via=systemPrompt");
    expect(line).toContain(`hash=${init.meta.handOverHash}`);
    expect(line).toContain("inArc=true");
    expect(line).toContain("arcSkill=true");

    await runTurn(manager, CLAUDE_KEY, "review-pr");
    const sysPrompt = JSON.stringify(loggedAcp("session/new")[0]?.params.systemPrompt);
    expect(sysPrompt).toContain(`Your manager is \\"${DIVISION}:lead\\"`);
    expect(sysPrompt).toContain("<arc-worker skill>");
    expect(sysPrompt).toContain("# Working in an arc");
    expect(sysPrompt).toContain("<arc-coding skill>");
    expect(sysPrompt).toContain("## For the worker");
    expect(sysPrompt).not.toContain("## For the lead");
    expect(sysPrompt).not.toContain("## For setup");
    expect(sysPrompt.indexOf("<arc-worker skill>")).toBeLessThan(
      sysPrompt.indexOf("<arc-coding skill>"),
    );
    const firstPrompt = JSON.stringify(loggedAcp("session/prompt")[0]?.params.prompt);
    expect(firstPrompt).not.toContain("<arc-worker skill>");
    expect(firstPrompt).not.toContain("<arc-coding skill>");
    expect(handOverLogs()).toHaveLength(1);

    await runTurn(manager, CLAUDE_KEY, "follow-up");
    expect(handOverLogs()).toHaveLength(1);
  });

  it("re-sends the updated hand-over on resume when arc-coding's worker section changes", async () => {
    await seedSessionRow("arc-coder", CLAUDE_KEY, {
      sessionId: "claude-resume",
      updatedAt: Date.now(),
      spawnedBy: LEAD_KEY,
    });
    expect(await writeArcTeam({ sessionKey: CLAUDE_KEY, team: DIVISION, role: "worker" })).toBe(
      true,
    );

    const firstManager = createManager();
    const init = await firstManager.initializeSession({
      cfg,
      sessionKey: CLAUDE_KEY,
      agent: "claude",
      mode: "persistent",
    });
    const hashBefore = init.meta.handOverHash;
    expect(hashBefore).toMatch(/^[a-f0-9]{32}$/);
    await runTurn(firstManager, CLAUDE_KEY, "initial-work");

    // Edit arc-coding's "For the worker" section and simulate a restart resuming the stored session.
    const installedCodingSkill = playerOneConfigHomePath("skill-data", "arc-coding", "SKILL.md");
    const original = fs.readFileSync(installedCodingSkill, "utf8");
    const addedLine = "- **Canary coding rule:** never skip the merge-tree check.";
    fs.writeFileSync(
      installedCodingSkill,
      original.replace("## For setup", `${addedLine}\n\n## For setup`),
      "utf8",
    );

    const resumedManager = createManager();
    await runTurn(resumedManager, CLAUDE_KEY, "after-skill-update");

    const hashAfter = readAcpSessionEntry({ cfg, sessionKey: CLAUDE_KEY })?.acp?.handOverHash;
    expect(hashAfter).toMatch(/^[a-f0-9]{32}$/);
    expect(hashAfter).not.toBe(hashBefore);
    const resumedPrompt = JSON.stringify(loggedAcp("session/prompt").at(-1)?.params.prompt);
    expect(resumedPrompt).toContain("Your instructions have changed since this session started");
    expect(resumedPrompt).toContain(addedLine);
    expect(handOverLogs()).toHaveLength(2);
    expect(handOverLogs()[1]).toContain("via=first-prompt");
    expect(handOverLogs()[1]).toContain(`hash=${hashAfter}`);
  });

  it("delivers neither arc-worker nor arc-coding and logs inArc=false, arcSkill=false outside any arc", async () => {
    await seedSessionRow("first-prompt-coder", PLAIN_KEY, {
      sessionId: "fp-plain",
      updatedAt: Date.now(),
    });

    const manager = createManager();
    await manager.initializeSession({
      cfg,
      sessionKey: PLAIN_KEY,
      agent: "kimi",
      mode: "persistent",
    });
    await runTurn(manager, PLAIN_KEY, "plain-question");

    const firstPrompt = JSON.stringify(loggedAcp("session/prompt")[0]?.params.prompt);
    expect(firstPrompt).not.toContain("<arc-worker skill>");
    expect(firstPrompt).not.toContain("<arc-coding skill>");

    const hash = readAcpSessionEntry({ cfg, sessionKey: PLAIN_KEY })?.acp?.handOverHash;
    expect(hash).toMatch(/^[a-f0-9]{32}$/);
    expect(handOverLogs()).toHaveLength(1);
    const line = handOverLogs()[0] ?? "";
    expect(line).toContain(`session=${PLAIN_KEY}`);
    expect(line).toContain("via=first-prompt");
    expect(line).toContain(`hash=${hash}`);
    expect(line).toContain("inArc=false");
    expect(line).toContain("arcSkill=false");
  });
});
