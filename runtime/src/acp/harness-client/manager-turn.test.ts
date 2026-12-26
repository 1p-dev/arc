// A harness session end to end through the manager on Arc's own client: the manager starts it, hands it the
// hand-over, runs a turn and a second one on the same open session, and the client speaks ACP to a stand-in adapter
// over a real process. Milestone 1 of the harness agents round.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_HARNESS, type HarnessDefinition, KIMI_HARNESS } from "../../canon/harnesses/index.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../../seat-keys/harness-session-registry.js";
import {
  HAND_OVER_RESENT_LEAD,
  handOverHash,
  type HarnessSessionStart,
} from "../control-plane/manager.hand-over-meta.js";
import { AcpSessionManager } from "../control-plane/manager.js";
import type { AcpSessionManagerDeps } from "../control-plane/manager.types.js";
import type { AcpRuntimeEvent } from "../runtime/types.js";
import { ArcHarnessRuntime } from "./runtime.js";

const FAKE_AGENT = path.join(path.dirname(fileURLToPath(import.meta.url)), "test-fixtures", "fake-acp-agent.mjs");
const KEY = "agent:robin:acp:11111111-2222-3333-4444-555555555555";
const cfg: PlayerOneConfig = { acp: { enabled: true, backend: "arc", dispatch: { enabled: true } } };
const HAND_OVER = "# You are robin, an Arc agent running on Claude Code";

let dir: string;
let logPath: string;
let runtime: ArcHarnessRuntime;
/** A client as a gateway starts one: a restart's new gateway gets a new one, as `runtime`. */
let newClient: () => ArcHarnessRuntime;

function logged(method: string): Array<{ pid: number; params: Record<string, unknown> }> {
  return fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { pid: number; method: string; params: Record<string, unknown> })
    .filter((entry) => entry.method === method);
}

function managerOn(start: HarnessSessionStart, initial?: SessionAcpMeta) {
  let meta: SessionAcpMeta | undefined = initial;
  const entry = () => ({
    cfg,
    storePath: "/state/sessions.json",
    sessionKey: KEY,
    storeSessionKey: KEY,
    ...(meta ? { acp: meta } : {}),
    entry: { sessionId: "s1", updatedAt: Date.now(), ...(meta ? { acp: meta } : {}) },
  });
  const deps: AcpSessionManagerDeps = {
    listAcpSessions: vi.fn(async () => []),
    readSessionEntry: vi.fn(() => entry()),
    upsertSessionMeta: vi.fn(
      async (params: {
        mutate: (current: SessionAcpMeta | undefined, e: unknown) => SessionAcpMeta | null | undefined;
      }) => {
        const next = params.mutate(meta, entry());
        if (next) {
          meta = next;
        }
        return next ? { ...entry(), acp: next } : null;
      },
    ) as never,
    requireRuntimeBackend: vi.fn(() => ({ id: "arc", runtime })),
    isInArc: vi.fn(async () => false),
    loadArcWorkerSkill: vi.fn(async () => undefined),
    // Every harness session runs only through Arc's endpoint, or does not start (`harness-endpoint.ts`): here it routes,
    // and its key is held as the real one is, since no harness opens without one.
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
            token: "ehk-manager-turn-fixture", // secret-scan-ok: a fixture, no real key
            endpoints: { anthropic: "http://127.0.0.1:9/anthropic", openai: "http://127.0.0.1:9/openai/v1" },
          },
        });
        return true;
      }),
      endKey: vi.fn(async () => {}),
    },
    harnessSessionStart: vi.fn(async () => start),
    harnessAgentRouting: vi.fn(async () => undefined),
  };
  return { manager: new AcpSessionManager(deps), meta: () => meta, deps };
}

async function runTurn(manager: AcpSessionManager, text: string): Promise<AcpRuntimeEvent[]> {
  const events: AcpRuntimeEvent[] = [];
  await manager.runTurn({
    cfg,
    sessionKey: KEY,
    text,
    mode: "prompt",
    requestId: `r-${text}`,
    onEvent: (event) => void events.push(event),
  });
  return events;
}

let savedStateDir: string | undefined;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "p1-arc-manager-"));
  logPath = path.join(dir, "agent.jsonl");
  // A routed session's settings home is in the state dir: this test's own, never the machine's.
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = path.join(dir, "state");
  resetHarnessSessionKeysForTests();
  const definition: HarnessDefinition = {
    ...CLAUDE_HARNESS,
    acp: { ...CLAUDE_HARNESS.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath}` },
  };
  const firstPrompt: HarnessDefinition = {
    ...KIMI_HARNESS,
    acp: { ...KIMI_HARNESS.acp, command: `${process.execPath} ${FAKE_AGENT} --log ${logPath}` },
  };
  newClient = () =>
    new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "claude" ? definition : agent === "kimi" ? firstPrompt : undefined),
      sharedProcessCwd: () => dir,
    });
  runtime = newClient();
});

afterEach(async () => {
  await runtime.stop();
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a harness agent's session through the manager on Arc's client", () => {
  it("says the prompt is going only once the session is open, right before the prompt, and not for an aborted turn", async () => {
    const home = path.join(dir, "robin");
    fs.mkdirSync(home);
    const { manager } = managerOn({ cwd: home, additionalDirectories: [], readOnly: false });
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    // The queue's proof of delivery waits for this hook (`session-input/store.ts` `markHarnessPromptPending`): on a
    // first turn the adapter starts and opens its session inside the turn, after the manager has its seat.
    const seen: Array<{ opened: number; prompted: number }> = [];
    const onPromptSending = () =>
      void seen.push({
        opened: fs.existsSync(logPath) ? logged("session/new").length : 0,
        prompted: fs.existsSync(logPath) ? logged("session/prompt").length : 0,
      });
    await manager.runTurn({ cfg, sessionKey: KEY, text: "hello", mode: "prompt", requestId: "r-1", onPromptSending });
    expect(seen).toEqual([{ opened: 1, prompted: 0 }]);
    expect(logged("session/prompt")).toHaveLength(1);

    // Its processes ended between turns (an idle reap, a stop): the next turn opens the session again, resumed, inside
    // the turn, and the hook waits for that, not only for the manager's own steps.
    const ended = await runtime.endProcesses({
      handle: { sessionKey: KEY, backend: "arc", runtimeSessionName: "arc" },
      reason: "idle",
    });
    expect(ended).toBe(true);
    const started: number[] = [];
    await manager.runTurn({
      cfg,
      sessionKey: KEY,
      text: "again",
      mode: "prompt",
      requestId: "r-1b",
      onPromptSending: () => void started.push(logged("session/resume").length),
    });
    expect(started).toEqual([1]);
    expect(logged("session/prompt")).toHaveLength(2);

    const aborted = new AbortController();
    aborted.abort();
    await manager
      .runTurn({
        cfg,
        sessionKey: KEY,
        text: "never sent",
        mode: "prompt",
        requestId: "r-2",
        signal: aborted.signal,
        onPromptSending,
      })
      .catch(() => undefined);
    expect(seen).toHaveLength(1);
    expect(logged("session/prompt")).toHaveLength(2);
  });

  it("starts in its home at its first turn with the hand-over as its system prompt, and keeps one open session across turns", async () => {
    const home = path.join(dir, "robin");
    fs.mkdirSync(home);
    const { manager, meta } = managerOn({
      cwd: home,
      additionalDirectories: [],
      readOnly: false,
      handOver: { text: HAND_OVER, hash: handOverHash(HAND_OVER) },
    });
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    expect(meta()).toMatchObject({ backend: "arc", cwd: home, handOverHash: handOverHash(HAND_OVER) });
    expect(meta()?.handOverPending).toBeUndefined();
    // Nothing starts until the first turn, which has settled the session's key, model and key files by then.
    expect(fs.existsSync(logPath)).toBe(false);

    const first = await runTurn(manager, "hello");
    expect(first).toContainEqual(expect.objectContaining({ type: "text_delta", text: "echo: hello" }));
    const opened = logged("session/new");
    expect(opened).toHaveLength(1);
    expect(opened[0]?.params).toMatchObject({
      cwd: home,
      systemPrompt: { mode: "append", content: [{ type: "text", text: HAND_OVER }] },
    });
    const second = await runTurn(manager, "again");
    expect(second).toContainEqual(expect.objectContaining({ type: "text_delta", text: "echo: again" }));
    // One adapter, one session, both turns: the hand-over did not ride a prompt.
    expect(logged("initialize")).toHaveLength(1);
    expect(logged("session/new")).toHaveLength(1);
    const prompts = logged("session/prompt").map((entry) => JSON.stringify(entry.params.prompt));
    expect(prompts).toHaveLength(2);
    expect(prompts.some((prompt) => prompt.includes(HAND_OVER))).toBe(false);
    expect(meta()?.state).toBe("idle");
  });

  it("runs a first turn on the harness's own default when it refuses the agent's, says so first, and records it", async () => {
    const home = path.join(dir, "robin");
    fs.mkdirSync(home);
    const command = `${process.execPath} ${FAKE_AGENT} --log ${logPath} --refuse-unknown-models`;
    const definition: HarnessDefinition = { ...KIMI_HARNESS, acp: { ...KIMI_HARNESS.acp, command } };
    runtime = new ArcHarnessRuntime({
      definitionOf: (agent) => (agent === "kimi" ? definition : undefined),
      sharedProcessCwd: () => dir,
    });
    const { manager, meta } = managerOn({ cwd: home, additionalDirectories: [], readOnly: false });
    await manager.initializeSession({
      cfg,
      sessionKey: KEY,
      agent: "kimi",
      mode: "persistent",
      model: "kimi/not-on-its-list",
    });
    const events = await runTurn(manager, "hello");
    expect(events[0]).toMatchObject({ type: "status", modelNotice: true });
    expect(events[0]).toHaveProperty(
      "text",
      expect.stringMatching(/not-on-its-list, this agent's default model; used its own default, default\.$/),
    );
    // The turn goes on and is answered.
    expect(events).toContainEqual(expect.objectContaining({ type: "text_delta", stream: "output" }));
    expect(meta()?.currentModel).toBe("default");
    // Said once: the next turn on the open session asks for nothing again.
    const next = await runTurn(manager, "again");
    expect(next.filter((event) => event.type === "status" && event.modelNotice)).toEqual([]);
  });

  it("leads the first turn after a resume with the hand-over when it changed since the session started, once", async () => {
    const home = path.join(dir, "robin");
    fs.mkdirSync(home);
    const changed = `${HAND_OVER}\n\nA new line in ROLE.md.`;
    const { manager, meta } = managerOn(
      { additionalDirectories: [], readOnly: false, handOver: { text: changed, hash: handOverHash(changed) } },
      {
        backend: "arc",
        agent: "claude",
        runtimeSessionName: "arc:v1:stale",
        identity: { state: "resolved", acpxSessionId: "stored-1", source: "status", lastUpdatedAt: Date.now() },
        mode: "persistent",
        cwd: home,
        state: "idle",
        lastActivityAt: Date.now(),
        handOverHash: handOverHash(HAND_OVER),
      },
    );
    await runTurn(manager, "first");
    expect(logged("session/resume").map((entry) => entry.params.sessionId)).toEqual(["stored-1"]);
    const prompts = () => logged("session/prompt").map((entry) => JSON.stringify(entry.params.prompt));
    expect(prompts()[0]).toContain("Your instructions have changed since this session started");
    expect(prompts()[0]).toContain("A new line in ROLE.md.");
    expect(meta()).toMatchObject({ handOverHash: handOverHash(changed) });
    expect(meta()?.handOverPending).toBeUndefined();
    await runTurn(manager, "second");
    expect(prompts()[1]).not.toContain("Your instructions have changed");
  });

  it("puts the hand-over at the head of the first prompt for a harness that takes no system prompt", async () => {
    const home = path.join(dir, "kim");
    fs.mkdirSync(home);
    const { manager, meta, deps } = managerOn({
      cwd: home,
      additionalDirectories: [],
      readOnly: false,
      handOver: { text: HAND_OVER, hash: handOverHash(HAND_OVER) },
    });
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "kimi", mode: "persistent" });
    expect(meta()?.handOverPending).toBe(true);
    await runTurn(manager, "go");
    expect(logged("session/new")[0]?.params.systemPrompt).toBeUndefined();
    const prompt = JSON.stringify(logged("session/prompt")[0]?.params.prompt);
    expect(prompt.indexOf(HAND_OVER)).toBeGreaterThanOrEqual(0);
    expect(prompt.indexOf(HAND_OVER)).toBeLessThan(prompt.indexOf("go"));
    expect(meta()?.handOverPending).toBeUndefined();
    expect(meta()?.handOverHash).toBe(handOverHash(HAND_OVER));
    // The hand-over carries the arc's basics itself (T-7b503022539d): the first-prompt brief's copy is not loaded.
    expect(deps.isInArc).not.toHaveBeenCalled();
    expect(deps.loadArcWorkerSkill).not.toHaveBeenCalled();
  });

  // Security review of arc/ha-int 60122f12a3, M8: a tightened setting did not reach an open session.
  it("ends the open sessions of a harness agent whose settings tightened, and reopens them at the next turn", async () => {
    const home = path.join(dir, "robin");
    fs.mkdirSync(home);
    const { manager } = managerOn({ cwd: home, additionalDirectories: [], readOnly: false });
    await manager.initializeSession({ cfg, sessionKey: KEY, agent: "claude", mode: "persistent" });
    await runTurn(manager, "hello");
    expect(await manager.endHarnessAgentSessions({ agentId: "someone-else", reason: "test" })).toBe(0);
    expect(await manager.endHarnessAgentSessions({ agentId: "robin", reason: "settings-tightened" })).toBe(1);
    expect(logged("session/close")).toHaveLength(1);
    const again = await runTurn(manager, "again");
    expect(again).toContainEqual(expect.objectContaining({ type: "text_delta", text: "echo: again" }));
    expect(logged("session/resume").length + logged("session/load").length).toBe(1);
  });
});

// mai, 24 Nov 2026: three harnesses cut by a gateway restart during their first turn came back on a new conversation
// with none of their brief, since the session opens inside that turn and its id was stored only after a turn ended.
describe("a harness cut by a gateway restart during its first turn", () => {
  /** Runs a first turn that the gateway's going cuts, and answers the meta the store held then, and the old client. */
  async function cutFirstTurn(agent: "claude" | "kimi", start: HarnessSessionStart) {
    const first = managerOn(start);
    await first.manager.initializeSession({ cfg, sessionKey: KEY, agent, mode: "persistent" });
    void first.manager
      .runTurn({ cfg, sessionKey: KEY, text: "#hang the brief's work", mode: "prompt", requestId: "r-cut" })
      .catch(() => undefined);
    await vi.waitFor(() => expect(fs.existsSync(logPath) ? logged("session/prompt") : []).toHaveLength(1));
    const atRestart = structuredClone(first.meta());
    // The gateway restarts: a new client, and a new manager on the row as it was. The old client's adapter is left
    // as a dead gateway leaves it, and stopped only after the test.
    const old = runtime;
    runtime = newClient();
    return { atRestart, old };
  }

  for (const agent of ["claude", "kimi"] as const) {
    it(`resumes the conversation its first turn opened (${agent})`, async () => {
      const home = path.join(dir, agent);
      fs.mkdirSync(home);
      const start: HarnessSessionStart = {
        cwd: home,
        additionalDirectories: [],
        readOnly: false,
        handOver: { text: HAND_OVER, hash: handOverHash(HAND_OVER) },
      };
      const { atRestart, old } = await cutFirstTurn(agent, start);
      try {
        const opened = logged("session/new")[0];
        const sessionId = `s-${opened?.pid}-1`;
        expect(atRestart?.identity).toMatchObject({ state: "resolved", acpxSessionId: sessionId });

        const after = managerOn(start, atRestart);
        const events = await runTurn(after.manager, "resume your interrupted task");

        expect(events).toContainEqual(expect.objectContaining({ type: "done" }));
        expect(logged("session/resume").map((entry) => entry.params.sessionId)).toEqual([sessionId]);
        expect(logged("session/new")).toHaveLength(1);
        const blocks = (logged("session/prompt")[1]?.params.prompt ?? []) as Array<{ text?: string }>;
        const resumedPrompt = blocks.map((block) => block.text ?? "").join("\n");
        if (agent === "claude") {
          // Its hand-over is its session's system prompt, which the resumed session holds: nothing is sent again.
          expect(resumedPrompt).not.toContain(HAND_OVER);
        } else {
          // A hand-over that leads the first prompt is sent again, said to be the same one, not a new task.
          expect(resumedPrompt.indexOf(HAND_OVER_RESENT_LEAD)).toBe(0);
          expect(resumedPrompt.indexOf(HAND_OVER)).toBeGreaterThan(0);
          expect(resumedPrompt).not.toContain("Your instructions have changed");
          expect(after.meta()?.handOverPending).toBeUndefined();
        }
      } finally {
        await old.stop();
      }
    });
  }
});
