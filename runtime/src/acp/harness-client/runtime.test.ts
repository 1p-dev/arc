import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CLAUDE_HARNESS,
  CODEX_HARNESS,
  type HarnessDefinition,
  KIMI_HARNESS,
  PI_HARNESS,
} from "../../canon/harnesses/index.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import {
  holdHarnessSessionKey,
  recordHarnessSessionRoute,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import { decodeHarnessHandle } from "./handle.js";
import { ArcHarnessRuntime } from "./runtime.js";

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

const ownLogins: string[] = [];

function makeRuntime(definitions: Record<string, HarnessDefinition>, cancelGraceMs = 400): ArcHarnessRuntime {
  return new ArcHarnessRuntime({
    definitionOf: (agent) => (agent ? definitions[agent] : undefined),
    prepareOwnLogin: async (definition) => {
      ownLogins.push(definition.id);
    },
    sharedProcessCwd: () => dir,
    cancelGraceMs,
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

beforeEach(() => {
  ownLogins.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-client-"));
  logPath = path.join(dir, "agent.jsonl");
  resetHarnessSessionKeysForTests();
  resetHarnessSessionCredentialsForTests();
});

afterEach(async () => {
  await runtime?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("Arc's ACP client as the arc backend", () => {
  it("opens a session in the folder it is given and streams a turn's thought, tool call and text", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await runtime.ensureSession({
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
    await runtime.ensureSession({ sessionKey: "agent:claude:acp:mode", agent: "claude", mode: "persistent", cwd: dir });
    expect(logged("session/set_mode").map((entry) => entry.params.modeId)).toEqual(["default"]);
  });

  it("serves two sessions of a shared harness from one adapter process", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await runtime.ensureSession({ sessionKey: "agent:claude:acp:a", agent: "claude", mode: "persistent", cwd: dir });
    await runtime.ensureSession({ sessionKey: "agent:claude:acp:b", agent: "claude", mode: "persistent", cwd: dir });
    expect(new Set(logged("session/new").map((entry) => entry.pid)).size).toBe(1);
    expect(logged("initialize")).toHaveLength(1);
  });

  it("gives every session of a per-session harness a process of its own", async () => {
    runtime = makeRuntime({ codex: withFakeCommand(CODEX_HARNESS) });
    await runtime.ensureSession({ sessionKey: "agent:codex:acp:a", agent: "codex", mode: "persistent", cwd: dir });
    await runtime.ensureSession({ sessionKey: "agent:codex:acp:b", agent: "codex", mode: "persistent", cwd: dir });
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
    await runtime.ensureSession({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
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

  it("names Arc's MCP as the bridge, its socket and the loopback address, with no credential in the list", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const sessionKey = "agent:claude:acp:mcp";
    ensureHarnessSessionCredential({
      sessionKey,
      starterSessionKey: "agent:main:main",
      agent: "claude",
      url: "http://127.0.0.1:18789/mcp",
    });
    await runtime.ensureSession({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
    const servers = logged("session/new")[0].params.mcpServers as Array<{
      name: string;
      args: string[];
      env: unknown[];
    }>;
    expect(servers).toHaveLength(1);
    expect(servers[0]?.name).toBe("player-one");
    expect(servers[0]?.args.at(-1)).toBe("http://127.0.0.1:18789/mcp");
    expect(servers[0]?.env).toEqual([]);
    expect(JSON.stringify(logged())).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/);
  });

  it("approves a tool call with allow-once and never the always option", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await runtime.ensureSession({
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
  });

  it("refuses an edit in a read-only session", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await runtime.ensureSession({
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
  });

  it("stops one session's turn and leaves a sibling session in the same adapter running", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const a = await runtime.ensureSession({
      sessionKey: "agent:claude:acp:sa",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const b = await runtime.ensureSession({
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
    const handle = await runtime.ensureSession({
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
    const handle = await runtime.ensureSession({
      sessionKey: "agent:claude:acp:res",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
      resumeSessionId: "stored-1",
    });
    expect(handle.backendSessionId).toBe("stored-1");
    expect(logged("session/resume").map((entry) => entry.params.sessionId)).toEqual(["stored-1"]);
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
    const handle = await runtime.ensureSession({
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

  it("says a harness that is not signed in plainly", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await runtime.ensureSession({
      sessionKey: "agent:claude:acp:auth",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    const last = (await turn(handle, "#auth")).at(-1);
    expect(last).toMatchObject({ type: "error" });
    expect((last as { message: string }).message).toContain("claude is not authenticated");
  });

  it("sets a model by the harness's own option and reports it, and types a refused mode as an unsupported control", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    const handle = await runtime.ensureSession({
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
    await expect(runtime.setMode({ handle, mode: "bad" })).rejects.toMatchObject({
      code: "ACP_BACKEND_UNSUPPORTED_CONTROL",
    });
  });

  it("closes a per-session harness's process with its session", async () => {
    runtime = makeRuntime({ codex: withFakeCommand(CODEX_HARNESS) });
    const handle = await runtime.ensureSession({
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
      url: "http://127.0.0.1:18789/mcp",
    });
    const handle = await runtime.ensureSession({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
    await turn(handle, "#crash");
    await turn(handle, "hello");
    const resumed = logged("session/resume")[0]?.params.mcpServers as Array<{ name: string }> | undefined;
    expect(resumed?.map((server) => server.name)).toEqual(["player-one"]);
  });

  it("readies the harness's own sign-in only for a session that does not go through Arc's endpoint, after its key ended too", async () => {
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS) });
    await runtime.ensureSession({ sessionKey: "agent:claude:acp:own", agent: "claude", mode: "persistent", cwd: dir });
    expect(ownLogins).toEqual(["claude"]);
    const routed = "agent:claude:acp:routed-no-key";
    recordHarnessSessionRoute(routed, true);
    await runtime.ensureSession({ sessionKey: routed, agent: "claude", mode: "persistent", cwd: dir });
    expect(ownLogins).toEqual(["claude"]);
  });

  it("holds a read-only session of a harness whose read-only is a mode in that mode, and refuses to leave it", async () => {
    runtime = makeRuntime({ kimi: withFakeCommand(KIMI_HARNESS) });
    const handle = await runtime.ensureSession({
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
    runtime = makeRuntime({ claude: withFakeCommand(CLAUDE_HARNESS), pi: withFakeCommand(PI_HARNESS) });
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
      url: "http://127.0.0.1:18789/mcp",
    });
    const handle = await runtime.ensureSession({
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

    await runtime.ensureSession({
      sessionKey: "agent:pi:acp:selected",
      agent: "pi",
      mode: "persistent",
      cwd: dir,
      mcpServers: selected,
    });
    expect(names("session/new")).toEqual(["files"]);
  });
});
