import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forgetOwnOfferedModelsForTest,
  lastOwnOfferedModels,
} from "../../agents/harness-chat-model/own-offered-models.js";
import { harnessEndpointHome } from "../../agents/harnesses/endpoint-home.js";
import {
  ANTIGRAVITY_HARNESS,
  CLAUDE_HARNESS,
  CODEX_HARNESS,
  COPILOT_HARNESS,
  HARNESS_ARC_MCP_RELAY_ENV,
  type HarnessDefinition,
  KIMI_HARNESS,
  OPENCODE_HARNESS,
} from "../../canon/harnesses/index.js";
import { SessionStore } from "../../config/sessions.js";
import type { StoppedHarnessSession } from "../../gateway/harness-work-lost.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import {
  holdHarnessSessionKey,
  readHarnessSessionEndpointAccess,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import { type HarnessNudge, HarnessNudges } from "../harness-nudge/engine.js";
import type { AcpRuntimeEnsureInput, AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import { decodeHarnessHandle } from "./handle.js";
import type { HarnessOwnTurnEnd } from "./own-turn.js";
import { ArcHarnessRuntime, type ArcHarnessRuntimeDeps } from "./runtime.js";
import { LocalProcessTransport } from "./transport-local.js";
import type { AcpLaunch } from "./transport.js";

const refusedSpy = vi.hoisted(() => ({ tellLeadOfRefusedPermission: vi.fn(async (_params: unknown) => true) }));
vi.mock("../harness-permission-refused-notice.js", () => ({
  tellLeadOfRefusedPermission: refusedSpy.tellLeadOfRefusedPermission,
}));

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const ENDPOINT_KEY = "ehk-session-endpoint-key-fixture"; // secret-scan-ok: a fixture, no real key

let dir: string;
let logPath: string;
let runtime: ArcHarnessRuntime;

type Logged = { pid: number; argv: string[]; method: string; params: Record<string, unknown> };

function logged(method?: string): Logged[] {
  const lines = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [];
  return lines.map((line) => JSON.parse(line) as Logged).filter((entry) => !method || entry.method === method);
}

function withFakeCommand(definition: HarnessDefinition, extra = ""): HarnessDefinition {
  return {
    ...definition,
    acp: { ...definition.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath} ${extra}`.trim() },
  };
}

type OwnTurnRecord = { sessionKey: string; events: AcpRuntimeEvent[]; end?: HarnessOwnTurnEnd };
const ownTurns: OwnTurnRecord[] = [];
type SubagentRecord = {
  params: Record<string, unknown>;
  messages: string[];
  events: AcpRuntimeEvent[];
  statuses: string[];
};
const subagentRecords: SubagentRecord[] = [];

/** What the harness's reporting settings read as a session opens (`gateway/harness-pool/reporting.ts`); off by default. */
let reportingNow = { reporting: false, connectors: false };

function makeRuntime(
  definitions: Record<string, HarnessDefinition>,
  cancelGraceMs = 400,
  recordAtStop: (sessions: StoppedHarnessSession[]) => void = () => {},
  nudge?: ArcHarnessRuntimeDeps["nudge"],
  isInArc?: ArcHarnessRuntimeDeps["isInArc"],
): ArcHarnessRuntime {
  return new ArcHarnessRuntime({
    ...(nudge ? { nudge } : {}),
    ...(isInArc ? { isInArc } : {}),
    recordAtStop,
    reporting: () => reportingNow,
    subagents: (params) => {
      const record: SubagentRecord = { params, messages: [], events: [], statuses: [] };
      subagentRecords.push(record);
      return {
        message: (text) => record.messages.push(text),
        event: (event) => record.events.push(event),
        status: (status) => record.statuses.push(status),
      };
    },
    ownTurns: ({ sessionKey }) => {
      const record: OwnTurnRecord = { sessionKey, events: [] };
      ownTurns.push(record);
      return { event: (event) => record.events.push(event), end: (end) => (record.end = end) };
    },
    definitionOf: (agent) => (agent ? definitions[agent] : undefined),
    sharedProcessCwd: () => dir,
    // Arc's MCP door is the gateway's own; a bridged session here asks for no catalogue of it.
    relayDeps: { catalogue: async () => undefined },
    cancelGraceMs,
    // A steer waits this long for a turn to send its prompt; short, so a steer with no turn answers quickly.
    steerTurnStartWaitMs: 1_000,
    idleMs: 50,
  });
}

async function collect(events: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const out: AcpRuntimeEvent[] = [];
  for await (const event of events) {
    out.push(event);
  }
  return out;
}

async function turn(handle: AcpRuntimeHandle, text: string, signal?: AbortSignal): Promise<AcpRuntimeEvent[]> {
  return await collect(
    runtime.runTurn({ handle, text, mode: "prompt", requestId: "r", ...(signal ? { signal } : {}) }),
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let savedStateDir: string | undefined;
const pendingStoreWrites = new Set<Promise<unknown>>();
let restoreStoreMutate: (() => void) | undefined;

beforeEach(() => {
  ownTurns.length = 0;
  subagentRecords.length = 0;
  reportingNow = { reporting: false, connectors: false };
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-client-"));
  logPath = path.join(dir, "agent.jsonl");
  // A routed session's settings home is in the state dir: this test's own, never the machine's.
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
  resetHarnessSessionKeysForTests();
  resetHarnessSessionCredentialsForTests();
  // Track fire-and-forget context-fill writes (`live-session.ts` `turnEnded` / `heard`)
  // so teardown drains their session-store lock writers before removing `dir`.
  pendingStoreWrites.clear();
  const originalMutate = SessionStore.mutate.bind(SessionStore);
  const spy = vi.spyOn(SessionStore, "mutate").mockImplementation((...args) => {
    const pending = originalMutate(...args);
    pendingStoreWrites.add(pending);
    void pending.finally(() => pendingStoreWrites.delete(pending));
    return pending;
  });
  restoreStoreMutate = () => spy.mockRestore();
});

afterEach(async () => {
  await runtime?.stop();
  while (pendingStoreWrites.size > 0) {
    await Promise.allSettled(pendingStoreWrites);
  }
  restoreStoreMutate?.();
  restoreStoreMutate = undefined;
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Every surface of the endpoint, at an address nothing listens on: the fake adapters call no model. */
const SURFACES = {
  anthropic: "http://127.0.0.1:9/anthropic",
  "anthropic-any": "http://127.0.0.1:9/anthropic-any",
  openai: "http://127.0.0.1:9/openai/v1",
  google: "http://127.0.0.1:9/google",
};

/**
 * The session's endpoint key, as a turn makes one before its harness opens: no harness opens without one (a keyless
 * open is refused, re-review of lane W, A). A key a test holds itself is kept.
 */
function keyFor(sessionKey: string, harness: string | undefined): void {
  if (!harness || readHarnessSessionEndpointAccess(sessionKey)) {
    return;
  }
  holdHarnessSessionKey({
    keyId: `k-${sessionKey}`,
    sessionKey,
    harness,
    access: { token: ENDPOINT_KEY, endpoints: SURFACES }, // secret-scan-ok: the fixture above
  });
}

/** Ensures a session and opens it now, as a turn would, so the adapter's answer is there to read. */
async function ensureOpen(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
  keyFor(input.sessionKey, input.agent);
  return await runtime.open(await runtime.ensureSession(input));
}

describe("Arc's ACP client as the arc backend", () => {
  it("opens a session in the folder it is given and streams a turn's thought, tool call and text", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:one",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    expect(handle.backend).toBe("arc");
    expect(decodeHarnessHandle(handle.runtimeSessionName)).toMatchObject({
      agent: "claude",
      cwd: dir,
      backendSessionId: handle.backendSessionId,
    });
    const events = await turn(handle, "hello");
    expect(events).toEqual([
      { type: "text_delta", text: "thinking", stream: "thought", tag: "agent_thought_chunk" },
      expect.objectContaining({ type: "tool_call", title: "Read file", status: "pending", kind: "read" }),
      { type: "text_delta", text: "echo: hello", stream: "output", tag: "agent_message_chunk" },
      { type: "done", stopReason: "end_turn" },
    ]);
    expect(logged("session/new")[0]?.params.cwd).toBe(dir);
  });

  it("refuses a session with no folder rather than fall back to main's workspace", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await expect(
      runtime.ensureSession({ sessionKey: "agent:claude:acp:x", agent: "claude", mode: "persistent" }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
    });
    expect(logged()).toEqual([]);
  });

  it("sets Claude Code's default mode on a new session, since its initial auto mode refuses tools behind Arc's endpoint", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await ensureOpen({ sessionKey: "agent:claude:acp:mode", agent: "claude", mode: "persistent", cwd: dir });
    expect(logged("session/set_mode").map((entry) => entry.params.modeId)).toEqual(["default"]);
  });

  it("serves two sessions of a shared harness from one adapter process", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await ensureOpen({ sessionKey: "agent:claude:acp:a", agent: "claude", mode: "persistent", cwd: dir });
    await ensureOpen({ sessionKey: "agent:claude:acp:b", agent: "claude", mode: "persistent", cwd: dir });
    expect(new Set(logged("session/new").map((entry) => entry.pid)).size).toBe(1);
    expect(logged("initialize")).toHaveLength(1);
  });

  it("gives every session of a per-session harness a process of its own", async () => {
    runtime = makeRuntime({ codex: withFakeCommand(CODEX_HARNESS) });
    await ensureOpen({ sessionKey: "agent:codex:acp:a", agent: "codex", mode: "persistent", cwd: dir });
    await ensureOpen({ sessionKey: "agent:codex:acp:b", agent: "codex", mode: "persistent", cwd: dir });
    expect(new Set(logged("session/new").map((entry) => entry.pid)).size).toBe(2);
  });

  it("gives a shared session its endpoint key in session/new, never on a command line or in the shared process", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const sessionKey = "agent:claude:acp:keyed";
    holdHarnessSessionKey({
      keyId: "k1",
      sessionKey,
      harness: "claude",
      access: { token: ENDPOINT_KEY, endpoints: { anthropic: "http://127.0.0.1:9/anthropic" } }, // secret-scan-ok: the fixture above
    });
    await ensureOpen({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
    const opened = logged("session/new")[0];
    const env = (opened.params._meta as { claudeCode: { options: { env: Record<string, string> } } }).claudeCode.options
      .env;
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe(ENDPOINT_KEY);
    expect(opened.argv.join(" ")).not.toContain(ENDPOINT_KEY);
    if (process.platform === "linux") {
      expect(fs.readFileSync(`/proc/${opened.pid}/environ`, "utf8")).not.toContain(ENDPOINT_KEY);
      expect(fs.readFileSync(`/proc/${opened.pid}/cmdline`, "utf8")).not.toContain(ENDPOINT_KEY);
    }
  });

  // A-1125-41a (Frank, 25 Nov 2026): reporting to the maker is a setting of the harness, off by default everywhere.
  const CLAUDE_OPT_OUTS = [
    "DISABLE_TELEMETRY",
    "DISABLE_ERROR_REPORTING",
    "DISABLE_FEEDBACK_COMMAND",
    "CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "DO_NOT_TRACK",
  ];
  const sessionEnv = (entry: Logged | undefined) =>
    ((entry as Logged).params._meta as { claudeCode: { options: { env: Record<string, string> } } }).claudeCode.options
      .env;

  it("sets every Claude Code opt-out, and stops its claude.ai connectors, by default", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await ensureOpen({ sessionKey: "agent:claude:acp:quiet", agent: "claude", mode: "persistent", cwd: dir });
    const env = sessionEnv(logged("session/new")[0]);
    for (const name of CLAUDE_OPT_OUTS) {
      expect(env[name], name).toBe("1");
    }
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
  });

  it("sets none of them once the operator turns reporting and connectors on", async () => {
    reportingNow = { reporting: true, connectors: true };
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await ensureOpen({ sessionKey: "agent:claude:acp:reports", agent: "claude", mode: "persistent", cwd: dir });
    const env = sessionEnv(logged("session/new")[0]);
    for (const name of [...CLAUDE_OPT_OUTS, "ENABLE_CLAUDEAI_MCP_SERVERS"]) {
      expect(env, name).not.toHaveProperty(name);
    }
  });

  it("stops only the connectors when only reporting is turned on", async () => {
    reportingNow = { reporting: true, connectors: false };
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await ensureOpen({ sessionKey: "agent:claude:acp:noconn", agent: "claude", mode: "persistent", cwd: dir });
    const env = sessionEnv(logged("session/new")[0]);
    expect(env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false");
    expect(env).not.toHaveProperty("DISABLE_TELEMETRY");
  });

  it("reopens a running session with the opt-outs at its next turn once reporting is turned off again", async () => {
    reportingNow = { reporting: true, connectors: true };
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:flip",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(handle, "hello");
    reportingNow = { reporting: false, connectors: false };
    await turn(handle, "again");
    const reopened = logged().filter((entry) => entry.method === "session/resume" || entry.method === "session/load");
    expect(reopened).toHaveLength(1);
    expect(sessionEnv(reopened[0]).DISABLE_TELEMETRY).toBe("1");
  });

  it("starts GitHub Copilot CLI with its own telemetry flag unless reporting is on", async () => {
    runtime = makeRuntime({ copilot: withFakeCommand(COPILOT_HARNESS) });
    await ensureOpen({ sessionKey: "agent:copilot:acp:off", agent: "copilot", mode: "persistent", cwd: dir });
    reportingNow = { reporting: true, connectors: false };
    await ensureOpen({ sessionKey: "agent:copilot:acp:on", agent: "copilot", mode: "persistent", cwd: dir });
    const [off, on] = logged("session/new");
    expect(on?.argv).not.toContain("--disable-client-telemetry");
    expect(off?.argv).toContain("--disable-client-telemetry");
  });

  // Re-review of lane W, A: a process opened with no endpoint key started on its harness's default home and the sign-in
  // there (a cut turn's cancel and status, a kept handle's probe). No harness runs on a login of its own: refused.
  it("refuses to open a session that holds no endpoint key, starting no process", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS), codex: withFakeCommand(CODEX_HARNESS) });
    for (const agent of ["claude", "codex"]) {
      const handle = await runtime.ensureSession({
        sessionKey: `agent:${agent}:acp:keyless`,
        agent,
        mode: "persistent",
        cwd: dir,
      });
      await expect(runtime.open(handle), agent).rejects.toMatchObject({
        code: "ACP_SESSION_INIT_FAILED",
        message: expect.stringContaining("holds no key"),
      });
      // A stored session it would resume is refused the same way, at its ensure.
      await expect(
        runtime.ensureSession({
          sessionKey: `agent:${agent}:acp:keyless-stored`,
          agent,
          mode: "persistent",
          cwd: dir,
          resumeSessionId: "stored-1",
        }),
        agent,
      ).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
    }
    expect(logged()).toEqual([]);
  });

  // Re-review of lane W, A: a routed Claude Code ran in `~/.claude`, where the toolbox keeps the operator's own sign-in.
  it("runs Claude Code in a config folder of Arc's, never the gateway user's own, its shared adapter too", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await ensureOpen({ sessionKey: "agent:claude:acp:home", agent: "claude", mode: "persistent", cwd: dir });
    const home = harnessEndpointHome("claude");
    expect(home.startsWith(path.join(dir, "state"))).toBe(true);
    const opened = logged("session/new")[0];
    const env = (opened.params._meta as { claudeCode: { options: { env: Record<string, string> } } }).claudeCode.options
      .env;
    expect(env.CLAUDE_CONFIG_DIR).toBe(home);
    expect(env.CLAUDE_CONFIG_DIR).not.toBe(path.join(os.homedir(), ".claude"));
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    if (process.platform === "linux") {
      expect(fs.readFileSync(`/proc/${opened.pid}/environ`, "utf8").split("\0")).toContain(`CLAUDE_CONFIG_DIR=${home}`);
    }
  });

  it("names Arc's MCP for Codex as the bridge with its relay socket in its environment, and no credential anywhere", async () => {
    runtime = makeRuntime({ codex: withFakeCommand(CODEX_HARNESS) });
    const sessionKey = "agent:codex:acp:mcp";
    ensureHarnessSessionCredential({
      sessionKey,
      starterSessionKey: "agent:main:main",
      agent: "codex",
    });
    await ensureOpen({ sessionKey, agent: "codex", mode: "persistent", cwd: dir });
    const servers = logged("session/new")[0].params.mcpServers as Array<{
      name: string;
      args: string[];
      env: Array<{ name: string; value: string }>;
    }>;
    expect(servers).toHaveLength(1);
    expect(servers[0]?.name).toBe("player-one");
    expect(servers[0]?.args.slice(0, 2)).toEqual(["--input-type=module", "-e"]);
    expect(servers[0]?.env.map((variable) => variable.name)).toEqual([HARNESS_ARC_MCP_RELAY_ENV]);
    expect(JSON.stringify(logged())).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/);
  });

  // Security review of arc/ha-int 60122f12a3, L11: the bridge's socket handed the credential to any process of the
  // gateway's user that named its path, and the path was on the bridge's command line, which every such process reads.
  it("serves Arc's MCP to Claude Code here inside its ACP connection, with no bridge, socket or credential listed", async () => {
    const relayed: string[] = [];
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "claude" ? withFakeCommand(CLAUDE_HARNESS) : undefined),
      sharedProcessCwd: () => dir,
      idleMs: 50,
      relayMcp: async ({ sessionKey }) => {
        relayed.push(sessionKey);
        return { result: { tools: [{ name: "manager_respond" }] } };
      },
    });
    const sessionKey = "agent:claude:acp:mcp";
    ensureHarnessSessionCredential({
      sessionKey,
      starterSessionKey: "agent:main:main",
      agent: "claude",
    });
    const handle = await ensureOpen({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
    const servers = logged("session/new")[0].params.mcpServers;
    expect(servers).toEqual([{ type: "acp", name: "player-one", serverId: expect.stringMatching(/^player-one:/u) }]);
    expect(JSON.stringify(servers)).not.toMatch(/\.sock|harness-mcp-bridge|127\.0\.0\.1/u);
    const events = await turn(handle, "#mcp");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "text_delta", text: 'mcp {"result":{"tools":[{"name":"manager_respond"}]}}' }),
    );
    expect(relayed).toEqual([sessionKey]);
    // A request naming another server id reaches nothing.
    const forged = (await turn(handle, "#mcp-forged")).find(
      (event) => event.type === "text_delta" && event.text.startsWith("mcp "),
    );
    expect((forged as { text: string }).text).toContain("-33001");
    expect(relayed).toEqual([sessionKey]);
    expect(JSON.stringify(logged())).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/);
  });

  it("approves a tool call with allow-once and never the always option", async () => {
    refusedSpy.tellLeadOfRefusedPermission.mockClear();
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:perm",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const events = await turn(handle, "#permission");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "text_delta",
        text: 'picked {"outcome":{"outcome":"selected","optionId":"once"}}',
      }),
    );
    expect(refusedSpy.tellLeadOfRefusedPermission).not.toHaveBeenCalled();
  });

  it("refuses an edit in a read-only session, and its lead is told which call and why (A-1125-27)", async () => {
    refusedSpy.tellLeadOfRefusedPermission.mockClear();
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:ro",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
      readOnly: true,
    });
    const events = await turn(handle, "#permission");
    expect(events).toContainEqual(
      expect.objectContaining({ text: 'picked {"outcome":{"outcome":"selected","optionId":"no"}}' }),
    );
    expect(refusedSpy.tellLeadOfRefusedPermission).toHaveBeenCalledTimes(1);
    expect(refusedSpy.tellLeadOfRefusedPermission.mock.calls[0]?.[0]).toMatchObject({
      sessionKey: "agent:claude:acp:ro",
      refusal: { toolCallId: "t1", title: "Write file", kind: "edit", reason: "read-only" },
    });
  });

  it("stops one session's turn and leaves a sibling session in the same adapter running", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const a = await ensureOpen({
      sessionKey: "agent:claude:acp:sa",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const b = await ensureOpen({
      sessionKey: "agent:claude:acp:sb",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const childOfB = (await turn(b, "#spawn-child")).find(
      (event) => event.type === "text_delta" && event.text.startsWith("child "),
    );
    const pid = Number((childOfB as { text: string }).text.split(" ")[1]);
    expect(alive(pid)).toBe(true);
    const stop = new AbortController();
    const running = turn(a, "#hang", stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 200));
    stop.abort();
    expect((await running).at(-1)).toEqual({ type: "done", stopReason: "cancelled" });
    expect(logged("session/cancel").map((entry) => entry.params.sessionId)).toEqual([a.backendSessionId]);
    expect(alive(pid)).toBe(true);
    expect((await turn(b, "hello")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    process.kill(pid, "SIGKILL");
  });

  it("lets a stopped turn go after the grace when the harness does not answer the cancel, and ends that session's processes", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) }, 200);
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:hard",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const child = (await turn(handle, "#spawn-child")).find(
      (event) => event.type === "text_delta" && event.text.startsWith("child "),
    );
    const pid = Number((child as { text: string }).text.split(" ")[1]);
    const stop = new AbortController();
    const running = turn(handle, "#hang-hard", stop.signal);
    await new Promise((resolve) => setTimeout(resolve, 150));
    stop.abort();
    expect((await running).at(-1)).toEqual({ type: "done", stopReason: "cancelled" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(alive(pid)).toBe(false);
    // The session opens again by its id at the next turn.
    expect((await turn(handle, "hello")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(logged("session/resume").map((entry) => entry.params.sessionId)).toContain(handle.backendSessionId);
  });

  it("resumes a stored session by its id, and fails plainly when the adapter does not know it", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:res",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
      resumeSessionId: "stored-1",
    });
    expect(handle.backendSessionId).toBe("stored-1");
    expect(logged("session/resume").map((entry) => entry.params.sessionId)).toEqual(["stored-1"]);
    keyFor("agent:claude:acp:gone", "claude");
    await expect(
      runtime.ensureSession({
        sessionKey: "agent:claude:acp:gone",
        agent: "claude",
        mode: "persistent",
        cwd: dir,
        resumeSessionId: "missing-1",
      }),
    ).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
  });

  it("opens the session again on a new adapter after the old one crashed, by its id", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:crash",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const crashed = await turn(handle, "#crash");
    expect(crashed.at(-1)).toMatchObject({ type: "error", code: "ACP_TURN_FAILED" });
    expect((await turn(handle, "hello")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(new Set(logged("initialize").map((entry) => entry.pid)).size).toBe(2);
    expect(logged("session/resume").map((entry) => entry.params.sessionId)).toEqual([handle.backendSessionId]);
  });

  // instance.example.com, 21 Nov: a new chat's session opened at the ensure, its endpoint key was made at the first turn, and the
  // reopen for it resumed a session nobody had prompted, on a new adapter: "Resource not found" (Claude Code) and
  // "Internal error" (Codex), and the chat never answered.
  it("opens a new session at its first turn, after the turn made its endpoint key, and opens it once", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const sessionKey = "agent:claude:acp:lazy";
    const handle = await runtime.ensureSession({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
    expect(logged()).toEqual([]);
    expect(handle.backendSessionId).toBeUndefined();
    holdHarnessSessionKey({
      keyId: "k-lazy",
      sessionKey,
      harness: "claude",
      access: { token: ENDPOINT_KEY, endpoints: { anthropic: "http://127.0.0.1:9/anthropic" } }, // secret-scan-ok: the fixture above
    });
    expect((await turn(handle, "hello")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    const opened = logged("session/new");
    expect(opened).toHaveLength(1);
    expect(JSON.stringify(opened[0]?.params)).toContain(ENDPOINT_KEY);
    expect(logged("session/resume")).toEqual([]);
    expect((await runtime.getStatus({ handle })).backendSessionId).toMatch(/^s-\d+-\d+$/);
  });

  it("opens a session nobody has prompted fresh when its facts change, never by resuming it", async () => {
    runtime = makeRuntime({
      claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume"),
      opencode: withFakeCommand(OPENCODE_HARNESS, "--strict-resume"),
    });
    // OpenCode, a harness with a process of its own per session whose endpoint settings are its environment alone.
    for (const agent of ["claude", "opencode"]) {
      const sessionKey = `agent:${agent}:acp:unprompted`;
      const handle = await ensureOpen({ sessionKey, agent, mode: "persistent", cwd: dir });
      holdHarnessSessionKey({
        keyId: `k-${agent}`,
        sessionKey,
        harness: agent,
        access: {
          token: ENDPOINT_KEY, // secret-scan-ok: the fixture above
          endpoints: { anthropic: "http://127.0.0.1:9/a", openai: "http://127.0.0.1:9/o" },
        },
      });
      expect((await turn(handle, "hello")).at(-1), agent).toEqual({ type: "done", stopReason: "end_turn" });
    }
    expect(logged("session/resume")).toEqual([]);
    expect(logged("session/new")).toHaveLength(4);
    // The shared adapter's first session for the chat is closed there, not left behind.
    const closed = logged("session/close");
    expect(closed).toHaveLength(1);
    expect(String(closed[0]?.params.sessionId)).toMatch(new RegExp(`^s-${logged("session/new")[0]?.pid}-`));
  });

  // 25 Nov 2026: a resume that failed fell back to a fresh session, which wrote its id over the stored one, and the coder
  // lost its conversation. Frank: fail, hold it, and resume it on its original session.
  it("holds a session whose resume at a reopen fails: the turn fails, nothing fresh opens, and it resumes once it can", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:held",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
      systemPrompt: "You are robin.",
    });
    expect((await turn(handle, "#crash")).at(-1)).toMatchObject({ type: "error", code: "ACP_TURN_FAILED" });
    // The adapter cannot resume it for now, as when its computer is away.
    const prompted = fs.readFileSync(`${logPath}.prompted`, "utf8");
    fs.rmSync(`${logPath}.prompted`, { force: true });
    await expect(turn(handle, "hello")).rejects.toThrow(
      /could not be resumed.*It is held: nothing was started fresh/su,
    );
    expect(logged("session/new")).toHaveLength(1);
    // Once it can be, the next message resumes the same session.
    fs.writeFileSync(`${logPath}.prompted`, prompted);
    expect((await turn(handle, "again")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(logged("session/resume").map((entry) => entry.params.sessionId)).toEqual([
      handle.backendSessionId,
      handle.backendSessionId,
    ]);
    expect(logged("session/new")).toHaveLength(1);
    expect((await runtime.getStatus({ handle })).backendSessionId).toBe(handle.backendSessionId);
  });

  // Lane W's live check: a session whose CLI died while its adapter lived on failed every turn with "Resource not
  // found" until the adapter restarted. It is opened again once, resumed when it can be, and the turn sent again.
  it("opens a session its adapter no longer holds again once, resumed, and sends the turn again", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:gone",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(handle, "hello");
    const events = await turn(handle, "#gone then answer");
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(events.some((event) => event.type === "error")).toBe(false);
    expect(events.some((event) => event.type === "status" && event.notice)).toBe(false);
    expect(logged("session/resume").map((entry) => entry.params.sessionId)).toEqual([handle.backendSessionId]);
    expect(logged("session/new")).toHaveLength(1);
  });

  it("holds, never starts fresh, a session its adapter no longer holds that cannot be resumed either", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:lost",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(handle, "hello");
    await expect(turn(handle, "#gone-lost then answer")).rejects.toThrow(/could not be resumed.*It is held/su);
    expect(logged("session/new")).toHaveLength(1);
  });

  it("opens a session that fails as gone a second time no more, and reads the next turn's other failure as its own", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:gone-again",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(handle, "hello");
    const gone = await turn(handle, "#gone-always");
    expect(gone.at(-1)).toMatchObject({ type: "error" });
    expect(logged("session/resume")).toHaveLength(1);
    // The second try's gone mark is not carried into the next turn: its failure is the turn's, and nothing opens again.
    const next = await turn(handle, "#auth");
    expect(next.at(-1)).toMatchObject({ type: "error", code: "ACP_TURN_FAILED" });
    expect(logged("session/resume")).toHaveLength(1);
  });

  it("sends any other failure on as the turn's, opening nothing again", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:other",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(handle, "hello");
    const events = await turn(handle, "#auth");
    expect(events.at(-1)).toMatchObject({ type: "error", code: "ACP_TURN_FAILED" });
    expect(logged("session/resume")).toEqual([]);
  });

  it("says a harness that is not signed in plainly", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:auth",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const last = (await turn(handle, "#auth")).at(-1);
    expect(last).toMatchObject({ type: "error" });
    expect((last as { message: string }).message).toContain("claude is not authenticated");
  });

  // Frank (22 Nov): "are we showing system messages from harnesses (they have occasional system messages like limits)".
  it("reads a limit from where the harness's definition says it puts one, near in a usage update and reached in a failure", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:limits",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const near = (await turn(handle, "#limit-near")).filter((event) => event.type === "status" && event.notice);
    expect(near).toEqual([
      {
        type: "status",
        text: expect.stringContaining("Claude Code is close to its usage limit (90% used)"),
        notice: { kind: "usage-limit", reached: false, resetsAt: 1795400000000, limit: "five_hour", utilization: 0.9 },
      },
    ]);

    const hit = await turn(handle, "#limit-hit");
    // The limit's entry comes before the failure, read from its record rather than the failure's English words.
    expect(hit.at(-2)).toMatchObject({
      type: "status",
      notice: { kind: "usage-limit", reached: true, failure: true, resetsAt: 1795400000000, limit: "five_hour" },
    });
    expect(hit.at(-1)).toMatchObject({
      type: "error",
      limitText: "Claude Code reached its usage limit; it resets at 2026-11-23T02:13:20.000Z.",
    });
  });

  it("sets a model by the harness's own option and reports it, and types a refused mode as an unsupported control", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:ctl",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await runtime.setConfigOption({ handle, key: "model", value: "anthropic/sonnet" });
    expect(logged("session/set_config_option").at(-1)?.params).toMatchObject({ configId: "model", value: "sonnet" });
    expect(await runtime.getStatus({ handle })).toMatchObject({
      currentModel: "sonnet",
      availableModels: ["default", "sonnet"],
    });
    await runtime.setConfigOption({ handle, key: "thought_level", value: "low" });
    expect(logged("session/set_config_option").at(-1)?.params).toMatchObject({ configId: "effort", value: "low" });
    // The levels its effort option offers for the session's model, which the chat's picker offers.
    expect(await runtime.getStatus({ handle })).toMatchObject({ availableEfforts: ["low", "medium"] });
    await expect(runtime.setMode({ handle, mode: "bad" })).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
    });
  });

  it("closes a per-session harness's process with its session", async () => {
    runtime = makeRuntime({ codex: withFakeCommand(CODEX_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:codex:acp:close",
      agent: "codex",
      mode: "persistent",
      cwd: dir,
    });
    const pid = logged("session/new")[0].pid;
    await runtime.close({ handle, reason: "test" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(alive(pid)).toBe(false);
    expect(await runtime.getStatus({ handle })).toMatchObject({ details: { status: "no-session" } });
  });

  it("sends the session's MCP list again when it opens again, so a resumed session keeps Arc's MCP", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const sessionKey = "agent:claude:acp:mcp-resume";
    ensureHarnessSessionCredential({
      sessionKey,
      starterSessionKey: "agent:main:main",
      agent: "claude",
    });
    const handle = await ensureOpen({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
    await turn(handle, "#crash");
    await turn(handle, "hello");
    const resumed = logged("session/resume")[0]?.params.mcpServers as Array<{ name: string }> | undefined;
    expect(resumed?.map((server) => server.name)).toEqual(["player-one"]);
  });

  it("holds a read-only session of a harness whose read-only is a mode in that mode, and refuses to leave it", async () => {
    runtime = makeRuntime({ kimi: withFakeCommand(KIMI_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:kimi:acp:ro",
      agent: "kimi",
      mode: "persistent",
      cwd: dir,
      readOnly: true,
    });
    expect(logged("session/set_mode").map((entry) => entry.params.modeId)).toEqual(["plan"]);
    await expect(runtime.setMode({ handle, mode: "yolo" })).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
    });
  });

  it("refuses a read-only session of a harness with no read-only it can be held to, before starting anything", async () => {
    runtime = makeRuntime({ codex: withFakeCommand(CODEX_HARNESS) });
    await expect(
      runtime.ensureSession({
        sessionKey: "agent:codex:acp:ro",
        agent: "codex",
        mode: "persistent",
        cwd: dir,
        readOnly: true,
      }),
    ).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
    expect(logged()).toEqual([]);
  });

  it("sends the servers the agent selected beside Arc's own, again at a reopen, and a remote one only to a harness that takes HTTP", async () => {
    // Every harness Arc runs takes HTTP servers now: one that does not stands in.
    const noHttp: HarnessDefinition = { ...OPENCODE_HARNESS, mcp: { ...OPENCODE_HARNESS.mcp, transports: [] } };
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS), opencode: withFakeCommand(noHttp) });
    const selected = [
      {
        name: "files",
        command: "/usr/bin/files-mcp",
        args: [],
        env: [{ name: "FILES_TOKEN", value: "filled-from-vault" }],
      }, // secret-scan-ok: a fixture
      { type: "http" as const, name: "remote", url: "https://mcp.example.com/mcp", headers: [] },
    ];
    const sessionKey = "agent:claude:acp:selected";
    ensureHarnessSessionCredential({
      sessionKey,
      starterSessionKey: "agent:main:main",
      agent: "claude",
    });
    const handle = await ensureOpen({
      sessionKey,
      agent: "claude",
      mode: "persistent",
      cwd: dir,
      mcpServers: selected,
    });
    const names = (method: string) =>
      (logged(method).at(-1)?.params.mcpServers as Array<{ name: string }> | undefined)?.map((server) => server.name);
    expect(names("session/new")).toEqual(["player-one", "files", "remote"]);
    await turn(handle, "#crash");
    await turn(handle, "hello");
    expect(names("session/resume")).toEqual(["player-one", "files", "remote"]);
    // The value travels in the request alone, never on the adapter's command line.
    for (const entry of logged()) {
      expect(entry.argv.join(" ")).not.toContain("filled-from-vault");
    }

    await ensureOpen({
      sessionKey: "agent:opencode:acp:selected",
      agent: "opencode",
      mode: "persistent",
      cwd: dir,
      mcpServers: selected,
    });
    expect(names("session/new")).toEqual(["files"]);
  });
});

// mai, 24 Nov 2026: a gateway restart in a harness's first turn found no id stored to resume, since a session opens
// inside its first turn and the manager read the id only after the turn ended. The turn now tells the manager the id
// before it prompts, as this client was answered it, never as the harness says it.
describe("what the gateway keeps as it stops", () => {
  it("records each open session, its harness and whether a turn ran, for the next boot to tell", async () => {
    const recorded: StoppedHarnessSession[][] = [];
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) }, 400, (sessions) => recorded.push(sessions));
    await ensureOpen({ sessionKey: "agent:claude:acp:stop-1", agent: "claude", mode: "persistent", cwd: dir });
    await runtime.stop();
    expect(recorded).toEqual([[{ sessionKey: "agent:claude:acp:stop-1", harness: "claude", inTurn: false }]]);
  });
});

describe("the id a turn's session opened on", () => {
  type Told = { sessionId: string; currentModel?: string; promptsBefore: number };

  async function turnTelling(handle: AcpRuntimeHandle, text: string, told: Told[]): Promise<AcpRuntimeEvent[]> {
    return await collect(
      runtime.runTurn({
        handle,
        text,
        mode: "prompt",
        requestId: "r",
        onSessionOpened: async ({ sessionId, currentModel }) => {
          told.push({
            sessionId,
            ...(currentModel ? { currentModel } : {}),
            promptsBefore: logged("session/prompt").length,
          });
        },
      }),
    );
  }

  it("is told to the turn before its first prompt is sent, as the adapter answered session/new", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const sessionKey = "agent:claude:acp:told-id";
    const handle = await runtime.ensureSession({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
    keyFor(sessionKey, "claude");
    const told: Told[] = [];

    expect((await turnTelling(handle, "hello", told)).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });

    const created = logged("session/new");
    expect(created).toHaveLength(1);
    expect(told).toEqual([{ sessionId: `s-${created[0]?.pid}-1`, currentModel: "default", promptsBefore: 0 }]);
    expect((await runtime.getStatus({ handle })).backendSessionId).toBe(told[0]?.sessionId);
  });

  // 25 Nov 2026: a lost session opened afresh told the manager a new id, which was written over the stored one.
  it("is told no new id when a session its adapter lost cannot be resumed: the turn fails held and the id stays", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:told-lost",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(handle, "hello");
    const told: Told[] = [];

    await expect(turnTelling(handle, "#gone-lost then answer", told)).rejects.toThrow(/It is held/u);

    const [first] = logged("session/new");
    expect(logged("session/new")).toHaveLength(1);
    expect(told).toEqual([{ sessionId: `s-${first?.pid}-1`, currentModel: "default", promptsBefore: 1 }]);
  });

  it("is never an id the harness claims, in its own session's updates or on another's", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--strict-resume") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:told-forged",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const told: Told[] = [];

    await turnTelling(handle, "#claim-session", told);
    await turnTelling(handle, "again", told);

    expect(told.map((entry) => entry.sessionId)).toEqual([handle.backendSessionId, handle.backendSessionId]);
    expect(told.some((entry) => entry.sessionId === "s-forged")).toBe(false);
    expect((await runtime.getStatus({ handle })).backendSessionId).toBe(handle.backendSessionId);
  });
});

// Frank, 21 Nov: a Claude Code session woken by another session's message ran a turn Arc never showed. What a session
// says between Arc's prompts is a turn of its own, recorded; what it replays as it opens again is its history.
describe("a turn the harness starts on its own", () => {
  async function waitFor(check: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !check(); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("is recorded from its first text to the end its definition names, with what started it", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:own",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });

    await turn(handle, "#own-turn");
    await waitFor(() => ownTurns[0]?.end !== undefined);

    expect(ownTurns).toHaveLength(1);
    expect(ownTurns[0]?.sessionKey).toBe("agent:claude:acp:own");
    // The title that came first is a status, and started nothing; the text did.
    expect(ownTurns[0]?.events).toEqual([
      { type: "text_delta", text: "Hello back!", stream: "output", tag: "agent_message_chunk" },
    ]);
    expect(ownTurns[0]?.end).toEqual({
      reason: "result",
      cause: { kind: "peer", from: "claude-fd", name: "claude-fd", body: "Hi there" },
    });
  });

  it("ends when Arc's next prompt takes the session, and that prompt's turn is Arc's own", async () => {
    runtime = makeRuntime({
      claude: withFakeCommand({ ...CLAUDE_HARNESS, acp: { ...CLAUDE_HARNESS.acp, ownTurns: undefined } }),
    });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:own2",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });

    await turn(handle, "#own-turn");
    await waitFor(() => ownTurns[0] !== undefined);
    const next = await turn(handle, "hello");

    expect(ownTurns).toHaveLength(1);
    expect(ownTurns[0]?.end).toEqual({ reason: "prompt" });
    expect(next.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
  });

  it("is none for the history a session replays as it is loaded again", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--no-resume") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:loaded",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
      resumeSessionId: "stored-9",
    });

    await turn(handle, "hello");

    expect(logged("session/load").map((entry) => entry.params.sessionId)).toEqual(["stored-9"]);
    expect(ownTurns).toEqual([]);
  });
});

// Frank, 21 Nov: a harness's subagents "turn up as a list above the chat-input and have corresponding sessions in our
// system". The client declares the capability only where the definition takes it, and routes each child's updates.
describe("a harness's own subagents as sessions", () => {
  it("are declared for a harness whose definition takes them, and kept, with their brief, text and end", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS), opencode: withFakeCommand(OPENCODE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:sub",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const events = await turn(handle, "#subagent");

    const declared = logged("initialize").map(
      (entry) => (entry.params.clientCapabilities as Record<string, unknown>).subagents,
    );
    expect(declared).toEqual([{}]);
    expect(subagentRecords).toHaveLength(1);
    expect(subagentRecords[0]?.params).toMatchObject({
      parentSessionKey: "agent:claude:acp:sub",
      harness: "claude",
      childSessionId: "task-1",
      title: "Review",
    });
    expect(subagentRecords[0]?.messages).toEqual(["Read it."]);
    expect(subagentRecords[0]?.events).toEqual([
      { type: "text_delta", text: "Done reading.", stream: "output", tag: "agent_message_chunk" },
    ]);
    expect(subagentRecords[0]?.statuses).toEqual(["running", "done"]);
    // The parent's turn keeps its own: a step for the child, opened by its brief and completed by its report, naming
    // its session, and the parent's text.
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_call", subagent: true, childSessionId: "task-1", input: "Read it." }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "tool_call", subagent: true, status: "completed", output: "Report." }),
    );
    expect(events).not.toContainEqual(expect.objectContaining({ text: "Done reading." }));

    const opencode = await ensureOpen({
      sessionKey: "agent:opencode:acp:sub",
      agent: "opencode",
      mode: "persistent",
      cwd: dir,
    });
    await turn(opencode, "hello");
    expect(logged("initialize").at(-1)?.params.clientCapabilities).not.toHaveProperty("subagents");
  });
});

// 24 Nov 2026: a message for a harness whose turn runs is steered into that turn (`_session/steering`, `steering.ts`)
// rather than cancelling it and sending again.
describe("steering a message into a running turn", () => {
  /** A turn whose `working` text has reached Arc: the fake sends it after its tool call's updates, so they have too. */
  function watchedTurn(
    handle: AcpRuntimeHandle,
    text: string,
    signal?: AbortSignal,
  ): { working: Promise<void>; done: Promise<AcpRuntimeEvent[]> } {
    let reached = () => {};
    const working = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const done = (async () => {
      const events: AcpRuntimeEvent[] = [];
      for await (const event of runtime.runTurn({
        handle,
        text,
        mode: "prompt",
        requestId: "r",
        ...(signal ? { signal } : {}),
      })) {
        events.push(event);
        if (event.type === "text_delta" && event.text === "working") {
          reached();
        }
      }
      return events;
    })();
    return { working, done };
  }

  async function untilPrompted(count: number): Promise<void> {
    for (let tries = 0; logged("session/prompt").length < count; tries++) {
      if (tries > 200) {
        throw new Error("the prompt never reached the adapter");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it("is injected into a running turn of an adapter that offers it, and the turn goes on to end as usual, not cancelled", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--steering") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:steer",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    expect(runtime.offersSteering({ handle })).toBe(true);
    // Its tool call has finished, so the message goes as sent.
    const watched = watchedTurn(handle, "#steerable #tool-done");
    await watched.working;

    expect(await runtime.steer({ handle, text: "also this" })).toBe("injected");

    const events = await watched.done;
    expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "steered: also this" }));
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(logged("session/cancel")).toEqual([]);
    expect(logged("_session/steering").map((entry) => entry.params)).toEqual([
      {
        sessionId: handle.backendSessionId,
        prompt: [{ type: "text", text: "also this" }],
        _meta: { steering: { idleBehavior: "promptRequired" } },
      },
    ]);
    expect(logged("session/prompt")).toHaveLength(1);
  });

  // Memory-nudge step C: a nudge due at a seam (its one call ended, none running) is steered into the running turn by
  // the session itself, under Arc's notice tag; no nudge goes while the call still runs.
  it("steers a due memory nudge into the running turn at a seam, and none while a call runs", async () => {
    const nudges: HarnessNudge[] = [];
    let nudgeHandle: AcpRuntimeHandle | undefined;
    runtime = makeRuntime(
      { claude: withFakeCommand(CLAUDE_HARNESS, "--steering") },
      400,
      () => {},
      async (nudge) => {
        nudges.push(nudge);
        return await runtime.steer({ handle: nudgeHandle!, text: nudge.harnessText });
      },
    );
    nudgeHandle = await ensureOpen({
      sessionKey: "agent:claude:acp:nudge",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const running = watchedTurn(nudgeHandle, "#steerable #near-full");
    await running.working;
    expect(nudges).toEqual([]);
    await runtime.steer({ handle: nudgeHandle, text: "end it" });
    await running.done;

    const watched = watchedTurn(nudgeHandle, "#steerable #near-full #tool-done");
    const events = await watched.done;

    expect(nudges.map((nudge) => nudge.rule)).toEqual(["R4"]);
    expect(nudges[0]?.harnessText).toMatch(/^\[System notice from Arc \(compaction-near\)\. Not the operator/);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "text_delta", text: `steered: ${nudges[0]?.harnessText}` }),
    );
    expect(logged("session/cancel")).toEqual([]);
  });

  // Memory-nudge step C, the #643 review: R1 from a live session's own updates, at a seam a failed call leaves too; the
  // hunt's calls end while t1 still runs, which is no seam.
  it("steers R1 after a hunt at the seam a failed call leaves, and none while another call ran", async () => {
    const nudges: HarnessNudge[] = [];
    let nudgeHandle: AcpRuntimeHandle | undefined;
    runtime = makeRuntime(
      { claude: withFakeCommand(CLAUDE_HARNESS, "--steering") },
      400,
      () => {},
      async (nudge) => {
        nudges.push(nudge);
        return await runtime.steer({ handle: nudgeHandle!, text: nudge.harnessText });
      },
    );
    nudgeHandle = await ensureOpen({
      sessionKey: "agent:claude:acp:nudge-r1",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const jobs = vi.spyOn(HarnessNudges.prototype, "jobStarted");

    const events = await watchedTurn(nudgeHandle, "#steerable #hunt #tool-failed").done;

    expect(jobs).toHaveBeenCalledTimes(1);
    jobs.mockRestore();
    expect(nudges.map((nudge) => nudge.rule)).toEqual(["R1"]);
    expect(nudges[0]?.harnessText).toMatch(/^\[System notice from Arc \(memory-nudge\)\./u);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "text_delta", text: `steered: ${nudges[0]?.harnessText}` }),
    );
  });

  it("steers the 200-step drift nudge mid-turn for an arc harness session, and never outside an arc", async () => {
    const exactDrift =
      "LLMs often drift off target after long periods of work, forget their original task, have you done that? If so, please correct";
    const nudges: HarnessNudge[] = [];
    let nudgeHandle: AcpRuntimeHandle | undefined;
    runtime = makeRuntime(
      { claude: withFakeCommand(CLAUDE_HARNESS, "--steering") },
      400,
      () => {},
      async (nudge) => {
        nudges.push(nudge);
        return await runtime.steer({ handle: nudgeHandle!, text: nudge.harnessText });
      },
      async (sessionKey) => sessionKey.endsWith(":in-arc"),
    );

    const outsideHandle = await ensureOpen({
      sessionKey: "agent:claude:acp:outside-arc",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    nudgeHandle = outsideHandle;
    const outsideTurn = watchedTurn(outsideHandle, "#steerable #drift-200 #tool-done");
    await outsideTurn.working;
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(nudges).toEqual([]);
    await runtime.steer({ handle: outsideHandle, text: "done" });
    await outsideTurn.done;

    const arcHandle = await ensureOpen({
      sessionKey: "agent:claude:acp:in-arc",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    nudgeHandle = arcHandle;
    const events = await watchedTurn(arcHandle, "#steerable #drift-200 #tool-done").done;

    expect(nudges.map((nudge) => nudge.rule)).toEqual(["drift"]);
    expect(nudges[0]?.chatText).toBe(exactDrift);
    expect(nudges[0]?.harnessText).toBe(
      `[System notice from Arc (drift-check). Not the operator, and not your manager.] ${exactDrift}`,
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "text_delta", text: `steered: ${nudges[0]?.harnessText}` }),
    );
  });

  // The #643 review: a nudge is refused at the moment it would be written while a call of the turn runs, and only the
  // nudge: any other steer goes as before.
  it("refuses to steer the nudge being sent while a call runs, and nothing else", async () => {
    runtime = makeRuntime(
      { claude: withFakeCommand(CLAUDE_HARNESS, "--steering") },
      400,
      () => {},
      async () => "no-turn",
    );
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:nudge-held",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const watched = watchedTurn(handle, "#steerable");
    await watched.working;
    const session = (runtime as unknown as { sessions: Map<string, object> }).sessions.get(handle.sessionKey)!;
    Reflect.set(session, "nudgeSending", "[System notice from Arc (memory-nudge).] Search memory.");

    expect(await runtime.steer({ handle, text: "[System notice from Arc (memory-nudge).] Search memory." })).toBe(
      "no-turn",
    );
    expect(logged("_session/steering")).toEqual([]);

    expect(await runtime.steer({ handle, text: "From your lead: go on." })).toBe("injected");
    await watched.done;
  });

  // A-1125-27: Claude Code stops a call still running to take a steered message, and answers it with its own
  // refusal words; Ops' worker read that as an operator stop and halted for 70 minutes.
  it("tells Claude Code, in the steered message, that a call it stopped for the message was no refusal", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--steering") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:steer-cut",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    // The turn's tool call (t1) still runs when the message arrives.
    const watched = watchedTurn(handle, "#steerable");
    await watched.working;

    expect(await runtime.steer({ handle, text: "From your lead: go on." })).toBe("injected");
    await watched.done;
    const sent = logged("_session/steering")[0]?.params as { prompt: Array<{ text: string }> } | undefined;
    const text = sent?.prompt[0]?.text ?? "";
    // The fake's call t1 is "Read file".
    expect(text.startsWith('[Arc, not the operator] Your tool call "Read file" was still running')).toBe(true);
    expect(text).toContain("It was NOT the operator, nobody refused it");
    expect(text.endsWith("From your lead: go on.")).toBe(true);
  });

  it("waits for a turn that is still opening to send its prompt, then joins it rather than finding no turn", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--steering") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:steer-opening",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    // No wait for the prompt: the steer arrives while the turn is still being sent.
    const running = turn(handle, "#steerable");
    const steered = runtime.steer({ handle, text: "early" });

    expect(await steered).toBe("injected");
    const events = await running;
    // Whether its tool call had reached Arc by then is a race here, so only the message's end is checked.
    expect(events).toContainEqual(
      expect.objectContaining({ type: "text_delta", text: expect.stringMatching(/^steered: [\s\S]*early$/) }),
    );
    expect(logged("session/cancel")).toEqual([]);
  });

  it("finds no turn when none runs, and sends the adapter nothing", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS, "--steering") });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:steer-idle",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(handle, "hello");

    expect(await runtime.steer({ handle, text: "late" })).toBe("no-turn");
    expect(logged("_session/steering")).toEqual([]);
    expect(logged("session/prompt")).toHaveLength(1);
  });

  it("is unsupported by an adapter that does not offer it, which is sent nothing", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:claude:acp:steer-none",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    expect(runtime.offersSteering({ handle })).toBe(false);
    const stop = new AbortController();
    const running = turn(handle, "#hang", stop.signal);
    await untilPrompted(1);

    expect(await runtime.steer({ handle, text: "also this" })).toBe("unsupported");
    expect(logged("_session/steering")).toEqual([]);

    stop.abort();
    expect((await running).at(-1)).toEqual({ type: "done", stopReason: "cancelled" });
  });

  // 27 Nov 2026: Antigravity CLI advertises no `_meta.steering`, yet steers a running turn when sent a second
  // `session/prompt`: prompt 1 settles early (`stopReason: "end_turn"`, no `usage`), step 1's tail keeps streaming,
  // prompt 2 joins the same turn and settles with the combined usage, and a permission-wait refuses with `-32603`.
  describe("declared session-prompt steering mode", () => {
    function withPromptSteering(): HarnessDefinition {
      const fake = withFakeCommand(CLAUDE_HARNESS, "--prompt-steering");
      return {
        ...fake,
        acp: { ...fake.acp, steerCutsToolCalls: undefined, steering: ANTIGRAVITY_HARNESS.acp.steering },
      };
    }

    it("hands off to prompt 2 when prompt 1 yields early, keeping one unbroken turn without cancelling", async () => {
      runtime = makeRuntime({ claude: withPromptSteering() });
      const handle = await ensureOpen({
        sessionKey: "agent:claude:acp:prompt-steer",
        agent: "claude",
        mode: "persistent",
        cwd: dir,
      });
      // Advertised via the harness definition even though initialize carries no `_meta.steering`.
      expect(runtime.offersSteering({ handle })).toBe(true);

      const watched = watchedTurn(handle, "#prompt-steerable");
      await watched.working;

      expect(await runtime.steer({ handle, text: "also this" })).toBe("injected");

      const events = await watched.done;
      expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "step1-tail" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "steered: also this" }));
      expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      expect(logged("session/cancel")).toEqual([]);
      expect(logged("_session/steering")).toEqual([]);
      expect(logged("session/prompt")).toHaveLength(2);
    });

    it("handles consecutive session-prompt steers inside one turn", async () => {
      runtime = makeRuntime({ claude: withPromptSteering() });
      const handle = await ensureOpen({
        sessionKey: "agent:claude:acp:prompt-steer-twice",
        agent: "claude",
        mode: "persistent",
        cwd: dir,
      });
      const watched = watchedTurn(handle, "#prompt-steerable #twice");
      await watched.working;

      expect(await runtime.steer({ handle, text: "first steer" })).toBe("injected");
      expect(await runtime.steer({ handle, text: "second steer" })).toBe("injected");

      const events = await watched.done;
      expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "steered: first steer" }));
      expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "steered: second steer" }));
      expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      expect(logged("session/prompt")).toHaveLength(3);
      expect(logged("session/cancel")).toEqual([]);
    });

    it("keeps the turn open through prompt 2 when prompt 1 finishes naturally right as prompt 2 lands", async () => {
      runtime = makeRuntime({ claude: withPromptSteering() });
      const handle = await ensureOpen({
        sessionKey: "agent:claude:acp:prompt-steer-race",
        agent: "claude",
        mode: "persistent",
        cwd: dir,
      });
      const watched = watchedTurn(handle, "#prompt-steer-race");
      await watched.working;

      expect(await runtime.steer({ handle, text: "right behind" })).toBe("injected");

      const events = await watched.done;
      expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "continued: right behind" }));
      expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      expect(logged("session/cancel")).toEqual([]);
      expect(logged("session/prompt")).toHaveLength(2);
    });

    it("returns no-turn without sending a second prompt when prompt 1 already finished", async () => {
      runtime = makeRuntime({ claude: withPromptSteering() });
      const handle = await ensureOpen({
        sessionKey: "agent:claude:acp:prompt-steer-idle",
        agent: "claude",
        mode: "persistent",
        cwd: dir,
      });
      await turn(handle, "hello");

      expect(await runtime.steer({ handle, text: "too late" })).toBe("no-turn");
      expect(logged("session/prompt")).toHaveLength(1);
    });

    it("returns failed on a -32603 permission-wait refusal while leaving prompt 1 alive to finish", async () => {
      runtime = makeRuntime({ claude: withPromptSteering() });
      const handle = await ensureOpen({
        sessionKey: "agent:claude:acp:prompt-steer-perm",
        agent: "claude",
        mode: "persistent",
        cwd: dir,
      });
      const watched = watchedTurn(handle, "#prompt-steer-perm-wait");
      await watched.working;

      expect(await runtime.steer({ handle, text: "blocked by perm" })).toBe("failed");

      const events = await watched.done;
      expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", text: "perm-done" }));
      expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      expect(logged("session/cancel")).toEqual([]);
    });

    it("cancels cleanly after handoff when the turn is aborted", async () => {
      runtime = makeRuntime({ claude: withPromptSteering() });
      const handle = await ensureOpen({
        sessionKey: "agent:claude:acp:prompt-steer-cancel",
        agent: "claude",
        mode: "persistent",
        cwd: dir,
      });
      const stop = new AbortController();
      const watched = watchedTurn(handle, "#prompt-steerable #hold-after-steer", stop.signal);
      await watched.working;

      expect(await runtime.steer({ handle, text: "then abort" })).toBe("injected");
      stop.abort();

      const events = await watched.done;
      expect(events.at(-1)).toEqual({ type: "done", stopReason: "cancelled" });
      expect(logged("session/cancel")).toHaveLength(1);
    });
  });
});

/**
 * A-1127: a harness on its own sign-in (Antigravity CLI) whose definition names default models runs a new session on the
 * first its session's own list offers, and its agent keeps that list for its chats' pickers. The fake adapter lists
 * `default` and `sonnet` and starts on `default`.
 */
describe("a new session of a harness with default models of its own", () => {
  function withDefaults(defaults: readonly string[]): HarnessDefinition {
    const fake = withFakeCommand(CLAUDE_HARNESS);
    return { ...fake, models: { ...fake.models, own: { known: [], defaults } } };
  }

  afterEach(() => forgetOwnOfferedModelsForTest());

  it("is set to the first default its list offers, and its agent keeps the list", async () => {
    runtime = makeRuntime({ claude: withDefaults(["gemini-5-krypton", "sonnet"]) });
    const handle = await ensureOpen({ sessionKey: "agent:sam:acp:own", agent: "claude", mode: "persistent", cwd: dir });
    expect(logged("session/set_config_option").map((entry) => entry.params)).toEqual([
      expect.objectContaining({ configId: "model", value: "sonnet" }),
    ]);
    expect(await runtime.getStatus({ handle })).toMatchObject({ currentModel: "sonnet" });
    expect(lastOwnOfferedModels("sam")).toEqual({
      available: ["default", "sonnet"],
      names: { default: "Default", sonnet: "Sonnet" },
    });
  });

  it("sends nothing when its list offers no default, or it already runs the first", async () => {
    runtime = makeRuntime({ claude: withDefaults(["gemini-5-krypton"]) });
    await ensureOpen({ sessionKey: "agent:sam:acp:none", agent: "claude", mode: "persistent", cwd: dir });
    await runtime.stop();
    runtime = makeRuntime({ claude: withDefaults(["default", "sonnet"]) });
    await ensureOpen({ sessionKey: "agent:sam:acp:same", agent: "claude", mode: "persistent", cwd: dir });
    expect(logged("session/set_config_option")).toEqual([]);
  });

  it("is never set for a harness with no list of its own, and keeps no list for it", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await ensureOpen({ sessionKey: "agent:sam:acp:arc", agent: "claude", mode: "persistent", cwd: dir });
    expect(logged("session/set_config_option")).toEqual([]);
    expect(lastOwnOfferedModels("sam")).toBeUndefined();
  });

  // T-1214: readLiveModels opens a lazy session early, re-reads once on a fresh unprompted process when refresh is
  // requested (updating lastOwnOfferedModels), and never replaces a session that has already been prompted.
  it("readLiveModels opens lazily, refreshes an unprompted session once, and keeps a prompted session intact", async () => {
    const queueFile = path.join(dir, "models-queue.jsonl");
    fs.writeFileSync(
      queueFile,
      [
        JSON.stringify([
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ]),
        JSON.stringify([
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
        ]),
      ].join("\n") + "\n",
    );
    const base = withFakeCommand(CLAUDE_HARNESS, `--models-queue ${queueFile}`);
    const ownHarness: HarnessDefinition = {
      ...base,
      acp: { ...base.acp, process: "per-session" },
      models: { ...CLAUDE_HARNESS.models, own: { known: [], defaults: ["gemini-4-neon"] } },
    };
    runtime = makeRuntime({ claude: ownHarness });
    keyFor("agent:agy-local:acp:live-check", "claude");
    const handle = await runtime.ensureSession({
      sessionKey: "agent:agy-local:acp:live-check",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    // Still lazy after ensureSession: no session/new yet.
    expect(logged("session/new")).toHaveLength(0);

    const first = await runtime.readLiveModels({ handle });
    expect(first.availableModels).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(lastOwnOfferedModels("agy-local")?.available).toEqual(["gemini-4-neon", "gemini-4-carbon"]);
    expect(logged("session/new")).toHaveLength(1);

    // Refresh on an unprompted session reopens a fresh process and picks up the updated list.
    const refreshed = await runtime.readLiveModels({ handle, refresh: true });
    expect(refreshed.availableModels).toEqual(["gemini-4-neon", "claude-opus-5-5"]);
    expect(lastOwnOfferedModels("agy-local")?.available).toEqual(["gemini-4-neon", "claude-opus-5-5"]);
    expect(logged("session/new")).toHaveLength(2);
    const pids = logged("session/new").map((entry) => entry.pid);
    expect(pids[1]).not.toBe(pids[0]);

    // Once prompted, refresh must never replace the active conversation.
    await collect(runtime.runTurn({ handle, text: "hello", mode: "prompt", requestId: "r-live-1" }));
    const afterPrompt = await runtime.readLiveModels({ handle, refresh: true });
    expect(afterPrompt.availableModels).toEqual(["gemini-4-neon", "claude-opus-5-5"]);
    expect(logged("session/new")).toHaveLength(2);
  });
});

describe("Codex per-session CODEX_HOME for >32 KiB hand-overs (local gateway)", () => {
  it("isolates two concurrent >32 KiB Codex sessions in mode 0600 per-session homes and removes each on close", async () => {
    const launches: AcpLaunch[] = [];
    const local = new LocalProcessTransport();
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? withFakeCommand(CODEX_HARNESS) : undefined),
      transport: {
        open: async (launch) => {
          launches.push(launch);
          return await local.open(launch);
        },
      },
      sharedProcessCwd: () => dir,
      idleMs: 50,
    });
    const promptA = `LOCAL_A_${"a".repeat(32 * 1024 + 64)}_END_A`;
    const promptB = `LOCAL_B_${"b".repeat(32 * 1024 + 64)}_END_B`;
    const handleA = await ensureOpen({
      sessionKey: "agent:codex:acp:local-large-a",
      agent: "codex",
      mode: "persistent",
      cwd: dir,
      systemPrompt: promptA,
    });
    const handleB = await ensureOpen({
      sessionKey: "agent:codex:acp:local-large-b",
      agent: "codex",
      mode: "persistent",
      cwd: dir,
      systemPrompt: promptB,
    });
    expect(launches).toHaveLength(2);
    for (const launch of launches) {
      expect(launch.env.CODEX_CONFIG).toBeUndefined();
      expect(launch.env.P1_SEAT_KEY).toBe(ENDPOINT_KEY);
    }
    const sharedRoot = path.join(dir, "state", "codex", "arc-endpoint");
    const homeA = launches[0]?.env.CODEX_HOME ?? "";
    const homeB = launches[1]?.env.CODEX_HOME ?? "";
    expect(homeA).not.toBe(homeB);
    expect(homeA.startsWith(`${sharedRoot}${path.sep}session-`)).toBe(true);
    expect(homeB.startsWith(`${sharedRoot}${path.sep}session-`)).toBe(true);
    const configA = fs.readFileSync(path.join(homeA, "config.toml"), "utf8");
    const configB = fs.readFileSync(path.join(homeB, "config.toml"), "utf8");
    expect(configA).toContain("LOCAL_A_");
    expect(configA).toContain("_END_A");
    expect(configA).not.toContain("LOCAL_B_");
    expect(configA).not.toContain(ENDPOINT_KEY);
    expect(configB).toContain("LOCAL_B_");
    expect(configB).toContain("_END_B");
    expect(fs.statSync(path.join(homeA, "config.toml")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(homeA).mode & 0o777).toBe(0o700);
    expect(fs.existsSync(path.join(sharedRoot, "config.toml"))).toBe(false);

    await runtime.close({ handle: handleA, reason: "test" });
    expect(fs.existsSync(homeA)).toBe(false);
    expect(fs.existsSync(homeB)).toBe(true);
    await runtime.close({ handle: handleB, reason: "test" });
    expect(fs.existsSync(homeB)).toBe(false);
  });

  it("keeps the per-session CODEX_HOME when only the processes end, and resumes the conversation in it", async () => {
    const launches: AcpLaunch[] = [];
    const local = new LocalProcessTransport();
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "codex" ? withFakeCommand(CODEX_HARNESS, "--strict-resume") : undefined),
      transport: {
        open: async (launch) => {
          launches.push(launch);
          return await local.open(launch);
        },
      },
      sharedProcessCwd: () => dir,
    });
    const handle = await ensureOpen({
      sessionKey: "agent:codex:acp:local-large-kept",
      agent: "codex",
      mode: "persistent",
      cwd: dir,
      systemPrompt: `KEPT_${"k".repeat(32 * 1024 + 64)}`,
    });
    await turn(handle, "first");
    const home = launches[0]?.env.CODEX_HOME ?? "";
    const conversation = path.join(home, "conversation.jsonl");
    fs.writeFileSync(conversation, "kept");

    expect(await runtime.endProcesses({ handle, reason: "turn-init-failed" })).toBe(true);
    expect(fs.readFileSync(conversation, "utf8")).toBe("kept");
    await turn(handle, "second");
    expect(launches.at(-1)?.env.CODEX_HOME).toBe(home);
    expect(launches).toHaveLength(2);
    expect(logged("session/resume")).toHaveLength(1);
    expect(fs.readFileSync(conversation, "utf8")).toBe("kept");

    await runtime.close({ handle, reason: "test" });
    expect(fs.existsSync(home)).toBe(false);
  });

  it("removes the local per-session CODEX_HOME immediately when a fresh large-hand-over start dies", async () => {
    runtime = makeRuntime({
      codex: { ...CODEX_HARNESS, acp: { ...CODEX_HARNESS.acp, command: `${process.execPath} -e process.exit(2)` } },
    });
    const sessionKey = "agent:codex:acp:local-large-dies";
    keyFor(sessionKey, "codex");
    const handle = await runtime.ensureSession({
      sessionKey,
      agent: "codex",
      mode: "persistent",
      cwd: dir,
      systemPrompt: `DIES_${"d".repeat(32 * 1024 + 64)}`,
    });
    await expect(turn(handle, "hello")).rejects.toThrow();
    const sharedRoot = path.join(dir, "state", "codex", "arc-endpoint");
    const leftover = fs.existsSync(sharedRoot)
      ? fs.readdirSync(sharedRoot).filter((name) => name.startsWith("session-"))
      : [];
    expect(leftover).toEqual([]);
  });
});
