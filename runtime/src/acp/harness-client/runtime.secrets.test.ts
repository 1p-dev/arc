// Hostile checks for what a harness session carries that opens something: its endpoint key and its Player One MCP
// credential. Neither may reach a command line, a log line, or a process other than the session's own. The shared
// adapter's whole environment is read from /proc, where any process of the gateway's user could read it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import { registerLogTransport, resetLogger, setLoggerOverride } from "../../logging/logger.js";
import {
  ensureHarnessSessionCredential,
  readHarnessSessionMcpAccess,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import type { AcpRuntimeEnsureInput, AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const ENDPOINT_KEY = "ehk-hostile-endpoint-key-fixture"; // secret-scan-ok: a fixture, no real key
const records: string[] = [];
let unregister: () => void;
let logDir: string;
let dir: string;
let logPath: string;
let runtime: ArcHarnessRuntime;

type Logged = { pid: number; argv: string[]; method: string; params: Record<string, unknown> };

function logged(): Logged[] {
  return fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Logged);
}

function definitionWith(acp: Partial<HarnessDefinition["acp"]>): HarnessDefinition {
  return {
    ...CLAUDE_HARNESS,
    acp: { ...CLAUDE_HARNESS.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath}`, ...acp },
  };
}

async function drain(events: AsyncIterable<AcpRuntimeEvent>): Promise<AcpRuntimeEvent[]> {
  const out: AcpRuntimeEvent[] = [];
  for await (const event of events) {
    out.push(event);
  }
  return out;
}

function keyed(sessionKey: string): string {
  holdHarnessSessionKey({
    keyId: `k-${sessionKey}`,
    sessionKey,
    harness: "claude",
    access: { token: ENDPOINT_KEY, endpoints: { anthropic: "http://127.0.0.1:9/anthropic" } }, // secret-scan-ok: the fixture above
  });
  ensureHarnessSessionCredential({
    sessionKey,
    starterSessionKey: "agent:main:main",
    agent: "claude",
    url: "http://127.0.0.1:1/mcp",
  });
  return readHarnessSessionMcpAccess(sessionKey)?.token as string;
}

beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-client-log-"));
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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-client-secrets-"));
  logPath = path.join(dir, "agent.jsonl");
  resetHarnessSessionKeysForTests();
  resetHarnessSessionCredentialsForTests();
});

afterEach(async () => {
  await runtime?.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

function procText(pid: number, file: "environ" | "cmdline"): string {
  return process.platform === "linux" ? fs.readFileSync(`/proc/${pid}/${file}`, "utf8") : "";
}

/** Ensures a session and opens it now, as a turn would, so the adapter's answer is there to read. */
async function ensureOpen(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
  return await runtime.open(await runtime.ensureSession(input));
}

describe("a harness session's key and MCP credential", () => {
  it("never reach a command line, a log line or the shared adapter's own environment, through a turn, a reopen and a stop", async () => {
    runtime = new ArcHarnessRuntime({
      definitionOf: () => definitionWith({}),
      prepareOwnLogin: async () => {},
      sharedProcessCwd: () => dir,
      cancelGraceMs: 200,
    });
    const sessionKey = "agent:claude:acp:hostile";
    const credential = keyed(sessionKey); // secret-scan-ok: a minted test credential
    const handle: AcpRuntimeHandle = await ensureOpen({
      sessionKey,
      agent: "claude",
      mode: "persistent",
      cwd: dir,
    });
    await drain(runtime.runTurn({ handle, text: "hello", mode: "prompt", requestId: "r1" }));
    // A key made again changes the session's facts: the next turn reopens it with them.
    holdHarnessSessionKey({
      keyId: "k-again",
      sessionKey,
      harness: "claude",
      access: { token: `${ENDPOINT_KEY}-2`, endpoints: { anthropic: "http://127.0.0.1:9/anthropic" } }, // secret-scan-ok: the fixture above
    });
    const stop = new AbortController();
    const turn = drain(
      runtime.runTurn({ handle, text: "#hang", mode: "prompt", requestId: "r2", signal: stop.signal }),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    stop.abort();
    await turn;

    const entries = logged();
    expect(entries.filter((entry) => entry.method === "session/resume")).toHaveLength(1);
    for (const secret of [ENDPOINT_KEY, credential]) {
      for (const entry of entries) {
        expect(entry.argv.join(" ")).not.toContain(secret);
      }
      expect(records.join("\n")).not.toContain(secret);
      const adapter = entries[0].pid;
      expect(procText(adapter, "environ")).not.toContain(secret);
      expect(procText(adapter, "cmdline")).not.toContain(secret);
    }
    // The MCP credential is in no message to the adapter at all: the bridge reads it from its socket.
    expect(JSON.stringify(entries)).not.toContain(credential);
  });

  it("puts a per-session harness's key in its own process's environment and never in its command line", async () => {
    runtime = new ArcHarnessRuntime({
      definitionOf: () => definitionWith({ process: "per-session", sessionEnv: undefined }),
      prepareOwnLogin: async () => {},
      sharedProcessCwd: () => dir,
    });
    const sessionKey = "agent:claude:acp:own";
    keyed(sessionKey);
    await ensureOpen({ sessionKey, agent: "claude", mode: "persistent", cwd: dir });
    const opened = logged().find((entry) => entry.method === "session/new") as Logged;
    expect(JSON.stringify(opened.params)).not.toContain(ENDPOINT_KEY);
    expect(procText(opened.pid, "cmdline")).not.toContain(ENDPOINT_KEY);
    if (process.platform === "linux") {
      expect(procText(opened.pid, "environ")).toContain(`ANTHROPIC_AUTH_TOKEN=${ENDPOINT_KEY}`);
    }
    expect(records.join("\n")).not.toContain(ENDPOINT_KEY);
  });
});
