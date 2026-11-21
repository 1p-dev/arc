// Arc's own MCP for Kimi Code, OpenCode and Pi on this installation (plan `harness-agents`, decision 12), through Arc's
// client against the stand-in adapter, and hostile checks for the credential it carries: never on a command line, in
// a process's environment where it can be kept out, in a log line or an error, and only ever the session's own.

import fs from "node:fs";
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

function makeRuntime(definitions: Record<string, HarnessDefinition>): ArcHarnessRuntime {
  return new ArcHarnessRuntime({
    definitionOf: (agent) => (agent ? definitions[agent] : undefined),
    prepareOwnLogin: async () => {},
    sharedProcessCwd: () => dir,
    credentialFiles: new HarnessMcpCredentialFiles({ tmpDir: () => dir }),
    idleMs: 50,
  });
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

describe("Arc's MCP for Kimi Code and OpenCode", () => {
  it("is an HTTP server at the gateway's loopback /mcp, the credential in its header and nowhere else", async () => {
    runtime = makeRuntime({ kimi: fake(KIMI_HARNESS), opencode: fake(OPENCODE_HARNESS) });
    for (const agent of ["kimi", "opencode"]) {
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
    runtime = makeRuntime({ kimi: fake(KIMI_HARNESS) });
    const a = connected("agent:kimi:acp:a", "kimi");
    const b = connected("agent:kimi:acp:b", "kimi");
    await ensureOpen({ sessionKey: "agent:kimi:acp:a", agent: "kimi", mode: "persistent", cwd: dir });
    await ensureOpen({ sessionKey: "agent:kimi:acp:b", agent: "kimi", mode: "persistent", cwd: dir });
    const [first, second] = logged("session/new");
    const header = (entry: Logged | undefined) =>
      (entry?.params.mcpServers as HttpServer[])[0]?.headers?.[0]?.value ?? "";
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
    runtime = makeRuntime({ kimi: fake(KIMI_HARNESS) });
    const sessionKey = "agent:kimi:acp:far";
    const credential = connected(sessionKey, "kimi", "http://arc.example.com/mcp"); // secret-scan-ok: a minted test credential
    await ensureOpen({ sessionKey, agent: "kimi", mode: "persistent", cwd: dir });
    expect(logged("session/new")[0]?.params.mcpServers).toEqual([]);
    expect(fs.readFileSync(logPath, "utf8")).not.toContain(credential);
  });

  it("keeps the credential out of what an open refused with its servers quoted says, and out of every log line", async () => {
    runtime = makeRuntime({ kimi: fake(KIMI_HARNESS, "--echo-new-error") });
    const sessionKey = "agent:kimi:acp:echo";
    const credential = connected(sessionKey, "kimi"); // secret-scan-ok: a minted test credential
    routed(sessionKey, "kimi");
    let thrown: unknown;
    try {
      await ensureOpen({ sessionKey, agent: "kimi", mode: "persistent", cwd: dir });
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

describe("Arc's MCP for Pi", () => {
  it("is named in the mcp.json of Arc's own folder for a routed session, with the header in an owner-only file", async () => {
    runtime = makeRuntime({ pi: fake(PI_HARNESS) });
    const sessionKey = "agent:pi:acp:mcp";
    const credential = connected(sessionKey, "pi"); // secret-scan-ok: a minted test credential
    routed(sessionKey, "pi");
    const handle = await ensureOpen({ sessionKey, agent: "pi", mode: "persistent", cwd: dir });
    const opened = logged("session/new")[0] as Logged;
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
      const file = env[HARNESS_ARC_MCP_AUTH_FILE_ENV] as string;
      expect(fs.readFileSync(file, "utf8")).toBe(`Bearer ${credential}\n`);
      expect(fs.lstatSync(file).mode & 0o777).toBe(0o600);
      expect(fs.lstatSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(env.PI_CODING_AGENT_DIR).toBe(home);
      expect(procText(opened.pid, "environ")).not.toContain(credential);
      expect(procText(opened.pid, "cmdline")).not.toContain(credential);
      // The file goes when the session closes.
      await runtime.close({ handle, reason: "test" });
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(path.dirname(file))).toBe(false);
    }
    expect(records.join("\n")).not.toContain(credential);
  });

  it("gives a session on Pi's own login none, since its folder is the person's and Arc never writes it", async () => {
    runtime = makeRuntime({ pi: fake(PI_HARNESS) });
    const sessionKey = "agent:pi:acp:own";
    connected(sessionKey, "pi");
    const handle = await ensureOpen({ sessionKey, agent: "pi", mode: "persistent", cwd: dir });
    const opened = logged("session/new")[0] as Logged;
    expect(opened.params.mcpServers).toEqual([]);
    expect(runtime.sessionHasPlayerOneMcp({ handle })).toBe(false);
    if (process.platform === "linux") {
      expect(procEnv(opened.pid)[HARNESS_ARC_MCP_AUTH_FILE_ENV]).toBeUndefined();
    }
    expect(fs.readdirSync(dir).filter((name) => name.startsWith("p1mcp-"))).toEqual([]);
  });
});
