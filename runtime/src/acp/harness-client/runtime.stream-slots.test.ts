// A harness on a paired computer holds one Sidekick process stream per session (Antigravity's `agy acp`, Codex here:
// both a process per session), and the computer allows 16 a connection. On mai (1 Dec 2026, T-59c7588d86f3) halted,
// killed and finished sessions kept theirs until the cap refused every new session. Run through Arc's client, the real
// stream registry and a stand-in Sidekick that starts the stand-in adapter as a child process and keeps the cap: a
// session's stream ends when its processes are ended between turns, when an open hits the cap and it is the session
// idle longest, and when the gateway stops; a session let go resumes its own session at its next turn.

import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEX_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import { openNodeProcessStream, type NodeProcessStreamDeps } from "../../infra/node-process-stream-client.js";
import {
  deliverNodeProcessStreamEvent,
  nodeProcessStreamCountForNode,
  nodeProcessStreamSlots,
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
import type { AcpRuntimeComputer, AcpRuntimeEvent, AcpRuntimeHandle } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";
import type { AcpTransport } from "./transport.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const ENDPOINT_KEY = "ehk-stream-slots-endpoint-key-fixture"; // secret-scan-ok: a fixture, no real key
const NODE = "node-pc";
const PC: AcpRuntimeComputer = { name: "pc", nodeId: NODE, reach: "computer" };

let dir: string;
let logPath: string;
let runtime: ArcHarnessRuntime;
let sidekick: ReturnType<typeof standInSidekick>;
let savedStateDir: string | undefined;

/**
 * Sidekick's side of process streams, as far as a harness uses them: each open starts the process here, its output
 * comes back as ordered events, a write reaches its input once, a kill ends it, and an open past `cap` live processes
 * is refused with `SIDEKICK_STREAM_LIMIT` as Sidekick refuses it.
 */
function standInSidekick(cap: number) {
  const live = new Map<string, ChildProcess>();
  const killed = new Set<string>();
  const written = new Map<string, number>();
  const streamKeyFiles = new Map<string, string[]>();
  let keyPutCount = 0;
  const openKeyEnvs: string[][] = [];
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
        const openKeys = (p.keys as Array<{ name: string; env: string; data: string }> | undefined) ?? [];
        const preSpawnEnv: Record<string, string> = {};
        const keyPaths: Record<string, string> = {};
        const createdFiles: string[] = [];
        for (const entry of openKeys) {
          const file = path.join(dir, `openkey-${id.slice(0, 8)}-${entry.name}`);
          fs.writeFileSync(file, Buffer.from(entry.data, "base64"), { mode: 0o600 });
          createdFiles.push(file);
          preSpawnEnv[entry.env] = file;
          keyPaths[entry.name] = file;
        }
        if (openKeys.length > 0) {
          openKeyEnvs.push(openKeys.map((entry) => entry.env));
          streamKeyFiles.set(id, createdFiles);
        }
        const started = spawn(p.command as string, p.args as string[], {
          cwd: dir,
          env: { ...process.env, ...(p.env as Record<string, string>), ...preSpawnEnv },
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
            ...(openKeys.length > 0 ? { keyPaths } : {}),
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
        keyPutCount += 1;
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
  return { deps, live, keyPutCount: () => keyPutCount, openKeyEnvs };
}

/** The computer's transport, as `SidekickTransport` opens it once its checks passed. */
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
        ...(stream.openKeyPaths ? { openKeyPaths: stream.openKeyPaths } : {}),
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

/** The opens that took up a stored session again: `session/resume`, or `session/load` where none is offered. */
function resumes(): Array<{ params: Record<string, unknown> }> {
  return [...logged("session/resume"), ...logged("session/load")];
}

async function onPc(sessionKey: string): Promise<AcpRuntimeHandle> {
  holdHarnessSessionKey({
    keyId: `k-${sessionKey}`,
    sessionKey,
    harness: "codex",
    access: {
      token: ENDPOINT_KEY, // secret-scan-ok: the fixture above
      endpoints: { anthropic: "http://127.0.0.1:9/proxy/anthropic", openai: "http://127.0.0.1:9/proxy/openai/v1" },
    },
  });
  ensureHarnessSessionCredential({ sessionKey, agent: "codex" });
  return await runtime.ensureSession({ sessionKey, agent: "codex", mode: "persistent", computer: PC });
}

async function turn(handle: AcpRuntimeHandle, text = "hello"): Promise<AcpRuntimeEvent | undefined> {
  const events: AcpRuntimeEvent[] = [];
  for await (const event of runtime.runTurn({ handle, text, mode: "prompt", requestId: "r" })) {
    events.push(event);
  }
  return events.at(-1);
}

function start(
  cap: number,
  options: {
    openKeys?: boolean;
    connection?: () => string | undefined;
    ensureKeyFiles?: (input: { sessionKey: string; harness: string; workdir: string }) => Promise<unknown>;
  } = {},
): void {
  sidekick = standInSidekick(cap);
  const home = path.join(dir, "pc-home", ".player-one", "agents", "robin");
  fs.mkdirSync(home, { recursive: true });
  runtime = new ArcHarnessRuntime({
    definitionOf: (agent) => (agent === "codex" ? fake(CODEX_HARNESS) : undefined),
    transport: streamTransport(),
    sharedProcessCwd: () => dir,
    ...(options.ensureKeyFiles ? { ensureKeyFiles: options.ensureKeyFiles } : {}),
    computer: {
      transport: () => streamTransport(),
      facts: () => ({
        connected: true,
        platform: "linux",
        displayName: "the PC",
        relay: true,
        ...(options.openKeys ? { openKeys: true } : {}),
        ...(options.connection ? { connection: options.connection() } : {}),
      }),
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
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-stream-slots-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
  logPath = path.join(dir, "agent.jsonl");
  resetHarnessSessionKeysForTests();
  resetHarnessSessionCredentialsForTests();
  resetHarnessKeyFileSinksForTests();
});

afterEach(async () => {
  await runtime.stop();
  for (const child of sidekick.live.values()) {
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

describe("a paired computer's process streams, held by harness sessions", () => {
  it("ends every idle session's stream when its processes are ended, and the session resumes its own after", async () => {
    start(16);
    const handles = [];
    for (const name of ["one", "two", "three"]) {
      const handle = await onPc(`agent:codex:acp:${name}`);
      expect(await turn(handle)).toEqual({ type: "done", stopReason: "end_turn" });
      handles.push(handle);
    }
    expect(nodeProcessStreamCountForNode(NODE)).toBe(3);
    expect(sidekick.live.size).toBe(3);
    expect(nodeProcessStreamSlots()[0]?.owners).toEqual([
      "agent:codex:acp:one",
      "agent:codex:acp:two",
      "agent:codex:acp:three",
    ]);

    // What a halt, a kill or a stop between turns asks of the runtime (`AcpSessionManager.endSessionProcesses`).
    for (const handle of handles) {
      await runtime.endProcesses({ handle, reason: "halted" });
    }
    expect(nodeProcessStreamCountForNode(NODE)).toBe(0);
    expect(sidekick.live.size).toBe(0);

    // Nothing of its work is lost: its next turn resumes the same session on a new process.
    const sessionId = handles[0] ? (await runtime.getStatus({ handle: handles[0] })).backendSessionId : undefined;
    expect(await turn(handles[0], "again")).toEqual({ type: "done", stopReason: "end_turn" });
    expect(resumes().map((entry) => entry.params.sessionId)).toEqual([sessionId]);
    expect(nodeProcessStreamCountForNode(NODE)).toBe(1);
  });

  it("lets go of the session idle longest when the computer's cap is full, and it resumes at its next turn", async () => {
    start(2);
    const older = await onPc("agent:codex:acp:older");
    expect(await turn(older)).toEqual({ type: "done", stopReason: "end_turn" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const newer = await onPc("agent:codex:acp:newer");
    expect(await turn(newer)).toEqual({ type: "done", stopReason: "end_turn" });

    // Before the fix the third session was refused: "this connection already has 2 process streams".
    const third = await onPc("agent:codex:acp:third");
    expect(await turn(third)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(nodeProcessStreamSlots()[0]?.owners).toEqual(["agent:codex:acp:newer", "agent:codex:acp:third"]);

    // The session let go comes back on its own session, told that what it left running there ended, and the one idle
    // longest now goes in its place.
    expect(await turn(older, "again")).toEqual({ type: "done", stopReason: "end_turn" });
    expect(resumes()).toHaveLength(1);
    const prompts = logged("session/prompt").map((entry) => JSON.stringify(entry.params.prompt));
    expect(prompts.at(-1)).toMatch(/Arc ended your process on pc to free a slot there for another session/u);
    expect(prompts.filter((prompt) => prompt.includes("to free a slot"))).toHaveLength(1);
    expect(nodeProcessStreamSlots()[0]?.owners).toEqual(["agent:codex:acp:third", "agent:codex:acp:older"]);
    expect(sidekick.live.size).toBe(2);
  });

  it("never lets go of a session in a turn, however long ago it started", async () => {
    start(2);
    const busy = await onPc("agent:codex:acp:busy");
    const stop = new AbortController();
    const busyTurn = (async () => {
      const events: AcpRuntimeEvent[] = [];
      for await (const event of runtime.runTurn({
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    const idle = await onPc("agent:codex:acp:idle");
    expect(await turn(idle)).toEqual({ type: "done", stopReason: "end_turn" });

    const third = await onPc("agent:codex:acp:third");
    expect(await turn(third)).toEqual({ type: "done", stopReason: "end_turn" });

    // The idle one went for it; the one in its turn kept its process.
    expect(nodeProcessStreamSlots()[0]?.owners).toEqual(["agent:codex:acp:busy", "agent:codex:acp:third"]);
    // A halt asked for meanwhile ends nothing of a session in use, and says so.
    expect(await runtime.endProcesses({ handle: busy, reason: "halted" })).toBe(false);
    expect(nodeProcessStreamSlots()[0]?.owners).toContain("agent:codex:acp:busy");
    stop.abort();
    expect(await busyTurn).toMatchObject({ type: "done", stopReason: "cancelled" });
  });

  // Review of #733, P2-1: a control's request, and the manager's turn before `runTurn`, are uses too.
  it("never lets go of a session while a control's request to it is in flight", async () => {
    start(2);
    const idle = await onPc("agent:codex:acp:idle");
    expect(await turn(idle)).toEqual({ type: "done", stopReason: "end_turn" });
    const busy = await onPc("agent:codex:acp:busy");
    const stop = new AbortController();
    const busyTurn = (async () => {
      for await (const _event of runtime.runTurn({
        handle: busy,
        text: "work #hang",
        mode: "prompt",
        requestId: "r-busy",
        signal: stop.signal,
      })) {
        // drained
      }
    })();
    await vi.waitFor(() => expect(logged("session/prompt")).toHaveLength(2));

    const control = runtime.setMode({ handle: idle, mode: "slow" }).then(
      () => "done",
      (error: unknown) => `failed: ${String(error)}`,
    );
    await vi.waitFor(() =>
      expect(logged("session/set_mode").filter((entry) => entry.params.modeId === "slow")).toHaveLength(1),
    );
    const third = await onPc("agent:codex:acp:third");
    // Settled at once into a value, since it is refused before the control is answered.
    const thirdTurn = turn(third).then(
      () => "done",
      (error: unknown) => String(error),
    );

    expect(await control).toBe("done");
    // With nothing idle to let go, the third waits out its bound and is refused; both slots stay with their sessions.
    expect(await thirdTurn).toMatch(/held by: agent:codex:acp:idle, agent:codex:acp:busy\./u);
    expect(nodeProcessStreamSlots()[0]?.owners).toEqual(["agent:codex:acp:idle", "agent:codex:acp:busy"]);
    stop.abort();
    await busyTurn;
  });

  it("holds a session in use from the manager's turn start until the answer is called", async () => {
    start(2);
    const held = await onPc("agent:codex:acp:held");
    expect(await turn(held)).toEqual({ type: "done", stopReason: "end_turn" });
    const other = await onPc("agent:codex:acp:other");
    expect(await turn(other)).toEqual({ type: "done", stopReason: "end_turn" });

    const release = runtime.holdForTurn({ handle: held });
    expect(await runtime.endProcesses({ handle: held, reason: "halted" })).toBe(false);
    // A third session takes the other one's slot, never the held one's.
    expect(await turn(await onPc("agent:codex:acp:third"))).toEqual({ type: "done", stopReason: "end_turn" });
    expect(nodeProcessStreamSlots()[0]?.owners).toEqual(["agent:codex:acp:held", "agent:codex:acp:third"]);
    release();
    release();
    expect(await runtime.endProcesses({ handle: held, reason: "halted" })).toBe(true);
  });

  it("rewrites remote key files onto the new stream and tells the new path after cap reclaim", async () => {
    start(2);
    const key: HarnessKeyRef = { itemId: "item-gh", env: "P1_KEY_FILE_GH", label: "GitHub" };
    const ensureKeysFor = async (sessionKey: string) =>
      await ensureRemoteHarnessKeyFiles({
        sessionKey,
        keys: [key],
        context: {} as never,
        service: {
          harnessHoldsUse: async () => true,
          resolveForRemoteHarnessKeyFile: async () => Buffer.from("gh-secret-fixture"),
        } as never,
      });

    const olderKey = "agent:codex:acp:keyed-older";
    const older = await onPc(olderKey);
    // Exact manager.core.ts turn order: ensureRemoteHarnessKeyFiles runs BEFORE runtime.runTurn.
    const turn1Keys = await ensureKeysFor(olderKey);
    const path1 = turn1Keys.environment.P1_KEY_FILE_GH;
    expect(path1).toBeDefined();
    expect(fs.existsSync(path1)).toBe(true);
    expect(await turn(older, "first")).toEqual({ type: "done", stopReason: "end_turn" });
    const prompt1 = JSON.stringify(logged("session/prompt").at(-1)?.params.prompt);
    expect(prompt1).toContain(`P1_KEY_FILE_GH is ${path1}`);

    await new Promise((resolve) => setTimeout(resolve, 20));
    const newer = await onPc("agent:codex:acp:keyed-newer");
    expect(await turn(newer)).toEqual({ type: "done", stopReason: "end_turn" });

    // Third session hits cap=2 and reclaims `older`; Sidekick removes stream 1's key file on exit.
    const third = await onPc("agent:codex:acp:keyed-third");
    expect(await turn(third)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(fs.existsSync(path1)).toBe(false);

    // Next turn on `older`: manager ensures key files BEFORE runtime.runTurn; the key must be written onto the new
    // stream and the prompt must tell the agent the new path.
    const turn2Keys = await ensureKeysFor(olderKey);
    const path2 = turn2Keys.environment.P1_KEY_FILE_GH;
    expect(path2).toBeDefined();
    expect(path2).not.toBe(path1);
    expect(fs.existsSync(path2)).toBe(true);
    expect(fs.readFileSync(path2, "utf8")).toBe("gh-secret-fixture");

    expect(await turn(older, "second")).toEqual({ type: "done", stopReason: "end_turn" });
    const prompt2 = JSON.stringify(logged("session/prompt").at(-1)?.params.prompt);
    expect(prompt2).toMatch(/Arc ended your process on pc to free a slot there for another session/u);
    expect(prompt2).toContain(`P1_KEY_FILE_GH is ${path2}`);
    expect(resumes()).toHaveLength(1);
  });

  it("rewrites multiple remote key files onto a single new stream after an unexpected adapter crash", async () => {
    start(4);
    const keys: HarnessKeyRef[] = [
      { itemId: "item-a", env: "P1_KEY_FILE_A", label: "Key A" },
      { itemId: "item-b", env: "P1_KEY_FILE_B", label: "Key B" },
    ];
    const ensureKeysFor = async (sessionKey: string) =>
      await ensureRemoteHarnessKeyFiles({
        sessionKey,
        keys,
        context: {} as never,
        service: {
          harnessHoldsUse: async () => true,
          resolveForRemoteHarnessKeyFile: async (_ctx: unknown, itemId: string) => Buffer.from(`val-${itemId}`),
        } as never,
      });

    const sessionKey = "agent:codex:acp:keyed-crash";
    const handle = await onPc(sessionKey);
    const turn1Keys = await ensureKeysFor(sessionKey);
    const pathA1 = turn1Keys.environment.P1_KEY_FILE_A;
    const pathB1 = turn1Keys.environment.P1_KEY_FILE_B;
    expect(fs.existsSync(pathA1)).toBe(true);
    expect(fs.existsSync(pathB1)).toBe(true);
    expect(await turn(handle, "first")).toEqual({ type: "done", stopReason: "end_turn" });

    // Simulate the adapter crashing / being killed outside Arc (`adapter-gone`).
    for (const child of sidekick.live.values()) {
      child.kill("SIGTERM");
    }
    await vi.waitFor(() => expect(sidekick.live.size).toBe(0));
    await vi.waitFor(() => expect(nodeProcessStreamCountForNode(NODE)).toBe(0));
    expect(fs.existsSync(pathA1)).toBe(false);
    expect(fs.existsSync(pathB1)).toBe(false);

    // Next turn: both keys must go onto ONE new stream and both new paths must be told on the resumed prompt.
    const turn2Keys = await ensureKeysFor(sessionKey);
    const pathA2 = turn2Keys.environment.P1_KEY_FILE_A;
    const pathB2 = turn2Keys.environment.P1_KEY_FILE_B;
    expect(sidekick.live.size).toBe(1);
    expect(pathA2).not.toBe(pathA1);
    expect(pathB2).not.toBe(pathB1);
    expect(fs.existsSync(pathA2)).toBe(true);
    expect(fs.existsSync(pathB2)).toBe(true);

    expect(await turn(handle, "second")).toEqual({ type: "done", stopReason: "end_turn" });
    expect(sidekick.live.size).toBe(1);
    const prompt2 = JSON.stringify(logged("session/prompt").at(-1)?.params.prompt);
    expect(prompt2).toContain(`P1_KEY_FILE_A is ${pathA2}`);
    expect(prompt2).toContain(`P1_KEY_FILE_B is ${pathB2}`);
    expect(resumes()).toHaveLength(1);
  });

  it("ends every stream the runtime holds when the gateway stops", async () => {
    start(16);
    for (const name of ["one", "two", "three"]) {
      expect(await turn(await onPc(`agent:codex:acp:${name}`))).toEqual({ type: "done", stopReason: "end_turn" });
    }
    expect(nodeProcessStreamCountForNode(NODE)).toBe(3);

    await runtime.stop();

    expect(nodeProcessStreamCountForNode(NODE)).toBe(0);
    expect(sidekick.live.size).toBe(0);
  });

  it("stages keys at process.stream.open when open-keys is advertised, with zero key.put, and restages fresh keys after cap reclaim", async () => {
    const key: HarnessKeyRef = { itemId: "item-gh", env: "P1_KEY_FILE_GH", label: "GitHub" };
    const ensureKeysFor = async (sessionKey: string) =>
      await ensureRemoteHarnessKeyFiles({
        sessionKey,
        keys: [key],
        context: {} as never,
        service: {
          harnessHoldsUse: async () => true,
          resolveForRemoteHarnessKeyFile: async () => Buffer.from("gh-open-keys-secret"),
        } as never,
      });
    start(2, {
      openKeys: true,
      connection: () => "conn-1",
      ensureKeyFiles: ({ sessionKey }) => ensureKeysFor(sessionKey),
    });

    const olderKey = "agent:codex:acp:open-keys-older";
    const older = await onPc(olderKey);
    const turn1Keys = await ensureKeysFor(olderKey);
    const path1 = turn1Keys.environment.P1_KEY_FILE_GH;
    expect(path1).toBeDefined();
    expect(fs.existsSync(path1)).toBe(true);
    expect(sidekick.keyPutCount()).toBe(0);
    expect(sidekick.openKeyEnvs).toEqual([["P1_KEY_FILE_GH"]]);

    expect(await turn(older, "first")).toEqual({ type: "done", stopReason: "end_turn" });
    const prompt1 = JSON.stringify(logged("session/prompt").at(-1)?.params.prompt);
    expect(prompt1).not.toContain("Arc: your key files on this computer");

    await new Promise((resolve) => setTimeout(resolve, 20));
    const newer = await onPc("agent:codex:acp:open-keys-newer");
    expect(await turn(newer)).toEqual({ type: "done", stopReason: "end_turn" });

    // Third session hits cap=2 and reclaims `older`; Sidekick removes stream 1's pre-spawn key file on exit.
    const third = await onPc("agent:codex:acp:open-keys-third");
    expect(await turn(third)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(fs.existsSync(path1)).toBe(false);

    // Next turn on `older`: fresh key file staged at process.stream.open with zero key.put and no prompt header.
    const turn2Keys = await ensureKeysFor(olderKey);
    const path2 = turn2Keys.environment.P1_KEY_FILE_GH;
    expect(path2).toBeDefined();
    expect(path2).not.toBe(path1);
    expect(fs.existsSync(path2)).toBe(true);
    expect(fs.readFileSync(path2, "utf8")).toBe("gh-open-keys-secret");
    expect(sidekick.keyPutCount()).toBe(0);
    expect(sidekick.openKeyEnvs).toEqual([["P1_KEY_FILE_GH"], ["P1_KEY_FILE_GH"]]);

    expect(await turn(older, "second")).toEqual({ type: "done", stopReason: "end_turn" });
    const prompt2 = JSON.stringify(logged("session/prompt").at(-1)?.params.prompt);
    expect(prompt2).not.toContain("Arc: your key files on this computer");
    expect(resumes()).toHaveLength(1);
  });
});
