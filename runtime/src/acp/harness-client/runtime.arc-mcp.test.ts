// Arc's own MCP for every bridged harness on this installation (plan `harness-agents`, decision 12; lane L), through
// Arc's client against the stand-in adapter: the bridge with the session's own relay socket, every line on it answered
// as that session, and hostile checks that the session's credential is never on a command line, in an environment, a
// file, a log line or an error, since it never leaves the gateway.

import fs from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CODEX_HARNESS,
  COPILOT_HARNESS,
  HARNESS_ARC_MCP_RELAY_ENV,
  type HarnessDefinition,
  KIMI_HARNESS,
  OPENCODE_HARNESS,
} from "../../canon/harnesses/index.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import type { HarnessMcpAnswer } from "../../mcp-server/harness-session/in-process.js";
import {
  holdHarnessSessionKey,
  readHarnessSessionEndpointAccess,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntimeEnsureInput, AcpRuntimeHandle } from "../runtime/types.js";
import { ARC_MCP_BRIDGE_SCRIPT } from "./arc-mcp-bridge-script.js";
import { ArcMcpRelaySockets } from "./arc-mcp-relay-socket.js";
import type { ArcMcpRelayDeps } from "./arc-mcp-relay.js";
import { ArcHarnessRuntime } from "./runtime.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const ENDPOINT_KEY = "ehk-arc-mcp-endpoint-key-fixture"; // secret-scan-ok: a fixture, no real key
const records: string[] = [];
let unregister: () => void;
let logDir: string;
let dir: string;
let logPath: string;
let runtime: ArcHarnessRuntime;
let savedStateDir: string | undefined;

type Logged = { pid: number; argv: string[]; method: string; params: Record<string, unknown> };

function logged(method?: string): Logged[] {
  const lines = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [];
  return lines.map((line) => JSON.parse(line) as Logged).filter((entry) => !method || entry.method === method);
}

function fake(definition: HarnessDefinition, extra = ""): HarnessDefinition {
  return {
    ...definition,
    acp: { ...definition.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath} ${extra}`.trim() },
  };
}

/** Each catalogue the gateway asked for, by the session it was asked as. */
const catalogueAsks: string[] = [];
/** Each line the relay answered, by the session it answered as. */
const answeredAs: string[] = [];

const relayDeps: ArcMcpRelayDeps = {
  // As the door answers: the tools of the session whose relay asks, and nobody else's.
  catalogue: async (sessionKey) => {
    catalogueAsks.push(sessionKey);
    return { protocolVersion: "2025-06-18", capabilities: { tools: {} }, tools: [{ name: `tools-of-${sessionKey}` }] };
  },
  answer: (async (params: { sessionKey: string; message: { id?: unknown } }): Promise<HarnessMcpAnswer> => {
    answeredAs.push(params.sessionKey);
    return {
      kind: "answer",
      message: { jsonrpc: "2.0", id: params.message.id as number, result: { as: params.sessionKey } },
    };
  }) as ArcMcpRelayDeps["answer"],
};

function makeRuntime(definitions: Record<string, HarnessDefinition>): ArcHarnessRuntime {
  return new ArcHarnessRuntime({
    definitionOf: (agent) => (agent ? definitions[agent] : undefined),
    sharedProcessCwd: () => dir,
    sockets: new ArcMcpRelaySockets({ tmpDir: () => dir }),
    relayDeps,
    idleMs: 50,
  });
}

/** Connects to a relay socket as the bridge does, sends one request, and answers the greeting and the answer. */
function askRelay(socketPath: string, request: Record<string, unknown>): Promise<[unknown, unknown]> {
  return new Promise((resolve, reject) => {
    let data = "";
    const socket = connect(socketPath);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => {
      data += chunk;
      const lines = data.split("\n").filter(Boolean);
      if (lines.length >= 2) {
        socket.destroy();
        resolve([JSON.parse(lines[0] ?? "null"), JSON.parse(lines[1] ?? "null")]);
      }
    });
    socket.on("error", reject);
  });
}

type BridgeEntry = { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> };

/** The relay socket a session's bridge entry names. */
function relayOf(entry: BridgeEntry | undefined): string {
  return entry?.env.find((variable) => variable.name === HARNESS_ARC_MCP_RELAY_ENV)?.value ?? "";
}

/** Mints the session's credential, as the manager does; answers it. */
function connected(sessionKey: string, agent: string): string {
  ensureHarnessSessionCredential({ sessionKey, starterSessionKey: "agent:main:main", agent });
  return readHarnessSessionMcpAccess(sessionKey)?.token as string;
}

/** Routes the session through Arc's endpoint, so it runs on the settings home Arc writes. */
function routed(sessionKey: string, harness: string): void {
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

/**
 * Ensures a session and opens it now, holding its endpoint key first as a turn makes one before its harness opens (a
 * keyless open is refused, re-review of lane W, A), unless the test routed it itself.
 */
async function ensureOpen(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
  if (!readHarnessSessionEndpointAccess(input.sessionKey) && input.agent) {
    routed(input.sessionKey, input.agent);
  }
  return await runtime.open(await runtime.ensureSession(input));
}

function procText(pid: number, file: "environ" | "cmdline"): string {
  return process.platform === "linux" ? fs.readFileSync(`/proc/${pid}/${file}`, "utf8") : "";
}

function procEnv(pid: number): Record<string, string> {
  return Object.fromEntries(
    procText(pid, "environ")
      .split("\0")
      .filter(Boolean)
      .map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)]),
  );
}

beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-mcp-log-"));
  setLoggerOverride({ level: "trace", file: path.join(logDir, "gateway.log") });
  unregister = registerLogTransport((record) => {
    records.push(JSON.stringify(record));
  });
});

afterAll(() => {
  unregister();
  resetLogger();
  fs.rmSync(logDir, { recursive: true, force: true });
});

beforeEach(() => {
  records.length = 0;
  catalogueAsks.length = 0;
  answeredAs.length = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-mcp-"));
  logPath = path.join(dir, "agent.jsonl");
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
  resetHarnessSessionKeysForTests();
  resetHarnessSessionCredentialsForTests();
});

afterEach(async () => {
  await runtime?.stop();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

const CREDENTIAL_SHAPE = /eh_[A-Za-z0-9_-]{20,}/u;

describe("Arc's MCP for a harness that takes session/new's servers", () => {
  it.each([
    ["codex", CODEX_HARNESS],
    ["kimi", KIMI_HARNESS],
    ["opencode", OPENCODE_HARNESS],
  ] as const)(
    "gives %s the bridge with its own relay socket, and no credential anywhere",
    async (agent, definition) => {
      runtime = makeRuntime({ [agent]: fake(definition) });
      const sessionKey = `agent:${agent}:acp:mcp`;
      const credential = connected(sessionKey, agent); // secret-scan-ok: a minted test credential
      const handle = await ensureOpen({ sessionKey, agent, mode: "persistent", cwd: dir });
      const opened = logged("session/new").at(-1) as Logged;
      const servers = opened.params.mcpServers as BridgeEntry[];
      expect(servers).toEqual([
        {
          name: "player-one",
          command: process.execPath,
          args: ["--input-type=module", "-e", ARC_MCP_BRIDGE_SCRIPT],
          env: [{ name: HARNESS_ARC_MCP_RELAY_ENV, value: expect.stringMatching(/\/p1mcp-[^/]+\/s$/u) }],
        },
      ]);
      expect(runtime.sessionHasPlayerOneMcp({ handle })).toBe(true);
      const socketPath = relayOf(servers[0]);
      expect(fs.statSync(path.dirname(socketPath)).mode & 0o777).toBe(0o700);
      // The relay greets with this session's catalogue, and answers as this session.
      const [greeting, answer] = await askRelay(socketPath, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(greeting).toMatchObject({ tools: [{ name: `tools-of-${sessionKey}` }] });
      expect(answer).toEqual({ jsonrpc: "2.0", id: 1, result: { as: sessionKey } });
      if (process.platform === "linux") {
        expect(procEnv(opened.pid)[HARNESS_ARC_MCP_RELAY_ENV]).toBe(socketPath);
      }
      for (const text of [
        JSON.stringify(logged()),
        opened.argv.join(" "),
        procText(opened.pid, "cmdline"),
        procText(opened.pid, "environ"),
        records.join("\n"),
      ]) {
        expect(text).not.toContain(credential);
        expect(text).not.toMatch(CREDENTIAL_SHAPE);
      }
      // The socket goes with the session.
      await runtime.close({ handle, reason: "test" });
      expect(fs.existsSync(socketPath)).toBe(false);
    },
  );

  it("gives each of two sessions of one harness its own socket, each answered as itself only", async () => {
    runtime = makeRuntime({ kimi: fake(KIMI_HARNESS) });
    connected("agent:kimi:acp:a", "kimi");
    connected("agent:kimi:acp:b", "kimi");
    await ensureOpen({ sessionKey: "agent:kimi:acp:a", agent: "kimi", mode: "persistent", cwd: dir });
    await ensureOpen({ sessionKey: "agent:kimi:acp:b", agent: "kimi", mode: "persistent", cwd: dir });
    const [first, second] = logged("session/new");
    const a = relayOf((first?.params.mcpServers as BridgeEntry[] | undefined)?.[0]);
    const b = relayOf((second?.params.mcpServers as BridgeEntry[] | undefined)?.[0]);
    expect(a).not.toBe(b);
    expect((await askRelay(a, { jsonrpc: "2.0", id: 1, method: "ping" }))[1]).toMatchObject({
      result: { as: "agent:kimi:acp:a" },
    });
    expect((await askRelay(b, { jsonrpc: "2.0", id: 1, method: "ping" }))[1]).toMatchObject({
      result: { as: "agent:kimi:acp:b" },
    });
    expect(answeredAs).toEqual(["agent:kimi:acp:a", "agent:kimi:acp:b"]);
    expect(first?.pid).not.toBe(second?.pid);
  });

  it("asks for the catalogue once for each credential, and again for one minted again", async () => {
    runtime = makeRuntime({ kimi: fake(KIMI_HARNESS) });
    const sessionKey = "agent:kimi:acp:once";
    connected(sessionKey, "kimi");
    const handle = await ensureOpen({ sessionKey, agent: "kimi", mode: "persistent", cwd: dir });
    for await (const event of runtime.runTurn({ handle, text: "hello", mode: "prompt", requestId: "r1" })) {
      expect(event.type).not.toBe("error");
    }
    expect(catalogueAsks).toEqual([sessionKey]);
    ensureHarnessSessionCredential({ sessionKey, starterSessionKey: "agent:other:main", agent: "kimi" });
    for await (const event of runtime.runTurn({ handle, text: "again", mode: "prompt", requestId: "r2" })) {
      expect(event.type).not.toBe("error");
    }
    expect(catalogueAsks).toEqual([sessionKey, sessionKey]);
  });

  it("keeps the endpoint key out of what an open refused with its servers quoted says, and out of every log line", async () => {
    runtime = makeRuntime({ opencode: fake(OPENCODE_HARNESS, "--echo-new-error") });
    const sessionKey = "agent:opencode:acp:echo";
    const credential = connected(sessionKey, "opencode"); // secret-scan-ok: a minted test credential
    routed(sessionKey, "opencode");
    let thrown: unknown;
    try {
      await ensureOpen({ sessionKey, agent: "opencode", mode: "persistent", cwd: dir });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const said = `${(thrown as Error).message} ${String((thrown as Error).cause)}`;
    expect(said).toContain("Invalid params");
    for (const secret of [credential, ENDPOINT_KEY]) {
      expect(said).not.toContain(secret);
      expect(records.join("\n")).not.toContain(secret);
    }
  });
});

describe("Arc's MCP for a harness that takes stdio servers only at launch", () => {
  // GitHub Copilot CLI 1.0.114 refuses a stdio server in session/new ("Rejecting non-http/sse MCP server … from
  // client") and takes one in `--additional-mcp-config`; it hands its own environment to the servers it starts.
  it("puts the bridge on the session's own command line, with the relay in its environment and no credential anywhere", async () => {
    runtime = makeRuntime({ copilot: fake(COPILOT_HARNESS) });
    const sessionKey = "agent:copilot:acp:mcp";
    const credential = connected(sessionKey, "copilot"); // secret-scan-ok: a minted test credential
    const handle = await ensureOpen({ sessionKey, agent: "copilot", mode: "persistent", cwd: dir });
    const opened = logged("session/new").at(-1) as Logged;
    // Nothing in session/new for Copilot to refuse unseen.
    expect(opened.params.mcpServers).toEqual([]);
    const flag = opened.argv.indexOf("--additional-mcp-config");
    expect(flag).toBeGreaterThan(-1);
    expect(JSON.parse(opened.argv[flag + 1] ?? "{}")).toEqual({
      mcpServers: {
        "player-one": {
          type: "local",
          command: process.execPath,
          args: ["--input-type=module", "-e", ARC_MCP_BRIDGE_SCRIPT],
          tools: ["*"],
        },
      },
    });
    expect(runtime.sessionHasPlayerOneMcp({ handle })).toBe(true);
    if (process.platform === "linux") {
      // The relay's socket is in the session's own process environment, which Copilot hands to the bridge.
      const socketPath = procEnv(opened.pid)[HARNESS_ARC_MCP_RELAY_ENV] ?? "";
      expect(socketPath).toMatch(/\/p1mcp-[^/]+\/s$/u);
      const [greeting, answer] = await askRelay(socketPath, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(greeting).toMatchObject({ tools: [{ name: `tools-of-${sessionKey}` }] });
      expect(answer).toEqual({ jsonrpc: "2.0", id: 1, result: { as: sessionKey } });
    }
    for (const text of [
      opened.argv.join(" "),
      procText(opened.pid, "cmdline"),
      procText(opened.pid, "environ"),
      records.join("\n"),
    ]) {
      expect(text).not.toContain(credential);
      expect(text).not.toMatch(CREDENTIAL_SHAPE);
    }
  });
});

describe("OpenCode's own loopback server", () => {
  // Live check on instance.example.com (21 Nov 2026): `opencode acp` served its HTTP API on 127.0.0.1:4096 with no password.
  it("gets a password of its own session's, in that process's environment and nowhere else", async () => {
    runtime = makeRuntime({ opencode: fake(OPENCODE_HARNESS) });
    await ensureOpen({ sessionKey: "agent:opencode:acp:p1", agent: "opencode", mode: "persistent", cwd: dir });
    await ensureOpen({ sessionKey: "agent:opencode:acp:p2", agent: "opencode", mode: "persistent", cwd: dir });
    const opened = logged("session/new");
    expect(opened).toHaveLength(2);
    if (process.platform !== "linux") {
      return;
    }
    const passwords = opened.map((entry) => procEnv(entry.pid).OPENCODE_SERVER_PASSWORD ?? ""); // secret-scan-ok: read from the test process
    expect(passwords.every((password) => password.length >= 32)).toBe(true);
    expect(new Set(passwords).size).toBe(2);
    for (const [index, entry] of opened.entries()) {
      const password = passwords[index]; // secret-scan-ok: read from the test process
      expect(procText(entry.pid, "cmdline")).not.toContain(password);
      expect(JSON.stringify(logged())).not.toContain(password);
      expect(records.join("\n")).not.toContain(password);
    }
  });

  it("keeps the same password across the session's turns, so a turn does not start its process again", async () => {
    runtime = makeRuntime({ opencode: fake(OPENCODE_HARNESS) });
    const handle = await ensureOpen({
      sessionKey: "agent:opencode:acp:same",
      agent: "opencode",
      mode: "persistent",
      cwd: dir,
    });
    for (const text of ["one", "two"]) {
      for await (const event of runtime.runTurn({ handle, text, mode: "prompt", requestId: text })) {
        expect(event.type).not.toBe("error");
      }
    }
    expect(logged("session/new")).toHaveLength(1);
    expect(new Set(logged().map((entry) => entry.pid)).size).toBe(1);
  });
});
