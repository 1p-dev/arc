// A harness agent's session on a computer paired through Sidekick (plan `harness-agents`, decisions 10, 11, 14 and
// 17; lane L), run through Arc's client against the stand-in adapter, with a transport that stands in for the Sidekick
// stream: it starts the adapter here, holds its key files in a folder of the test's, and serves a relay socket as
// Sidekick does, greeting each connection and handing its bytes to the relay's server.

import fs from "node:fs";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessComputerFacts } from "../../agents/harness-permissions/index.js";
import {
  CLAUDE_HARNESS,
  CODEX_HARNESS,
  HARNESS_ARC_MCP_RELAY_ENV,
  type HarnessDefinition,
  KIMI_HARNESS,
  OPENCODE_HARNESS,
} from "../../canon/harnesses/index.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import type { HarnessMcpAnswer } from "../../mcp-server/harness-session/in-process.js";
import {
  holdHarnessSessionKey,
  readHarnessSessionEndpointAccess,
  recordHarnessSessionRoute,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import { hasHarnessKeyFileSink, resetHarnessKeyFileSinksForTests } from "../../vault/harness-key-files-remote.js";
import { __testing as startupTesting, holdAcpBackendsForStartup } from "../runtime/backend-startup.js";
import type { AcpRuntimeComputer, AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import type { ArcMcpRelayDeps } from "./arc-mcp-relay.js";
import { ArcHarnessRuntime } from "./runtime.js";
import { LocalProcessTransport } from "./transport-local.js";
import type { AcpLaunch, AcpTransport } from "./transport.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const ENDPOINT_KEY = "ehk-computer-endpoint-key-fixture"; // secret-scan-ok: a fixture, no real key
const PUBLIC = {
  anthropic: "https://arc.example.com/proxy/anthropic",
  openai: "https://arc.example.com/proxy/openai/v1",
};

let dir: string;
let logPath: string;
let home: string;
let runtime: ArcHarnessRuntime;
let facts: HarnessComputerFacts;
let waitForConnectedMock:
  | ((nodeId: string, opts: { timeoutMs: number; signal?: AbortSignal }) => Promise<boolean>)
  | undefined;
let computerLaunchEnv: Record<string, string>;
const launches: Array<{ where: "computer" | "here"; launch: AcpLaunch }> = [];
const relaySockets: Array<ReturnType<typeof createServer>> = [];
/** Each line Arc's relay answered for a bridged session there, by the session it answered as. */
const answeredAs: string[] = [];
const relayDeps: ArcMcpRelayDeps = {
  catalogue: async () => ({ protocolVersion: "2025-06-18", capabilities: {}, tools: [{ name: "context_search" }] }),
  answer: (async (params: { sessionKey: string; message: { id?: unknown } }): Promise<HarnessMcpAnswer> => {
    answeredAs.push(params.sessionKey);
    return {
      kind: "answer",
      message: { jsonrpc: "2.0", id: params.message.id as number, result: { as: params.sessionKey } },
    };
  }) as ArcMcpRelayDeps["answer"],
};
const relay = vi.fn(async (_params: { sessionKey: string }) => ({ result: { tools: [{ name: "manager_respond" }] } }));

type Logged = { pid: number; method: string; params: Record<string, unknown> };

function logged(method: string): Logged[] {
  const lines = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [];
  return lines.map((line) => JSON.parse(line) as Logged).filter((entry) => entry.method === method);
}

/** Serves a relay socket as Sidekick does: in a folder of its own, the greeting first, each connection's bytes to `serve`. */
async function standInRelay(relay: NonNullable<AcpLaunch["relay"]>): Promise<string> {
  const folder = fs.mkdtempSync(path.join(dir, "sidekick-relay-"));
  const socketPath = path.join(folder, "s");
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.write(relay.greeting);
    const handler = relay.serve({
      write: async (data) => {
        socket.write(data);
      },
      close: () => socket.destroy(),
    });
    socket.on("data", (chunk: Buffer) => handler.onData(chunk));
    socket.once("close", () => handler.onClosed());
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  relaySockets.push(server);
  return socketPath;
}

function recording(where: "computer" | "here", inner: AcpTransport, keys?: string): AcpTransport {
  return {
    open: async (launch) => {
      launches.push({ where, launch });
      const relayPath = launch.relay ? await standInRelay(launch.relay) : undefined;
      const { relay: _relay, ...started } = launch;
      const channel = await inner.open(
        relayPath && launch.relay ? { ...started, env: { ...started.env, [launch.relay.env]: relayPath } } : started,
      );
      return keys
        ? {
            ...channel,
            ...(relayPath ? { relayPath } : {}),
            keyFiles: {
              putKey: async (name, data) => {
                fs.writeFileSync(path.join(keys, name), data, { mode: 0o600 });
                return path.join(keys, name);
              },
              removeKey: async (name) => {
                fs.rmSync(path.join(keys, name), { force: true });
                return true;
              },
            },
          }
        : channel;
    },
  };
}

function fake(definition: HarnessDefinition): HarnessDefinition {
  return { ...definition, acp: { ...definition.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath}` } };
}

async function collect(events: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const out: AcpRuntimeEvent[] = [];
  for await (const event of events) {
    out.push(event);
  }
  return out;
}

async function turn(handle: AcpRuntimeHandle, text: string): Promise<AcpRuntimeEvent[]> {
  return await collect(runtime.runTurn({ handle, text, mode: "prompt", requestId: "r" }));
}

const SAMS: AcpRuntimeComputer = { name: "sams-server", nodeId: "node-1", reach: "folder" };

/**
 * The session's endpoint key, as a turn makes one before its harness opens: no harness opens without one (a keyless
 * open is refused, re-review of lane W, A). A key a test holds itself is kept.
 */
function keyFor(sessionKey: string, harness: string): void {
  if (readHarnessSessionEndpointAccess(sessionKey)) {
    return;
  }
  holdHarnessSessionKey({
    keyId: `k-${sessionKey}`,
    sessionKey,
    harness,
    access: {
      token: ENDPOINT_KEY, // secret-scan-ok: the fixture above
      endpoints: { anthropic: "http://127.0.0.1:9/proxy/anthropic", openai: "http://127.0.0.1:9/proxy/openai/v1" },
    },
  });
}

async function onComputer(sessionKey: string, computer: AcpRuntimeComputer = SAMS, agent = "claude") {
  keyFor(sessionKey, agent);
  return await runtime.ensureSession({ sessionKey, agent, mode: "persistent", computer });
}

let savedStateDir: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-computer-"));
  // A routed session here writes its settings home in the state dir: this test's own, never the machine's.
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
  logPath = path.join(dir, "agent.jsonl");
  home = path.join(dir, "computer-home", ".player-one", "agents", "robin");
  fs.mkdirSync(home, { recursive: true });
  const keys = path.join(dir, "computer-keys");
  fs.mkdirSync(keys);
  launches.length = 0;
  relay.mockClear();
  facts = { connected: true, platform: "linux", displayName: "Sam's server", relay: true };
  waitForConnectedMock = undefined;
  computerLaunchEnv = {};
  answeredAs.length = 0;
  resetHarnessSessionKeysForTests();
  resetHarnessSessionCredentialsForTests();
  resetHarnessKeyFileSinksForTests();
  const local = new LocalProcessTransport();
  runtime = new ArcHarnessRuntime({
    definitionOf: (agent) => {
      const definition = {
        claude: CLAUDE_HARNESS,
        codex: CODEX_HARNESS,
        kimi: KIMI_HARNESS,
        opencode: OPENCODE_HARNESS,
      }[agent ?? ""];
      return definition ? fake(definition) : undefined;
    },
    transport: recording("here", local),
    sharedProcessCwd: () => dir,
    idleMs: 50,
    computer: {
      transport: () => recording("computer", local, keys),
      facts: () => facts,
      waitForConnected: (nodeId, opts) =>
        waitForConnectedMock ? waitForConnectedMock(nodeId, opts) : Promise.resolve(facts.connected),
      publicEndpoints: () => PUBLIC,
      ensureHome: async () => home,
      // Arc's folders for harnesses on the computer, beside the agents' own.
      writeFolder: async ({ harness, folder, files }) => {
        const target = path.join(dir, "computer-home", ".player-one", "harnesses", harness, ...folder.split("/"));
        fs.mkdirSync(target, { recursive: true, mode: 0o700 });
        for (const [name, content] of Object.entries(files)) {
          fs.writeFileSync(path.join(target, name), content, { mode: 0o600 });
        }
        return target;
      },
      removeFolder: async ({ harness, folder }) => {
        const target = path.join(dir, "computer-home", ".player-one", "harnesses", harness, "arc-endpoint", folder);
        if (!fs.existsSync(target)) {
          return false;
        }
        fs.rmSync(target, { recursive: true, force: true });
        return true;
      },
      launchEnv: async () => computerLaunchEnv,
    },
    relayMcp: relay,
    relayDeps,
  });
});

afterEach(async () => {
  startupTesting.resetAcpBackendStartupForTests();
  await runtime.stop();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  for (const server of relaySockets.splice(0)) {
    server.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a harness agent's session on its paired computer", () => {
  // A-1125-41a (Frank, 25 Nov 2026): off by default for all, a paired computer included, read from the harness's
  // stored settings (none stored here).
  it("sets Claude Code's reporting opt-outs and stops its claude.ai connectors there by default", async () => {
    const handle = await onComputer("agent:robin:acp:quiet");
    await turn(handle, "hello");
    const opened = logged("session/new")[0];
    const env = (opened.params._meta as { claudeCode: { options: { env: Record<string, string> } } }).claudeCode.options
      .env;
    expect(env).toMatchObject({
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DO_NOT_TRACK: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
  });

  it("runs in the agent's folder there, in Claude Code's sandbox, reading only the project's settings", async () => {
    const handle = await onComputer("agent:robin:acp:a");
    expect(handle.cwd).toBeUndefined();
    expect((await turn(handle, "hello")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    const opened = logged("session/new")[0]?.params;
    expect(opened?.cwd).toBe(home);
    expect(opened).toMatchObject({
      _meta: { claudeCode: { options: { settings: { sandbox: { enabled: true } }, settingSources: ["project"] } } },
    });
    expect(opened?.additionalDirectories).toBeUndefined();
    // Started over the computer's transport, with nothing of this installation's environment.
    expect(launches.map((entry) => entry.where)).toEqual(["computer"]);
    expect(launches[0]?.launch.env.PATH).toBeUndefined();
    expect(launches[0]?.launch.cwd).toBe(path.join(dir, "computer-home", ".player-one"));
    expect((await runtime.getStatus({ handle })).backendSessionId).toBeDefined();
  });

  it("passes the computer place's resolved PATH (e.g. with ~/.local/bin) into the adapter launch", async () => {
    computerLaunchEnv = { PATH: "/home/sam/.local/bin:/usr/local/bin:/usr/bin" };
    const handle = await onComputer("agent:robin:acp:local-bin-path");
    await turn(handle, "hello");
    expect(launches[0]?.launch.env.PATH).toBe("/home/sam/.local/bin:/usr/local/bin:/usr/bin");
  });

  it("serves Arc's MCP inside the ACP connection, with no bridge and no credential sent to the computer", async () => {
    const sessionKey = "agent:robin:acp:mcp";
    ensureHarnessSessionCredential({ sessionKey, agent: "claude" });
    const handle = await onComputer(sessionKey);
    const events = await turn(handle, "#mcp");
    expect(events).toContainEqual(
      // The ACP answer is the inner MCP outcome itself (MCP-over-ACP's `{ result }`).
      expect.objectContaining({ type: "text_delta", text: 'mcp {"result":{"tools":[{"name":"manager_respond"}]}}' }),
    );
    const servers = logged("session/new")[0]?.params.mcpServers as Array<Record<string, unknown>>;
    expect(servers).toEqual([{ type: "acp", name: "player-one", serverId: expect.stringMatching(/^player-one:/u) }]);
    expect(relay).toHaveBeenCalledWith(expect.objectContaining({ sessionKey }));
    expect(fs.readFileSync(logPath, "utf8")).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/u);
  });

  it("answers an MCP request for a server id the session was not given as unavailable", async () => {
    const sessionKey = "agent:robin:acp:forged";
    ensureHarnessSessionCredential({ sessionKey, agent: "claude" });
    const events = await turn(await onComputer(sessionKey), "#mcp-forged");
    const answer = events.find((event) => event.type === "text_delta" && event.text.startsWith("mcp "));
    expect((answer as { text: string }).text).toContain("-33001");
    expect(relay).not.toHaveBeenCalled();
  });

  // Frank, 21 Nov 2026: "they should ALL be working the same way or they're not working". A harness that cannot take
  // the MCP inside its ACP connection takes it through its stream's relay socket there; no credential goes with it.
  it("gives Codex, Kimi Code and OpenCode Arc's MCP there through the stream's relay, answered as each session", async () => {
    for (const agent of ["codex", "kimi", "opencode"]) {
      const sessionKey = `agent:${agent}:acp:on-computer`;
      ensureHarnessSessionCredential({ sessionKey, agent });
      const handle = await onComputer(sessionKey, { ...SAMS, reach: "computer" }, agent);
      expect((await turn(handle, "hello")).at(-1), agent).toEqual({ type: "done", stopReason: "end_turn" });
      expect(runtime.sessionHasPlayerOneMcp({ handle }), agent).toBe(true);
      const launch = launches.filter((entry) => entry.where === "computer").at(-1)?.launch;
      // The stream asked Sidekick for the relay, greeting with this session's catalogue, Unix sessions not required yet.
      expect(launch?.relay?.env, agent).toBe(HARNESS_ARC_MCP_RELAY_ENV);
      expect(JSON.parse(Buffer.from(launch?.relay?.greeting ?? []).toString()), agent).toMatchObject({
        tools: [{ name: "context_search" }],
      });
      const servers = logged("session/new").at(-1)?.params.mcpServers as Array<{
        name: string;
        command: string;
        env: Array<{ name: string; value: string }>;
      }>;
      const bridge = servers.find((server) => server.name === "player-one");
      // On the computer it is the Node on that account's path, with the relay's socket there.
      expect(bridge?.command, agent).toBe("node");
      const socketPath = bridge?.env.find((variable) => variable.name === HARNESS_ARC_MCP_RELAY_ENV)?.value ?? "";
      expect(path.basename(path.dirname(socketPath)), agent).toMatch(/^sidekick-relay-/u);
      await new Promise<void>((resolve, reject) => {
        const client = connect(socketPath);
        let text = "";
        client.on("connect", () => client.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`));
        client.on("data", (chunk) => {
          text += String(chunk);
          if (text.split("\n").filter(Boolean).length >= 2) {
            client.destroy();
            resolve();
          }
        });
        client.on("error", reject);
      });
    }
    expect(answeredAs).toEqual([
      "agent:codex:acp:on-computer",
      "agent:kimi:acp:on-computer",
      "agent:opencode:acp:on-computer",
    ]);
    expect(fs.readFileSync(logPath, "utf8")).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/u);
    expect(JSON.stringify(launches)).not.toMatch(/eh_[A-Za-z0-9_-]{20,}|p1mcp-/u);
  });

  it("refuses a bridged harness at its ensure, on a computer whose Sidekick carries no relay", async () => {
    facts = { ...facts, relay: false };
    const sessionKey = "agent:codex:acp:old-sidekick";
    ensureHarnessSessionCredential({ sessionKey, agent: "codex" });
    await expect(onComputer(sessionKey, { ...SAMS, reach: "computer" }, "codex")).rejects.toThrow(/Update Sidekick/u);
    expect(launches).toEqual([]);
  });

  it("calls the models at this installation's public address, with the session's own key", async () => {
    const sessionKey = "agent:robin:acp:routed";
    holdHarnessSessionKey({
      keyId: "k1",
      sessionKey,
      harness: "claude",
      access: { token: ENDPOINT_KEY, endpoints: { anthropic: "http://127.0.0.1:9/proxy/anthropic" } }, // secret-scan-ok: the fixture above
    });
    await turn(await onComputer(sessionKey), "hello");
    const meta = logged("session/new")[0]?.params._meta as { claudeCode: { options: { env: Record<string, string> } } };
    expect(meta.claudeCode.options.env.ANTHROPIC_BASE_URL).toBe(PUBLIC.anthropic);
    expect(meta.claudeCode.options.env.ANTHROPIC_AUTH_TOKEN).toBe(ENDPOINT_KEY);
    expect(JSON.stringify(launches)).not.toContain(ENDPOINT_KEY);
  });

  it("registers its key files with the Vault at the ensure, before anything opens, and lets them go at the close", async () => {
    const sessionKey = "agent:robin:acp:keys";
    const handle = await onComputer(sessionKey);
    expect(hasHarnessKeyFileSink(sessionKey)).toBe(true);
    expect(launches).toEqual([]);
    await runtime.close({ handle, reason: "test" });
    expect(hasHarnessKeyFileSink(sessionKey)).toBe(false);
  });

  it("shares one adapter on the computer between two sessions there, and none with this installation", async () => {
    await turn(await onComputer("agent:robin:acp:s1"), "hello");
    await turn(await onComputer("agent:robin:acp:s2"), "hello");
    keyFor("agent:claude:acp:here", "claude");
    const here = await runtime.ensureSession({
      sessionKey: "agent:claude:acp:here",
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await turn(here, "hello");
    expect(launches.map((entry) => entry.where)).toEqual(["computer", "here"]);
    expect(new Set(logged("session/new").map((entry) => entry.pid)).size).toBe(2);
  });

  // A-1125-48: refused at the ensure, which a start's spawn runs before it answers, so a start says so itself and its
  // rollback leaves no session; before, the ensure passed, the start answered "accepted" and the first turn was refused.
  it("refuses with a sentence at the ensure, before anything exists: Windows, folder reach with no sandbox, away", async () => {
    facts = { ...facts, platform: "win32" };
    await expect(onComputer("agent:robin:acp:win")).rejects.toThrow(/cmd\.exe/u);
    facts = { ...facts, platform: "freebsd" };
    await expect(onComputer("agent:robin:acp:bsd")).rejects.toThrow(/no sandbox on Sam's server .*not started there/u);
    facts = { connected: false };
    await expect(onComputer("agent:robin:acp:off")).rejects.toThrow(/not connected/u);
    expect(launches).toEqual([]);
  });

  it("is still refused at its open when its computer goes away after a good ensure", async () => {
    const handle = await onComputer("agent:robin:acp:then-away");
    facts = { connected: false };
    await expect(turn(handle, "hello")).rejects.toThrow(/not connected/u);
    expect(launches).toEqual([]);
  });

  // Frank, 21 Nov 2026: Arc's account works the same everywhere. A routed Codex reads Arc's endpoint from a settings home
  // Arc writes, which on a computer is in Arc's folder there; its key stays in the process's environment.
  it("writes a routed harness's settings home in Arc's folder on the computer and points it there", async () => {
    const sessionKey = "agent:codex:acp:routed-there";
    recordHarnessSessionRoute(sessionKey, true);
    holdHarnessSessionKey({
      keyId: "k2",
      sessionKey,
      harness: "codex",
      access: { token: ENDPOINT_KEY, endpoints: { openai: "http://127.0.0.1:9/proxy/openai/v1" } }, // secret-scan-ok: the fixture above
    });
    const handle = await onComputer(sessionKey, { ...SAMS, reach: "computer" }, "codex");
    expect((await turn(handle, "hello")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    const settingsHome = path.join(dir, "computer-home", ".player-one", "harnesses", "codex", "arc-endpoint");
    const config = fs.readFileSync(path.join(settingsHome, "config.toml"), "utf8");
    // The computer calls this installation's public address, with the key in the variable the config names.
    expect(config).toContain(`base_url = "${PUBLIC.openai}"`);
    expect(config).not.toContain(ENDPOINT_KEY);
    const launch = launches.filter((entry) => entry.where === "computer").at(-1)?.launch;
    expect(launch?.env.CODEX_HOME).toBe(settingsHome);
    expect(launch?.env.P1_SEAT_KEY).toBe(ENDPOINT_KEY);
    // Nothing of this installation's state dir is named there.
    expect(JSON.stringify(launch?.env)).not.toContain(path.join(dir, "state"));
  });

  it("stages a >32 KiB Codex hand-over into a per-session CODEX_HOME on the computer instead of CODEX_CONFIG", async () => {
    const sidekickEnvCap = 32 * 1024;
    const largePromptA = `REVIEW_HEAD_A_${"x".repeat(sidekickEnvCap + 64)}_REVIEW_TAIL_A`;
    const largePromptB = `REVIEW_HEAD_B_${"y".repeat(sidekickEnvCap + 64)}_REVIEW_TAIL_B`;
    const sessionA = "agent:codex:acp:large-handover-computer-a";
    const sessionB = "agent:codex:acp:large-handover-computer-b";
    keyFor(sessionA, "codex");
    keyFor(sessionB, "codex");
    const handleA = await runtime.ensureSession({
      sessionKey: sessionA,
      agent: "codex",
      mode: "persistent",
      computer: { ...SAMS, reach: "computer" },
      systemPrompt: largePromptA,
    });
    const handleB = await runtime.ensureSession({
      sessionKey: sessionB,
      agent: "codex",
      mode: "persistent",
      computer: { ...SAMS, reach: "computer" },
      systemPrompt: largePromptB,
    });
    expect((await turn(handleA, "hello A")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect((await turn(handleB, "hello B")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    const computerLaunches = launches.filter((entry) => entry.where === "computer").map((entry) => entry.launch);
    expect(computerLaunches).toHaveLength(2);
    for (const launch of computerLaunches) {
      expect(launch.env.CODEX_CONFIG).toBeUndefined();
      for (const [name, value] of Object.entries(launch.env)) {
        expect(Buffer.byteLength(value, "utf8"), `env ${name} exceeds Sidekick 32768-byte cap`).toBeLessThanOrEqual(
          sidekickEnvCap,
        );
      }
      expect(launch.env.P1_SEAT_KEY).toBe(ENDPOINT_KEY);
      expect(JSON.stringify(launch.env)).not.toContain(path.join(dir, "state"));
    }
    const sharedHome = path.join(dir, "computer-home", ".player-one", "harnesses", "codex", "arc-endpoint");
    const homeA = computerLaunches[0]?.env.CODEX_HOME ?? "";
    const homeB = computerLaunches[1]?.env.CODEX_HOME ?? "";
    expect(homeA).not.toBe(homeB);
    expect(homeA.startsWith(`${sharedHome}${path.sep}session-`)).toBe(true);
    expect(homeB.startsWith(`${sharedHome}${path.sep}session-`)).toBe(true);
    const configA = fs.readFileSync(path.join(homeA, "config.toml"), "utf8");
    const configB = fs.readFileSync(path.join(homeB, "config.toml"), "utf8");
    expect(configA).toContain(`base_url = "${PUBLIC.openai}"`);
    expect(configA).toContain("REVIEW_HEAD_A_");
    expect(configA).toContain("_REVIEW_TAIL_A");
    expect(configA).not.toContain("REVIEW_HEAD_B_");
    expect(configA).not.toContain(ENDPOINT_KEY);
    expect(configB).toContain("REVIEW_HEAD_B_");
    expect(configB).toContain("_REVIEW_TAIL_B");
    expect(configB).not.toContain("REVIEW_HEAD_A_");
    expect(fs.statSync(path.join(homeA, "config.toml")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(homeA).mode & 0o777).toBe(0o700);
    // Shared arc-endpoint home is never overwritten with developer_instructions.
    expect(fs.existsSync(path.join(sharedHome, "config.toml"))).toBe(false);
    // Closing session A removes only session A's home, leaving session B intact.
    await runtime.close({ handle: handleA, reason: "test" });
    expect(fs.existsSync(homeA)).toBe(false);
    expect(fs.existsSync(homeB)).toBe(true);
    await runtime.close({ handle: handleB, reason: "test" });
    expect(fs.existsSync(homeB)).toBe(false);
  });

  it("keeps small Codex hand-overs in CODEX_CONFIG on the computer and removes per-session homes when a fresh start fails", async () => {
    const smallKey = "agent:codex:acp:small-handover-computer";
    keyFor(smallKey, "codex");
    const smallHandle = await runtime.ensureSession({
      sessionKey: smallKey,
      agent: "codex",
      mode: "persistent",
      computer: { ...SAMS, reach: "computer" },
      systemPrompt: "Small review instructions.",
    });
    expect((await turn(smallHandle, "hello")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    const smallLaunch = launches.filter((entry) => entry.where === "computer").at(-1)?.launch;
    expect(JSON.parse(smallLaunch?.env.CODEX_CONFIG ?? "{}")).toEqual({
      developer_instructions: "Small review instructions.",
    });
    expect(smallLaunch?.env.CODEX_HOME).toBe(
      path.join(dir, "computer-home", ".player-one", "harnesses", "codex", "arc-endpoint"),
    );
    await runtime.close({ handle: smallHandle, reason: "test" });
    // Shared home is never deleted when a small-hand-over session closes.
    expect(
      fs.existsSync(
        path.join(dir, "computer-home", ".player-one", "harnesses", "codex", "arc-endpoint", "config.toml"),
      ),
    ).toBe(true);

    // When a fresh large-hand-over session dies during open, its per-session home is cleaned up immediately.
    const dyingKey = "agent:codex:acp:dying-large-computer";
    keyFor(dyingKey, "codex");
    const sharedHome = path.join(dir, "computer-home", ".player-one", "harnesses", "codex", "arc-endpoint");
    const dyingHandle = await runtime.ensureSession({
      sessionKey: dyingKey,
      agent: "codex",
      mode: "persistent",
      computer: { ...SAMS, reach: "computer" },
      systemPrompt: `DYING_${"z".repeat(32 * 1024 + 64)}`,
    });
    // Simulate the computer rejecting launch after staging by dropping connection during open.
    const beforeDirs = fs.readdirSync(sharedHome).filter((name) => name.startsWith("session-"));
    expect(beforeDirs).toEqual([]);
    const prevTransport = runtime;
    void prevTransport;
    // Trigger open with a failing fake command via a dedicated runtime whose computer adapter dies at startup.
    const local = new LocalProcessTransport();
    const dyingRuntime = new ArcHarnessRuntime({
      definitionOf: (agent) =>
        agent === "codex"
          ? {
              ...CODEX_HARNESS,
              acp: { ...CODEX_HARNESS.acp, command: `${process.execPath} -e process.exit(2)` },
            }
          : undefined,
      transport: recording("here", local),
      sharedProcessCwd: () => dir,
      computer: {
        transport: () => recording("computer", local),
        facts: () => facts,
        publicEndpoints: () => PUBLIC,
        ensureHome: async () => home,
        writeFolder: async ({ harness, folder, files }) => {
          const target = path.join(dir, "computer-home", ".player-one", "harnesses", harness, ...folder.split("/"));
          fs.mkdirSync(target, { recursive: true, mode: 0o700 });
          for (const [name, content] of Object.entries(files)) {
            fs.writeFileSync(path.join(target, name), content, { mode: 0o600 });
          }
          return target;
        },
        removeFolder: async ({ harness, folder }) => {
          const target = path.join(dir, "computer-home", ".player-one", "harnesses", harness, "arc-endpoint", folder);
          if (!fs.existsSync(target)) {
            return false;
          }
          fs.rmSync(target, { recursive: true, force: true });
          return true;
        },
        launchEnv: async () => computerLaunchEnv,
      },
      relayMcp: relay,
      relayDeps,
    });
    try {
      const deadHandle = await dyingRuntime.ensureSession({
        sessionKey: dyingKey,
        agent: "codex",
        mode: "persistent",
        computer: { ...SAMS, reach: "computer" },
        systemPrompt: `DYING_${"z".repeat(32 * 1024 + 64)}`,
      });
      await expect(
        collect(dyingRuntime.runTurn({ handle: deadHandle, text: "hello", mode: "prompt", requestId: "r-dead" })),
      ).rejects.toThrow();
      expect(fs.readdirSync(sharedHome).filter((name) => name.startsWith("session-"))).toEqual([]);
    } finally {
      await dyingRuntime.stop();
      await runtime.close({ handle: dyingHandle, reason: "test" });
    }
  });

  // Security review of arc/ha-int 60122f12a3, H3: approve-all answered a folder session's way out of its folder.
  it("refuses a folder session's call that names no place in its folder, and approves it with computer reach", async () => {
    const picked = async (sessionKey: string, computer: AcpRuntimeComputer) => {
      const events = await turn(await onComputer(sessionKey, computer), "#permission");
      return (
        events.find((event) => event.type === "text_delta" && event.text.startsWith("picked ")) as { text: string }
      ).text;
    };
    expect(await picked("agent:robin:acp:folder", SAMS)).toContain('"optionId":"no"');
    expect(await picked("agent:robin:acp:whole", { ...SAMS, reach: "computer" })).toContain('"optionId":"once"');
  });

  // Security review M4: computer reach's ask-for-nothing mode kept the read-only rule from ever reading a prompt.
  it("keeps a read-only session on computer reach out of bypassPermissions", async () => {
    keyFor("agent:robin:acp:ro", "claude");
    const handle = await runtime.ensureSession({
      sessionKey: "agent:robin:acp:ro",
      agent: "claude",
      mode: "persistent",
      computer: { ...SAMS, reach: "computer" },
      readOnly: true,
    });
    await turn(handle, "hello");
    expect(logged("session/set_mode").map((entry) => entry.params.modeId)).not.toContain("bypassPermissions");
  });
});

describe("a session the runtime no longer holds", () => {
  // Security review L14: opened from its handle alone it ran with read-only off, no MCP list and no hand-over.
  it("is refused rather than opened from its handle with the least safe defaults", async () => {
    const handle = await onComputer("agent:robin:acp:gone");
    await runtime.close({ handle, reason: "test" });
    await expect(turn(handle, "hello")).rejects.toMatchObject({ code: "ACP_SESSION_INIT_FAILED" });
    expect(launches).toEqual([]);
  });
});

describe("boot resume waits for a Sidekick node to reconnect", () => {
  it("waits inside the boot startup window until the node connects, then resumes the stored session", async () => {
    const sessionKey = "agent:robin:acp:boot-resume";
    keyFor(sessionKey, "claude");
    // After restart, Sidekick is not yet connected when the held resume runs.
    facts = { connected: false };
    holdAcpBackendsForStartup({ computerMaxWaitMs: 5_000 });
    let waitedNode: string | undefined;
    let waitedTimeoutMs: number | undefined;
    waitForConnectedMock = async (nodeId, opts) => {
      waitedNode = nodeId;
      waitedTimeoutMs = opts.timeoutMs;
      await new Promise((resolve) => setTimeout(resolve, 10));
      facts = { connected: true, platform: "linux", displayName: "Sam's server", relay: true };
      return true;
    };

    const resumed = await runtime.ensureSession({
      sessionKey,
      agent: "claude",
      mode: "persistent",
      resumeSessionId: "stored-1",
      computer: SAMS,
      waitForComputer: {},
    });
    expect(waitedNode).toBe(SAMS.nodeId);
    expect(waitedTimeoutMs).toBeGreaterThan(0);
    expect(resumed.backendSessionId).toBe("stored-1");
    expect(logged("session/resume").map((entry) => entry.params.sessionId)).toEqual(["stored-1"]);
    expect((await turn(resumed, "after restart")).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
  });

  it("fails clearly with ACP_SESSION_INIT_FAILED when the node never reconnects within the bound", async () => {
    const sessionKey = "agent:robin:acp:boot-timeout";
    keyFor(sessionKey, "claude");
    facts = { connected: false };
    holdAcpBackendsForStartup({ computerMaxWaitMs: 5_000 });
    const waitSpy = vi.fn(async (_nodeId: string, opts: { timeoutMs: number }) => {
      expect(opts.timeoutMs).toBeGreaterThan(0);
      expect(opts.timeoutMs).toBeLessThanOrEqual(5_000);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return false;
    });
    waitForConnectedMock = waitSpy;

    await expect(
      runtime.ensureSession({
        sessionKey,
        agent: "claude",
        mode: "persistent",
        computer: SAMS,
        waitForComputer: {},
      }),
    ).rejects.toMatchObject({
      code: "ACP_SESSION_INIT_FAILED",
      message: expect.stringMatching(/sams-server did not reconnect within \d+s after gateway startup/u),
    });
    expect(waitSpy).toHaveBeenCalledTimes(1);
    expect(launches).toEqual([]);
  });

  it("stops waiting immediately with ACP_TURN_FAILED when aborted mid-wait", async () => {
    const sessionKey = "agent:robin:acp:boot-abort";
    keyFor(sessionKey, "claude");
    facts = { connected: false };
    holdAcpBackendsForStartup({ computerMaxWaitMs: 5_000 });
    const controller = new AbortController();
    waitForConnectedMock = (_nodeId, opts) =>
      new Promise<boolean>((resolve) => {
        opts.signal?.addEventListener("abort", () => resolve(false), { once: true });
      });

    const pending = runtime.ensureSession({
      sessionKey,
      agent: "claude",
      mode: "persistent",
      computer: SAMS,
      waitForComputer: { signal: controller.signal },
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      code: "ACP_TURN_FAILED",
      message: "ACP operation aborted.",
    });
    expect(launches).toEqual([]);
  });

  it("does not wait outside a boot window or on non-turn ensures", async () => {
    const sessionKey = "agent:robin:acp:no-wait";
    keyFor(sessionKey, "claude");
    facts = { connected: false };
    const waitSpy = vi.fn(async () => true);
    waitForConnectedMock = waitSpy;

    // Outside a boot window, even with waitForComputer set, nothing waits.
    await expect(
      runtime.ensureSession({
        sessionKey,
        agent: "claude",
        mode: "persistent",
        computer: SAMS,
        waitForComputer: {},
      }),
    ).rejects.toThrow(/not connected now/u);
    expect(waitSpy).not.toHaveBeenCalled();

    // Even during a boot window, an interactive start (no waitForComputer) fails fast.
    holdAcpBackendsForStartup({ computerMaxWaitMs: 5_000 });
    await expect(onComputer("agent:robin:acp:interactive-start")).rejects.toThrow(/not connected now/u);
    expect(waitSpy).not.toHaveBeenCalled();
  });
});
