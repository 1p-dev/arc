// Own-process harness sessions (such as Antigravity and Codex, both local and on paired computers) hold one adapter
// process per session. After `acp.runtime.processIdleMinutes` (default 20 min) of idleness, Arc's idle reaper ends
// the process via `endProcesses("idle")` while keeping the session resumable, tells the harness on its next turn,
// and invalidates remote key files so the next turn rewrites them onto the new stream and tells the new path.

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_HARNESS, CODEX_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import { openNodeProcessStream, type NodeProcessStreamDeps } from "../../infra/node-process-stream-client.js";
import {
  deliverNodeProcessStreamEvent,
  nodeProcessStreamCountForNode,
  resetNodeProcessStreamsForTests,
} from "../../infra/node-process-streams.js";
import {
  SIDEKICK_PROCESS_STREAM_EXIT_EVENT,
  SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT,
  SIDEKICK_STREAM_LIMIT,
} from "../../infra/sidekick-process-stream.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import { ensureRemoteHarnessKeyFiles, resetHarnessKeyFileSinksForTests } from "../../vault/harness-key-files-remote.js";
import type { HarnessKeyRef } from "../../vault/harness-key-refs.js";
import { DEFAULT_ACP_PROCESS_IDLE_MINUTES, resolveOwnProcessIdleMs } from "../control-plane/manager.utils.js";
import type { AcpRuntimeComputer, AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import { ArcHarnessRuntime, type ArcHarnessRuntimeDeps, DEFAULT_OWN_PROCESS_IDLE_MS } from "./runtime.js";
import type { AcpTransport } from "./transport.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const ENDPOINT_KEY = "ehk-idle-reaper-endpoint-key-fixture"; // secret-scan-ok: a fixture, no real key
const NODE = "node-idle-pc";
const PC: AcpRuntimeComputer = { name: "pc", nodeId: NODE, reach: "computer" };

let dir: string;
let logPath: string;
let runtime: ArcHarnessRuntime | undefined;
let sidekick: ReturnType<typeof standInSidekick>;
let savedStateDir: string | undefined;

function standInSidekick(cap = 16) {
  const live = new Map<string, ChildProcess>();
  const killed = new Set<string>();
  const written = new Map<string, number>();
  const streamKeyFiles = new Map<string, string[]>();
  let beforePutKey: (() => Promise<void>) | undefined;
  const deps: NodeProcessStreamDeps = {
    connected: () => true,
    renewMs: 60_000,
    streamLimitWaitMs: 300,
    streamLimitPollMs: 20,
    invoke: async ({ command, params }) => {
      const p = params as Record<string, unknown>;
      const id = p.streamId as string;
      const child = live.get(id);
      if (command === "process.stream.open") {
        if (live.size >= cap) {
          return {
            ok: false,
            error: {
              code: SIDEKICK_STREAM_LIMIT,
              message: `this connection already has ${live.size} process streams, the most it may`,
            },
          };
        }
        const started = spawn(p.command as string, p.args as string[], {
          cwd: dir,
          env: { ...process.env, ...(p.env as Record<string, string>) },
          stdio: ["pipe", "pipe", "pipe"],
        });
        live.set(id, started);
        let seq = 0;
        let chain = Promise.resolve();
        const send = (event: string, payload: Record<string, unknown>) => {
          chain = chain.then(async () => {
            seq += 1;
            await deliverNodeProcessStreamEvent(NODE, event, { streamId: id, seq, ...payload });
          });
        };
        started.stdout?.on("data", (chunk: Buffer) =>
          send(SIDEKICK_PROCESS_STREAM_OUTPUT_EVENT, { stream: "stdout", data: chunk.toString("base64") }),
        );
        started.stderr?.on("data", () => {});
        started.once("exit", (code) => {
          live.delete(id);
          for (const keyFile of streamKeyFiles.get(id) ?? []) {
            fs.rmSync(keyFile, { force: true });
          }
          streamKeyFiles.delete(id);
          send(SIDEKICK_PROCESS_STREAM_EXIT_EVENT, {
            exitCode: code,
            signal: null,
            reason: killed.has(id) ? "killed" : "exited",
          });
        });
        return {
          ok: true,
          payload: {
            streamId: id,
            pid: started.pid,
            ...(p.relay ? { relayPath: path.join(dir, `sidekick-relay-${id.slice(0, 8)}`, "s") } : {}),
          },
        };
      }
      if (!child) {
        return { ok: false, error: { code: "SIDEKICK_STREAM_UNKNOWN", message: "no such stream" } };
      }
      if (command === "process.stream.write") {
        const data = Buffer.from(p.data as string, "base64");
        const at = written.get(id) ?? 0;
        const fresh = data.subarray(Math.max(0, at - (p.offset as number)));
        child.stdin?.write(fresh);
        written.set(id, at + fresh.length);
        return { ok: true, payload: { streamId: id, offset: at + fresh.length } };
      }
      if (command === "process.stream.close") {
        child.stdin?.end();
        return { ok: true, payload: { streamId: id, closed: true, offset: written.get(id) ?? 0 } };
      }
      if (command === "process.stream.kill") {
        killed.add(id);
        const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGTERM");
        await gone;
        return { ok: true, payload: { streamId: id, ended: true } };
      }
      if (command === "process.stream.key.put") {
        await beforePutKey?.();
        const file = path.join(dir, `key-${id.slice(0, 8)}-${p.name as string}`);
        fs.writeFileSync(file, Buffer.from(p.data as string, "base64"), { mode: 0o600 });
        const list = streamKeyFiles.get(id) ?? [];
        list.push(file);
        streamKeyFiles.set(id, list);
        return { ok: true, payload: { streamId: id, path: file } };
      }
      return { ok: true, payload: { streamId: id, removed: true } };
    },
  };
  return {
    deps,
    live,
    setBeforePutKey(fn?: () => Promise<void>) {
      beforePutKey = fn;
    },
  };
}

function streamTransport(): AcpTransport {
  return {
    open: async (launch) => {
      const stream = await openNodeProcessStream(sidekick.deps, NODE, launch);
      return {
        stdin: stream.stdin,
        stdout: stream.stdout,
        stop: stream.stop,
        exited: stream.exited,
        stderrTail: stream.stderrTail,
        keyFiles: { putKey: stream.putKey, removeKey: stream.removeKey },
        ...(stream.relayPath ? { relayPath: stream.relayPath } : {}),
      };
    },
  };
}

function fake(definition: HarnessDefinition): HarnessDefinition {
  return { ...definition, acp: { ...definition.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath}` } };
}

function logged(method: string): Array<{ params: Record<string, unknown> }> {
  const lines = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [];
  return lines
    .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown> })
    .filter((entry) => entry.method === method);
}

function resumes(): Array<{ params: Record<string, unknown> }> {
  return [...logged("session/resume"), ...logged("session/load")];
}

function seedSession(sessionKey: string, harness: "codex" | "claude"): void {
  holdHarnessSessionKey({
    keyId: `k-${sessionKey}`,
    sessionKey,
    harness,
    access: {
      token: ENDPOINT_KEY, // secret-scan-ok: the fixture above
      endpoints: { anthropic: "http://127.0.0.1:9/proxy/anthropic", openai: "http://127.0.0.1:9/proxy/openai/v1" },
    },
  });
  ensureHarnessSessionCredential({ sessionKey, agent: harness });
}

async function turn(
  rt: ArcHarnessRuntime,
  handle: AcpRuntimeHandle,
  text = "hello",
): Promise<AcpRuntimeEvent | undefined> {
  const events: AcpRuntimeEvent[] = [];
  for await (const event of rt.runTurn({ handle, text, mode: "prompt", requestId: "r" })) {
    events.push(event);
  }
  return events.at(-1);
}

function createRuntime(
  opts: Pick<
    ArcHarnessRuntimeDeps,
    | "ownProcessIdleMs"
    | "ownProcessIdleSweepMs"
    | "now"
    | "checkOwnSignIn"
    | "signInChangedAt"
    | "ensureKeyFiles"
    | "seat"
  > = {},
) {
  sidekick = standInSidekick(16);
  const home = path.join(dir, "pc-home", ".player-one", "agents", "robin");
  fs.mkdirSync(home, { recursive: true });
  runtime = new ArcHarnessRuntime({
    definitionOf: (agent) => {
      if (agent === "codex") {
        return fake(CODEX_HARNESS);
      }
      if (agent === "own-sign-in") {
        return fake({ ...CODEX_HARNESS, transportMode: "machine-signed-in" });
      }
      if (agent === "claude") {
        return fake(CLAUDE_HARNESS);
      }
      return undefined;
    },
    sharedProcessCwd: () => dir,
    ...(opts.ownProcessIdleMs !== undefined ? { ownProcessIdleMs: opts.ownProcessIdleMs } : {}),
    ...(opts.ownProcessIdleSweepMs !== undefined ? { ownProcessIdleSweepMs: opts.ownProcessIdleSweepMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.checkOwnSignIn ? { checkOwnSignIn: opts.checkOwnSignIn } : {}),
    ...(opts.signInChangedAt ? { signInChangedAt: opts.signInChangedAt } : {}),
    ...(opts.seat ? { seat: opts.seat } : {}),
    ...(opts.ensureKeyFiles ? { ensureKeyFiles: opts.ensureKeyFiles } : {}),
    computer: {
      transport: () => streamTransport(),
      facts: () => ({ connected: true, platform: "linux", displayName: "the PC", relay: true }),
      publicEndpoints: () => ({
        anthropic: "https://arc.example.com/proxy/anthropic",
        openai: "https://arc.example.com/proxy/openai/v1",
      }),
      ensureHome: async () => home,
      writeFolder: async ({ harness, folder, files }) => {
        const target = path.join(dir, "pc-home", ".player-one", "harnesses", harness, ...folder.split("/"));
        fs.mkdirSync(target, { recursive: true, mode: 0o700 });
        for (const [name, content] of Object.entries(files)) {
          fs.writeFileSync(path.join(target, name), content, { mode: 0o600 });
        }
        return target;
      },
      launchEnv: async () => ({}),
    },
  });
  return runtime;
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-idle-reaper-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
  logPath = path.join(dir, "agent.jsonl");
  resetHarnessSessionKeysForTests();
  resetHarnessSessionCredentialsForTests();
  resetHarnessKeyFileSinksForTests();
});

afterEach(async () => {
  await runtime?.stop();
  runtime = undefined;
  for (const child of sidekick?.live.values() ?? []) {
    child.kill("SIGKILL");
  }
  resetNodeProcessStreamsForTests();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("own-process idle timeout configuration", () => {
  it("defaults to 20 minutes, honors explicit minutes, and disables at 0", () => {
    expect(DEFAULT_ACP_PROCESS_IDLE_MINUTES).toBe(20);
    expect(DEFAULT_OWN_PROCESS_IDLE_MS).toBe(20 * 60_000);
    expect(resolveOwnProcessIdleMs({})).toBe(20 * 60_000);
    expect(resolveOwnProcessIdleMs({ acp: { runtime: {} } })).toBe(20 * 60_000);
    expect(resolveOwnProcessIdleMs({ acp: { runtime: { processIdleMinutes: 15 } } })).toBe(15 * 60_000);
    expect(resolveOwnProcessIdleMs({ acp: { runtime: { processIdleMinutes: 0 } } })).toBe(0);
  });
});

describe("own-process idle reaper", () => {
  it("ends an idle paired-computer own-process session, keeps it resumable, and reprovisions its remote key file", async () => {
    let clock = 1_000_000;
    const rt = createRuntime({ ownProcessIdleMs: 20 * 60_000, ownProcessIdleSweepMs: 60_000, now: () => clock });
    const sessionKey = "agent:codex:acp:remote-idle";
    seedSession(sessionKey, "codex");
    const handle = await rt.ensureSession({ sessionKey, agent: "codex", mode: "persistent", computer: PC });

    const key: HarnessKeyRef = { itemId: "item-gh", env: "P1_KEY_FILE_GH", label: "GitHub" };
    const ensureKeys = async () =>
      await ensureRemoteHarnessKeyFiles({
        sessionKey,
        keys: [key],
        context: {} as never,
        service: {
          harnessHoldsUse: async () => true,
          resolveForRemoteHarnessKeyFile: async () => Buffer.from("gh-token-fixture"),
        } as never,
      });

    const keys1 = await ensureKeys();
    const path1 = keys1.environment.P1_KEY_FILE_GH;
    expect(await turn(rt, handle, "turn 1")).toEqual({ type: "done", stopReason: "end_turn" });
    expect(sidekick.live.size).toBe(1);
    expect(fs.existsSync(path1)).toBe(true);

    // Before 20 min: still alive.
    clock += 19 * 60_000;
    expect(await rt.sweepIdleOwnProcesses()).toBe(0);
    expect(sidekick.live.size).toBe(1);

    // Past 20 min: idle reaper ends the process, freeing the stream slot, while keeping the session resumable.
    clock += 2 * 60_000;
    expect(await rt.sweepIdleOwnProcesses()).toBe(1);
    expect(sidekick.live.size).toBe(0);
    expect(nodeProcessStreamCountForNode(NODE)).toBe(0);
    expect(fs.existsSync(path1)).toBe(false);

    // Next turn: manager writes key files first, then runTurn resumes the session with BOTH notices.
    const keys2 = await ensureKeys();
    const path2 = keys2.environment.P1_KEY_FILE_GH;
    expect(path2).not.toBe(path1);
    expect(fs.existsSync(path2)).toBe(true);

    expect(await turn(rt, handle, "turn 2")).toEqual({ type: "done", stopReason: "end_turn" });
    expect(resumes()).toHaveLength(1);
    const prompt2 = JSON.stringify(logged("session/prompt").at(-1)?.params.prompt);
    expect(prompt2).toMatch(/Arc ended your idle process on pc, and has resumed your conversation in a new one/u);
    expect(prompt2).toContain(`P1_KEY_FILE_GH is ${path2}`);
  });

  it("starts an ended process again only when its own sign-in may be used, for a turn, a control and a model read", async () => {
    let clock = 1_000_000;
    const checkOwnSignIn = vi.fn(async () => {});
    const rt = createRuntime({
      ownProcessIdleMs: 20 * 60_000,
      ownProcessIdleSweepMs: 60_000,
      now: () => clock,
      checkOwnSignIn,
      ensureKeyFiles: async () => undefined,
    });
    const sessionKey = "agent:robin:acp:own-sign-in-idle";
    seedSession(sessionKey, "codex");
    const handle = await rt.ensureSession({ sessionKey, agent: "own-sign-in", mode: "persistent", computer: PC });
    expect(await turn(rt, handle, "turn 1")).toEqual({ type: "done", stopReason: "end_turn" });
    expect(checkOwnSignIn).toHaveBeenCalledWith({ sessionKey, harness: "codex", computer: PC, prompted: false });

    clock += 21 * 60_000;
    expect(await rt.sweepIdleOwnProcesses()).toBe(1);
    checkOwnSignIn.mockRejectedValue(new Error("this sign-in was taken out"));
    const refused = /could not be resumed: this sign-in was taken out/u;
    await expect(turn(rt, handle, "turn 2")).rejects.toThrow(refused);
    await expect(rt.setMode({ handle, mode: "auto" })).rejects.toThrow(refused);
    await expect(rt.setConfigOption({ handle, key: "model", value: "m" })).rejects.toThrow(refused);
    await expect(rt.readLiveModels({ handle })).rejects.toThrow(refused);
    expect(checkOwnSignIn).toHaveBeenLastCalledWith(expect.objectContaining({ prompted: true }));
    expect(sidekick.live.size).toBe(0);

    checkOwnSignIn.mockResolvedValue(undefined);
    expect(await turn(rt, handle, "turn 3")).toEqual({ type: "done", stopReason: "end_turn" });
    expect(resumes()).toHaveLength(1);
  });

  it("starts its process again, once, at the first turn after its sign-in changed, and only when it may be used", async () => {
    let clock = 1_000_000;
    let changedAt: number | undefined;
    const signInChangedAt = vi.fn(() => changedAt);
    const checkOwnSignIn = vi.fn(async () => {});
    const rt = createRuntime({
      now: () => clock,
      checkOwnSignIn,
      signInChangedAt,
      ensureKeyFiles: async () => undefined,
    });
    const sessionKey = "agent:robin:acp:own-sign-in-changed";
    seedSession(sessionKey, "codex");
    const handle = await rt.ensureSession({ sessionKey, agent: "own-sign-in", mode: "persistent", computer: PC });
    const ended = { type: "done", stopReason: "end_turn" };
    expect(await turn(rt, handle, "turn 1")).toEqual(ended);
    const [first] = sidekick.live.keys();

    changedAt = clock + 1;
    clock += 2;
    checkOwnSignIn.mockRejectedValue(new Error("another account is signed in there"));
    await expect(turn(rt, handle, "turn 2")).rejects.toThrow(/could not be resumed: another account is signed in/u);
    expect(checkOwnSignIn).toHaveBeenLastCalledWith(expect.objectContaining({ prompted: true, signInChanged: true }));
    expect([...sidekick.live.keys()]).toEqual([first]);

    checkOwnSignIn.mockResolvedValue(undefined);
    expect(await turn(rt, handle, "turn 3")).toEqual(ended);
    expect(signInChangedAt).toHaveBeenCalledWith({ harness: "codex", nodeId: NODE });
    expect(resumes()).toHaveLength(1);
    expect(sidekick.live.size).toBe(1);
    expect(sidekick.live.has(first)).toBe(false);
    expect(JSON.stringify(logged("session/prompt").at(-1)?.params.prompt)).toContain(
      "because its sign-in there changed",
    );

    clock += 1;
    expect(await turn(rt, handle, "turn 4")).toEqual(ended);
    expect(resumes()).toHaveLength(1);
  });

  it("keeps the sign-in-changed notice when reopen fails after stopping the old process", async () => {
    let clock = 1_000_000;
    let changedAt: number | undefined;
    let failNextAcquire = false;
    const rt = createRuntime({
      now: () => clock,
      checkOwnSignIn: async () => {},
      signInChangedAt: () => changedAt,
      ensureKeyFiles: async () => undefined,
      seat: {
        acquire: async () => {
          if (failNextAcquire) {
            failNextAcquire = false;
            throw new Error("seat temporarily unavailable");
          }
          return 1;
        },
        release: async () => {},
      },
    });
    const sessionKey = "agent:robin:acp:own-sign-in-reopen-fail";
    seedSession(sessionKey, "codex");
    const handle = await rt.ensureSession({ sessionKey, agent: "own-sign-in", mode: "persistent", computer: PC });
    const ended = { type: "done", stopReason: "end_turn" };
    expect(await turn(rt, handle, "turn 1")).toEqual(ended);
    const [first] = sidekick.live.keys();

    changedAt = clock + 1;
    clock += 2;
    failNextAcquire = true;
    await expect(turn(rt, handle, "turn 2")).rejects.toThrow(/seat temporarily unavailable/u);
    expect(sidekick.live.has(first)).toBe(false);
    expect(sidekick.live.size).toBe(0);

    clock += 1;
    expect(await turn(rt, handle, "turn 3")).toEqual(ended);
    expect(resumes()).toHaveLength(1);
    expect(JSON.stringify(logged("session/prompt").at(-1)?.params.prompt)).toContain(
      "because its sign-in there changed",
    );
  });

  it("starts its process again when its sign-in changed between the check and the process's start", async () => {
    let clock = 1_000_000;
    let changedAt: number | undefined;
    const checkOwnSignIn = vi.fn(async () => {});
    const rt = createRuntime({
      now: () => clock,
      checkOwnSignIn,
      signInChangedAt: () => changedAt,
      ensureKeyFiles: async () => undefined,
      seat: { acquire: async () => 1, release: async () => {} },
    });
    const sessionKey = "agent:robin:acp:own-sign-in-raced";
    seedSession(sessionKey, "codex");
    const handle = await rt.ensureSession({ sessionKey, agent: "own-sign-in", mode: "persistent", computer: PC });
    // The last check before the process starts has read the account when the change is recorded.
    checkOwnSignIn.mockImplementationOnce(async () => {});
    checkOwnSignIn.mockImplementationOnce(async () => {
      changedAt = clock;
      clock += 5;
    });
    await turn(rt, handle, "turn 1");
    expect(resumes()).toHaveLength(0);
    await turn(rt, handle, "turn 2");
    expect(resumes()).toHaveLength(1);
  });

  it("starts no process, and gives its seat back, when its own sign-in was taken out while it waited for the seat", async () => {
    const checkOwnSignIn = vi.fn(async () => {});
    const release = vi.fn(async () => {});
    const rt = createRuntime({
      checkOwnSignIn,
      ensureKeyFiles: async () => undefined,
      seat: {
        acquire: async () => {
          checkOwnSignIn.mockRejectedValue(new Error("this sign-in was taken out"));
          return 1;
        },
        release,
      },
    });
    const sessionKey = "agent:robin:acp:own-sign-in-seat";
    seedSession(sessionKey, "codex");
    const handle = await rt.ensureSession({ sessionKey, agent: "own-sign-in", mode: "persistent", computer: PC });
    await expect(turn(rt, handle)).rejects.toThrow("this sign-in was taken out");
    expect(sidekick.live.size).toBe(0);
    expect(release).toHaveBeenCalledWith(sessionKey, "connect-failed", 1);
  });

  it("ends an idle local own-process session on the timer and resumes it with an idle notice on the next turn", async () => {
    const rt = createRuntime({ ownProcessIdleMs: 80, ownProcessIdleSweepMs: 20 });
    const sessionKey = "agent:codex:acp:local-idle";
    seedSession(sessionKey, "codex");
    const workdir = path.join(dir, "local-work");
    fs.mkdirSync(workdir, { recursive: true });
    const handle = await rt.ensureSession({ sessionKey, agent: "codex", mode: "persistent", cwd: workdir });

    expect(await turn(rt, handle, "first")).toEqual({ type: "done", stopReason: "end_turn" });
    expect((await rt.doctor()).message).toContain("1 adapter processes");

    // Background interval reaps the idle local own-process adapter automatically.
    await vi.waitFor(async () => {
      expect((await rt.doctor()).message).toContain("0 adapter processes");
    });

    // Session stays resumable and is told its idle process was ended.
    expect(await turn(rt, handle, "second")).toEqual({ type: "done", stopReason: "end_turn" });
    expect(resumes()).toHaveLength(1);
    const prompt2 = JSON.stringify(logged("session/prompt").at(-1)?.params.prompt);
    expect(prompt2).toMatch(/Arc ended your idle process, and has resumed your conversation in a new one/u);
    expect(prompt2).not.toMatch(/to free a slot/u);
  });

  it("never reaps a session that is mid-turn or held in use, and never touches shared-adapter sessions", async () => {
    let clock = 1_000_000;
    const rt = createRuntime({ ownProcessIdleMs: 20 * 60_000, ownProcessIdleSweepMs: 60_000, now: () => clock });

    const busyKey = "agent:codex:acp:busy-turn";
    seedSession(busyKey, "codex");
    const busy = await rt.ensureSession({ sessionKey: busyKey, agent: "codex", mode: "persistent", computer: PC });

    const stop = new AbortController();
    const busyTurn = (async () => {
      const events: AcpRuntimeEvent[] = [];
      for await (const event of rt.runTurn({
        handle: busy,
        text: "work #hang",
        mode: "prompt",
        requestId: "r-busy",
        signal: stop.signal,
      })) {
        events.push(event);
      }
      return events.at(-1);
    })();
    await vi.waitFor(() => expect(logged("session/prompt")).toHaveLength(1));

    // Also start a shared-adapter session (Claude Code) and let it sit idle past 20 minutes.
    const claudeKey = "agent:claude:acp:shared-idle";
    seedSession(claudeKey, "claude");
    const workdir = path.join(dir, "claude-work");
    fs.mkdirSync(workdir, { recursive: true });
    const claude = await rt.ensureSession({ sessionKey: claudeKey, agent: "claude", mode: "persistent", cwd: workdir });
    expect(await turn(rt, claude, "hi")).toEqual({ type: "done", stopReason: "end_turn" });

    // Advance well past 20 minutes: neither the mid-turn ownProcess session nor the shared-adapter session is reaped.
    clock += 60 * 60_000;
    expect(await rt.sweepIdleOwnProcesses()).toBe(0);
    expect(sidekick.live.size).toBe(1);
    expect((await rt.getStatus({ handle: claude })).details?.status).toBe("alive");

    stop.abort();
    expect(await busyTurn).toMatchObject({ type: "done", stopReason: "cancelled" });
  });

  it("does not reap while a remote key-file write is in flight", async () => {
    let clock = 1_000_000;
    const rt = createRuntime({ ownProcessIdleMs: 20 * 60_000, ownProcessIdleSweepMs: 60_000, now: () => clock });
    const sessionKey = "agent:codex:acp:writing-key";
    seedSession(sessionKey, "codex");
    const handle = await rt.ensureSession({ sessionKey, agent: "codex", mode: "persistent", computer: PC });
    expect(await turn(rt, handle, "turn 1")).toEqual({ type: "done", stopReason: "end_turn" });

    // Hold a key-file write open past the 20-minute idle threshold without holdForTurn.
    clock += 25 * 60_000;
    let notifyPutStarted: () => void = () => {};
    const putStarted = new Promise<void>((resolve) => {
      notifyPutStarted = resolve;
    });
    let releasePut: () => void = () => {};
    sidekick.setBeforePutKey(async () => {
      notifyPutStarted();
      await new Promise<void>((resolve) => {
        releasePut = resolve;
      });
    });

    const key: HarnessKeyRef = { itemId: "item-mid", env: "P1_KEY_FILE_MID", label: "Mid" };
    const writing = ensureRemoteHarnessKeyFiles({
      sessionKey,
      keys: [key],
      context: {} as never,
      service: {
        harnessHoldsUse: async () => true,
        resolveForRemoteHarnessKeyFile: async () => Buffer.from("mid-secret"),
      } as never,
    });
    await putStarted;
    expect(await rt.sweepIdleOwnProcesses()).toBe(0);
    expect(sidekick.live.size).toBe(1);

    sidekick.setBeforePutKey(undefined);
    releasePut();
    const written = await writing;
    expect(written.environment.P1_KEY_FILE_MID).toBeDefined();
    expect(fs.existsSync(written.environment.P1_KEY_FILE_MID)).toBe(true);
  });

  it("does not reap when ownProcessIdleMs is 0", async () => {
    let clock = 1_000_000;
    const rt = createRuntime({ ownProcessIdleMs: 0, now: () => clock });
    const sessionKey = "agent:codex:acp:disabled";
    seedSession(sessionKey, "codex");
    const handle = await rt.ensureSession({ sessionKey, agent: "codex", mode: "persistent", computer: PC });
    expect(await turn(rt, handle)).toEqual({ type: "done", stopReason: "end_turn" });

    clock += 120 * 60_000;
    expect(await rt.sweepIdleOwnProcesses()).toBe(0);
    expect(sidekick.live.size).toBe(1);
  });
});
