// Arc's own MCP for Kimi Code, OpenCode and Pi on this installation (plan `harness-agents`, decision 12), through Arc's
// client against the stand-in adapter, and hostile checks for the credential it carries: never on a command line, in
// a process's environment where it can be kept out, in a log line or an error, and only ever the session's own.

import fs from "node:fs";
import { connect } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  HARNESS_ARC_MCP_AUTH_FILE_ENV,
  type HarnessDefinition,
  KIMI_HARNESS,
  OPENCODE_HARNESS,
  PI_HARNESS,
} from "../../canon/harnesses/index.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntimeEnsureInput, AcpRuntimeHandle } from "../runtime/types.js";
import { HarnessMcpCredentialFiles } from "./mcp-credential-file.js";
import { ArcHarnessRuntime } from "./runtime.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const MCP_URL = "http://127.0.0.1:18789/mcp";
const ENDPOINT_KEY = "ehk-arc-mcp-endpoint-key-fixture"; // secret-scan-ok: a fixture, no real key
const records: string[] = [];
let unregister: () => void;
let logDir: string;
let dir: string;
let logPath: string;
let runtime: ArcHarnessRuntime;
let savedStateDir: string | undefined;

type Logged = { pid: number; argv: string[]; method: string; params: Record<string, unknown> };
type HttpServer = { type?: string; name: string; url?: string; headers?: Array<{ name: string; value: string }> };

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

/** Each catalogue the gateway asked the route for, by the credential it was asked with. */
const catalogueAsks: string[] = [];

function makeRuntime(definitions: Record<string, HarnessDefinition>): ArcHarnessRuntime {
  return new ArcHarnessRuntime({
    definitionOf: (agent) => (agent ? definitions[agent] : undefined),
    prepareOwnLogin: async () => {},
    sharedProcessCwd: () => dir,
    credentialFiles: new HarnessMcpCredentialFiles({ tmpDir: () => dir }),
    // As the route answers: the tools of the agent whose credential asks, and nobody else's.
    catalogue: async (access) => {
      catalogueAsks.push(access.token);
      return {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        tools: [{ name: `tools-of-${access.token.slice(-6)}` }],
      };
    },
    idleMs: 50,
  });
}

function readSocket(socketPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    const socket = connect(socketPath);
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      data += chunk;
    });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Mints the session's credential at the gateway's loopback route, as the manager does; answers it. */
function connected(sessionKey: string, agent: string, url = MCP_URL): string {
  ensureHarnessSessionCredential({ sessionKey, starterSessionKey: "agent:main:main", agent, url });
  return readHarnessSessionMcpAccess(sessionKey)?.token as string;
}

/** Routes the session through Arc's endpoint, so it runs on the settings home Arc writes. */
function routed(sessionKey: string, harness: string): void {
  holdHarnessSessionKey({
    keyId: `k-${sessionKey}`,
    sessionKey,
    harness,
    access: { token: ENDPOINT_KEY, endpoints: { openai: "http://127.0.0.1:9/proxy/openai/v1" } }, // secret-scan-ok: the fixture above
  });
}

async function ensureOpen(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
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

describe("Arc's MCP for OpenCode", () => {
  it("is an HTTP server at the gateway's loopback /mcp, the credential in its header and nowhere else", async () => {
    runtime = makeRuntime({ opencode: fake(OPENCODE_HARNESS) });
    for (const agent of ["opencode"]) {
      const sessionKey = `agent:${agent}:acp:mcp`;
      const credential = connected(sessionKey, agent); // secret-scan-ok: a minted test credential
      const handle = await ensureOpen({ sessionKey, agent, mode: "persistent", cwd: dir });
      const opened = logged("session/new").at(-1) as Logged;
      expect(opened.params.mcpServers, agent).toEqual([
        {
          type: "http",
          name: "player-one",
          url: MCP_URL,
          headers: [{ name: "Authorization", value: `Bearer ${credential}` }],
        },
      ]);
      expect(runtime.sessionHasPlayerOneMcp({ handle }), agent).toBe(true);
      expect(opened.argv.join(" ")).not.toContain(credential);
      expect(procText(opened.pid, "cmdline")).not.toContain(credential);
      expect(procText(opened.pid, "environ")).not.toContain(credential);
      expect(records.join("\n")).not.toContain(credential);
    }
  });

  it("gives each of two sessions of one harness only its own credential, each in a process of its own", async () => {
    runtime = makeRuntime({ opencode: fake(OPENCODE_HARNESS) });
    const a = connected("agent:opencode:acp:a", "opencode");
    const b = connected("agent:opencode:acp:b", "opencode");
    await ensureOpen({ sessionKey: "agent:opencode:acp:a", agent: "opencode", mode: "persistent", cwd: dir });
    await ensureOpen({ sessionKey: "agent:opencode:acp:b", agent: "opencode", mode: "persistent", cwd: dir });
    const [first, second] = logged("session/new");
    const header = (entry: Logged | undefined) =>
      ((entry?.params.mcpServers ?? []) as HttpServer[])[0]?.headers?.[0]?.value ?? "";
    expect(header(first)).toBe(`Bearer ${a}`);
    expect(header(second)).toBe(`Bearer ${b}`);
    expect(JSON.stringify(first?.params)).not.toContain(b);
    expect(JSON.stringify(second?.params)).not.toContain(a);
    expect(first?.pid).not.toBe(second?.pid);
  });

  it("sends a credential minted again to the session at its next open, and never the ended one", async () => {
    runtime = makeRuntime({ opencode: fake(OPENCODE_HARNESS) });
    const sessionKey = "agent:opencode:acp:again";
    const ended = connected(sessionKey, "opencode");
    const handle = await ensureOpen({ sessionKey, agent: "opencode", mode: "persistent", cwd: dir });
    // A move to a new manager mints one bound to it and revokes the old.
    ensureHarnessSessionCredential({
      sessionKey,
      starterSessionKey: "agent:other:main",
      agent: "opencode",
      url: MCP_URL,
    });
    const live = readHarnessSessionMcpAccess(sessionKey)?.token as string;
    for await (const event of runtime.runTurn({ handle, text: "hello", mode: "prompt", requestId: "r" })) {
      expect(event.type).not.toBe("error");
    }
    const reopened = logged().filter((entry) => entry.method === "session/new" || entry.method === "session/resume");
    expect(JSON.stringify(reopened.at(-1)?.params)).toContain(live);
    expect(JSON.stringify(reopened.at(-1)?.params)).not.toContain(ended);
  });

  it("is given no server whose address is not this machine's loopback, which /mcp never takes a credential from", async () => {
    runtime = makeRuntime({ opencode: fake(OPENCODE_HARNESS) });
    const sessionKey = "agent:opencode:acp:far";
    const credential = connected(sessionKey, "opencode", "http://arc.example.com/mcp"); // secret-scan-ok: a minted test credential
    await ensureOpen({ sessionKey, agent: "opencode", mode: "persistent", cwd: dir });
    expect(logged("session/new")[0]?.params.mcpServers).toEqual([]);
    expect(fs.readFileSync(logPath, "utf8")).not.toContain(credential);
  });

  it("keeps the credential out of what an open refused with its servers quoted says, and out of every log line", async () => {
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
    expect(said).toContain("[redacted]");
    for (const secret of [credential, ENDPOINT_KEY]) {
      expect(said).not.toContain(secret);
      expect(records.join("\n")).not.toContain(secret);
    }
  });
});

describe("Arc's MCP for Kimi Code", () => {
  // Live check on host.example.com (21 Nov 2026): Kimi Code 2.7.2 gives its model only the tools it has as a session opens, and
  // an HTTP server at /mcp answered too late for it. The bridge answers its catalogue at once.
  it("is the bridge with no credential in its list, its catalogue asked with the session's own credential and handed over the socket", async () => {
    runtime = makeRuntime({ kimi: fake(KIMI_HARNESS) });
    const credentials = {
      a: connected("agent:kimi:acp:a", "kimi"),
      b: connected("agent:kimi:acp:b", "kimi"),
    };
    for (const key of ["a", "b"] as const) {
      await ensureOpen({ sessionKey: `agent:kimi:acp:${key}`, agent: "kimi", mode: "persistent", cwd: dir });
    }
    const opened = logged("session/new");
    expect(opened).toHaveLength(2);
    for (const [index, key] of (["a", "b"] as const).entries()) {
      const entry = opened[index] as Logged;
      const servers = entry.params.mcpServers as Array<{
        name: string;
        command: string;
        args: string[];
        env: unknown[];
      }>;
      expect(servers).toHaveLength(1);
      expect(servers[0]?.name).toBe("player-one");
      expect(servers[0]?.env).toEqual([]);
      expect(servers[0]?.args.at(-1)).toBe(MCP_URL);
      // The socket answers this session's own credential and its own catalogue, and nothing of the other's.
      const answer = await readSocket(servers[0]?.args[1] as string);
      const [first, second] = answer.split("\n");
      expect(first).toBe(credentials[key]);
      expect(JSON.parse(second as string).tools).toEqual([{ name: `tools-of-${credentials[key].slice(-6)}` }]);
      expect(answer).not.toContain(credentials[key === "a" ? "b" : "a"]);
      expect(procText(entry.pid, "environ")).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/u);
      expect(procText(entry.pid, "cmdline")).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/u);
    }
    expect(catalogueAsks.toSorted()).toEqual([credentials.a, credentials.b].toSorted());
    expect(JSON.stringify(logged())).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/u);
    expect(records.join("\n")).not.toMatch(/eh_[A-Za-z0-9_-]{20,}/u);
  });

  it("asks for the catalogue once for each credential, and again for one minted again", async () => {
    runtime = makeRuntime({ kimi: fake(KIMI_HARNESS) });
    const sessionKey = "agent:kimi:acp:once";
    const first = connected(sessionKey, "kimi");
    const handle = await ensureOpen({ sessionKey, agent: "kimi", mode: "persistent", cwd: dir });
    for await (const event of runtime.runTurn({ handle, text: "hello", mode: "prompt", requestId: "r1" })) {
      expect(event.type).not.toBe("error");
    }
    expect(catalogueAsks).toEqual([first]);
    ensureHarnessSessionCredential({ sessionKey, starterSessionKey: "agent:other:main", agent: "kimi", url: MCP_URL });
    const second = readHarnessSessionMcpAccess(sessionKey)?.token as string;
    for await (const event of runtime.runTurn({ handle, text: "again", mode: "prompt", requestId: "r2" })) {
      expect(event.type).not.toBe("error");
    }
    expect(catalogueAsks).toEqual([first, second]);
  });
});

describe("OpenCode's own loopback server", () => {
  // Live check on host.example.com (21 Nov 2026): `opencode acp` served its HTTP API on 127.0.0.1:4096 with no password.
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
      const password = passwords[index] as string; // secret-scan-ok: read from the test process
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

describe("Arc's MCP for Pi", () => {
  it("is named in the mcp.json of Arc's own folder for a routed session, with the header in an owner-only file", async () => {
    runtime = makeRuntime({ pi: fake(PI_HARNESS) });
    const sessionKey = "agent:pi:acp:mcp";
    const credential = connected(sessionKey, "pi"); // secret-scan-ok: a minted test credential
    routed(sessionKey, "pi");
    const handle = await ensureOpen({ sessionKey, agent: "pi", mode: "persistent", cwd: dir });
    const opened = logged("session/new")[0];
    // Its adapter ignores session/new's servers, so none is sent there.
    expect(opened.params.mcpServers).toEqual([]);
    expect(runtime.sessionHasPlayerOneMcp({ handle })).toBe(true);
    const home = path.join(dir, "state", "pi", "arc-endpoint", "other");
    const config = fs.readFileSync(path.join(home, "mcp.json"), "utf8");
    expect(JSON.parse(config)).toEqual({
      mcpServers: {
        "player-one": {
          url: MCP_URL,
          headers: { Authorization: `!cat "$${HARNESS_ARC_MCP_AUTH_FILE_ENV}"` },
          exposure: "direct",
          description: expect.any(String),
        },
      },
    });
    expect(config).not.toContain(credential);
    if (process.platform === "linux") {
      const env = procEnv(opened.pid);
      const file = env[HARNESS_ARC_MCP_AUTH_FILE_ENV];
      expect(fs.readFileSync(file, "utf8")).toBe(`Bearer ${credential}\n`);
      expect(fs.lstatSync(file).mode & 0o777).toBe(0o600);
      expect(fs.lstatSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(env.PI_CODING_AGENT_DIR).toBe(home);
      expect(procText(opened.pid, "environ")).not.toContain(credential);
      expect(procText(opened.pid, "cmdline")).not.toContain(credential);
      // The file and the session's adapter process go when the session closes (as when its agent is deleted or its
      // chat moved to the Trash: the manager closes the runtime then).
      await runtime.close({ handle, reason: "test" });
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(path.dirname(file))).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(alive(opened.pid)).toBe(false);
    }
    expect(records.join("\n")).not.toContain(credential);
  });

  it("gives a session on Pi's own login none, since its folder is the person's and Arc never writes it", async () => {
    runtime = makeRuntime({ pi: fake(PI_HARNESS) });
    const sessionKey = "agent:pi:acp:own";
    connected(sessionKey, "pi");
    const handle = await ensureOpen({ sessionKey, agent: "pi", mode: "persistent", cwd: dir });
    const opened = logged("session/new")[0];
    expect(opened.params.mcpServers).toEqual([]);
    expect(runtime.sessionHasPlayerOneMcp({ handle })).toBe(false);
    if (process.platform === "linux") {
      expect(procEnv(opened.pid)[HARNESS_ARC_MCP_AUTH_FILE_ENV]).toBeUndefined();
    }
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("p1mcp-"))).toEqual([]);
  });
});
