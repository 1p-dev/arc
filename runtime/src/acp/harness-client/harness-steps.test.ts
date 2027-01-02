import { afterEach, describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_HARNESS, CLAUDE_HARNESS, CODEX_HARNESS } from "../../canon/harnesses/index.js";
import { MAX_TODO_TEXT } from "../../sessions/todo-items.js";
import { COMPUTER_CLI_SHELL, resetComputerCliForTests } from "./computer-cli.js";
import { clearLiveHarnessSteps, readLiveHarnessSteps, recordLiveHarnessSteps } from "./harness-steps.js";
import { HarnessLiveSession } from "./live-session.js";
import { HarnessConnectionPool } from "./pool.js";
import { ArcHarnessRuntime } from "./runtime.js";
import type { AcpChannel, AcpTransport } from "./transport.js";

const STORED_SECRET = "plainStoredStepSecret0123456789"; // secret-scan-ok: test fixture
const SHAPE_TOKEN = `eh_${"A1b2".repeat(11)}`; // secret-scan-ok: test fixture
const trackedKeys = new Set<string>();

function trackKey(sessionKey: string): string {
  trackedKeys.add(sessionKey);
  return sessionKey;
}

function stepsUpdate(steps: unknown, options: { sessionUpdate?: string; title?: string; asJson?: boolean } = {}) {
  const payload = { steps };
  return {
    sessionUpdate: options.sessionUpdate ?? "tool_call",
    toolCallId: "call-steps",
    title: options.title ?? "Run update_steps",
    kind: "other",
    rawInput: options.asJson ? JSON.stringify(payload) : payload,
  };
}

afterEach(() => {
  for (const key of trackedKeys) {
    clearLiveHarnessSteps(key);
  }
  trackedKeys.clear();
  resetComputerCliForTests();
});

describe("Antigravity live harness steps", () => {
  it("captures Run update_steps, normalizes statuses, drops skipped/invalid entries, and caps at 100", async () => {
    const key = trackKey("agent:agy:acp:steps-basic");
    const extra = Array.from({ length: 105 }, (_, i) => ({ title: `Step ${i}`, status: "pending" }));
    await recordLiveHarnessSteps(
      { sessionKey: key, definition: ANTIGRAVITY_HARNESS },
      stepsUpdate([
        { title: "Done step", status: "done" },
        { title: "Skipped step", status: "skipped" },
        { title: "Failed step", status: "failed" },
        { title: "Active step", status: "in_progress" },
        { title: "Bad status", status: "unknown" },
        { title: "Proto status", status: "toString" },
        ...extra,
      ]),
      async () => [],
      () => 12_345,
    );

    const state = readLiveHarnessSteps(key.toUpperCase());
    expect(state?.updatedAt).toBe(12_345);
    expect(state?.items.slice(0, 3)).toEqual([
      { id: "h-0", text: "Done step", status: "completed" },
      { id: "h-1", text: "Failed step", status: "failed" },
      { id: "h-2", text: "Active step", status: "in_progress" },
    ]);
    // 100 raw entries examined: 3 valid in the first 6 + 94 from extra = 97 items.
    expect(state?.items).toHaveLength(97);
    expect(state?.items.some((item) => item.text === "Skipped step")).toBe(false);
  });

  it("parses JSON-string rawInput and preserves steps on follow-up tool_call_update without steps", async () => {
    const key = trackKey("agent:agy:acp:steps-json");
    await recordLiveHarnessSteps(
      { sessionKey: key, definition: ANTIGRAVITY_HARNESS },
      stepsUpdate([{ title: "Inspect diff", status: "in_progress" }], { asJson: true }),
      async () => [],
      () => 20_000,
    );
    await recordLiveHarnessSteps(
      { sessionKey: key, definition: ANTIGRAVITY_HARNESS },
      { sessionUpdate: "tool_call_update", toolCallId: "call-steps", title: "Run update_steps", status: "completed" },
      async () => [],
      () => 21_000,
    );

    expect(readLiveHarnessSteps(key)).toEqual({
      updatedAt: 20_000,
      items: [{ id: "h-0", text: "Inspect diff", status: "in_progress" }],
    });
  });

  it("clears stored steps on empty, all-terminal, or whitespace-only open lists", async () => {
    const key = trackKey("agent:agy:acp:steps-clear");
    const plan = { sessionKey: key, definition: ANTIGRAVITY_HARNESS };
    const noSecrets = async () => [];

    await recordLiveHarnessSteps(plan, stepsUpdate([{ title: "Working", status: "in_progress" }]), noSecrets, () => 1);
    expect(readLiveHarnessSteps(key)).toBeDefined();

    await recordLiveHarnessSteps(
      plan,
      stepsUpdate([
        { title: "Done", status: "done" },
        { title: "Failed", status: "failed" },
        { title: "Skipped", status: "skipped" },
      ]),
      noSecrets,
      () => 2,
    );
    expect(readLiveHarnessSteps(key)).toBeUndefined();

    await recordLiveHarnessSteps(plan, stepsUpdate([{ title: "Again", status: "pending" }]), noSecrets, () => 3);
    await recordLiveHarnessSteps(plan, stepsUpdate([]), noSecrets, () => 4);
    expect(readLiveHarnessSteps(key)).toBeUndefined();

    await recordLiveHarnessSteps(plan, stepsUpdate([{ title: "Active", status: "pending" }]), noSecrets, () => 5);
    await recordLiveHarnessSteps(
      plan,
      stepsUpdate([
        { title: "Done", status: "done" },
        { title: "   \n\t ", status: "in_progress" },
      ]),
      noSecrets,
      () => 6,
    );
    expect(readLiveHarnessSteps(key)).toBeUndefined();
  });

  it("ignores non-Antigravity harnesses, other tool calls, and ACP plan updates", async () => {
    const key = trackKey("agent:claude:acp:steps-ignored");
    const noSecrets = async () => [];

    for (const definition of [CLAUDE_HARNESS, CODEX_HARNESS]) {
      await recordLiveHarnessSteps(
        { sessionKey: key, definition },
        stepsUpdate([{ title: "Should ignore", status: "in_progress" }]),
        noSecrets,
      );
    }
    await recordLiveHarnessSteps(
      { sessionKey: key, definition: ANTIGRAVITY_HARNESS },
      stepsUpdate([{ title: "Other tool", status: "in_progress" }], { title: "Run command" }),
      noSecrets,
    );
    await recordLiveHarnessSteps(
      { sessionKey: key, definition: ANTIGRAVITY_HARNESS },
      { sessionUpdate: "plan", entries: [{ content: "Plan entry", status: "in_progress" }] },
      noSecrets,
    );
    expect(readLiveHarnessSteps(key)).toBeUndefined();
  });

  it("masks exact secrets before capping and storing, leaves the rest as written, and fails closed on secret lookup errors", async () => {
    const key = trackKey("agent:agy:acp:steps-mask");
    const plan = { sessionKey: key, definition: ANTIGRAVITY_HARNESS };
    const prefix = "a".repeat(112);
    const straddling = `${prefix} ${STORED_SECRET} trailing words`;

    await recordLiveHarnessSteps(
      plan,
      stepsUpdate([
        { title: `Use ${STORED_SECRET} and ${SHAPE_TOKEN}`, status: "in_progress" },
        { title: straddling, status: "pending" },
      ]),
      async () => [STORED_SECRET],
      () => 30_000,
    );

    const state = readLiveHarnessSteps(key);
    expect(state?.items).toHaveLength(2);
    const serialized = JSON.stringify(state);
    expect(serialized).not.toContain(STORED_SECRET);
    expect(serialized).not.toContain(STORED_SECRET.slice(0, 8));
    expect(state?.items[0]?.text).toBe(`Use [masked] and ${SHAPE_TOKEN}`);
    expect(state?.items[1]?.text.length).toBeLessThanOrEqual(MAX_TODO_TEXT);
    expect(state?.items[1]?.text.endsWith("…")).toBe(true);

    // Rejected or synchronously throwing secret/clock lookups keep prior scrubbed steps intact without rejecting.
    await expect(
      recordLiveHarnessSteps(
        plan,
        stepsUpdate([{ title: `Unmasked ${STORED_SECRET}`, status: "in_progress" }]),
        async () => {
          throw new Error("vault read failed");
        },
        () => 31_000,
      ),
    ).resolves.toBeUndefined();
    await expect(
      recordLiveHarnessSteps(
        plan,
        stepsUpdate([{ title: `Sync throw ${STORED_SECRET}`, status: "in_progress" }]),
        () => {
          throw new Error("sync secret error");
        },
        () => 31_500,
      ),
    ).resolves.toBeUndefined();
    await expect(
      recordLiveHarnessSteps(
        plan,
        stepsUpdate([{ title: "Clock throw", status: "in_progress" }]),
        async () => [STORED_SECRET],
        () => {
          throw new Error("clock error");
        },
      ),
    ).resolves.toBeUndefined();
    expect(readLiveHarnessSteps(key)?.updatedAt).toBe(30_000);

    await recordLiveHarnessSteps(
      plan,
      stepsUpdate([{ title: "Clean step", status: "in_progress" }]),
      async () => [STORED_SECRET],
      () => 32_000,
    );
    expect(readLiveHarnessSteps(key)).toEqual({
      updatedAt: 32_000,
      items: [{ id: "h-0", text: "Clean step", status: "in_progress" }],
    });
  });

  it("prevents stale in-flight secret lookups from overwriting newer updates or resurrecting cleared steps", async () => {
    const key = trackKey("agent:agy:acp:steps-race");
    const plan = { sessionKey: key, definition: ANTIGRAVITY_HARNESS };
    let resolveFirst!: (values: string[]) => void;
    const first = recordLiveHarnessSteps(
      plan,
      stepsUpdate([{ title: "Stale step", status: "in_progress" }]),
      () => new Promise<string[]>((resolve) => (resolveFirst = resolve)),
      () => 1_000,
    );
    await recordLiveHarnessSteps(
      plan,
      stepsUpdate([{ title: "Fresh step", status: "in_progress" }]),
      async () => [],
      () => 2_000,
    );
    resolveFirst([]);
    await first;
    expect(readLiveHarnessSteps(key)?.items[0]?.text).toBe("Fresh step");

    // Clear while an update is still awaiting secretValues must not resurrect steps.
    let resolveSecond!: (values: string[]) => void;
    const second = recordLiveHarnessSteps(
      plan,
      stepsUpdate([{ title: "Before clear", status: "in_progress" }]),
      () => new Promise<string[]>((resolve) => (resolveSecond = resolve)),
      () => 3_000,
    );
    clearLiveHarnessSteps(key);
    resolveSecond([]);
    await second;
    expect(readLiveHarnessSteps(key)).toBeUndefined();
  });

  it("captures live Antigravity session steps, ignores replay and subagent steps, and clears on close", async () => {
    const key = trackKey("agent:agy:acp:live-wire");
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    let emitUpdate!: (update: Record<string, unknown>) => void;
    let releaseCloseGate!: () => void;
    const closeGate = new Promise<void>((resolve) => {
      releaseCloseGate = resolve;
    });

    const transport: AcpTransport = {
      open: async (launch) => {
        if (launch.command === COMPUTER_CLI_SHELL) {
          return {
            stdin: new WritableStream<Uint8Array>(),
            stdout: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(encoder.encode("/home/sam/.local/bin/agy"));
                controller.close();
              },
            }),
            stop: async () => {},
            exited: Promise.resolve(0),
          };
        }
        const toClient = new TransformStream<Uint8Array, Uint8Array>();
        const writer = toClient.writable.getWriter();
        let buffered = "";
        let resolveExit!: (code: number | null) => void;
        const exited = new Promise<number | null>((resolve) => {
          resolveExit = resolve;
        });
        const send = (payload: Record<string, unknown>) =>
          void writer.write(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`));
        emitUpdate = (update) => send({ method: "session/update", params: { sessionId: "agy-1", update } });

        const stdin = new WritableStream<Uint8Array>({
          write(chunk) {
            buffered += decoder.decode(chunk, { stream: true });
            for (let at = buffered.indexOf("\n"); at !== -1; at = buffered.indexOf("\n")) {
              const line = buffered.slice(0, at);
              buffered = buffered.slice(at + 1);
              const msg = JSON.parse(line) as { id?: unknown; method?: string };
              if (msg.method === "initialize") {
                send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
              } else if (msg.method === "session/load") {
                emitUpdate(stepsUpdate([{ title: "Replayed old step", status: "in_progress" }]));
                send({ id: msg.id, result: {} });
              } else if (msg.method) {
                send({ id: msg.id, result: {} });
              }
            }
          },
        });

        const channel: AcpChannel = {
          stdin,
          stdout: toClient.readable,
          exited,
          stop: async () => {
            await closeGate;
            await writer.close().catch(() => {});
            resolveExit(0);
          },
        };
        return channel;
      },
    };

    const pool = new HarnessConnectionPool({ transport, idleMs: 60_000 });
    const session = await HarnessLiveSession.open({
      plan: {
        sessionKey: key,
        definition: ANTIGRAVITY_HARNESS,
        mode: "persistent",
        cwd: "",
        additionalDirectories: [],
        readOnly: false,
        mcpServers: [],
        computer: { name: "box", nodeId: "node-steps", reach: "computer" },
      },
      deps: {
        connect: (params) => pool.connect(params),
        release: (connection, poolKey) => pool.release(connection, poolKey),
        arcMcp: async () => ({ servers: () => [], env: {} }),
        sharedProcessCwd: () => "/tmp",
        computer: {
          transport: () => transport,
          facts: () => ({ connected: true, platform: "linux", displayName: "Box", relay: true }),
          publicEndpoints: () => undefined,
          ensureHome: async () => "/home/sam/.player-one/agents/agy",
          launchEnv: async () => ({}),
        },
        subagents: () => ({ message: () => {}, event: () => {}, status: () => {} }),
        secretValues: async () => [STORED_SECRET],
        now: () => 50_000,
      },
      resumeSessionId: "agy-1",
    });

    // Replay during session/load must not populate live steps.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readLiveHarnessSteps(key)).toBeUndefined();

    // Live parent update is captured and masked.
    emitUpdate(stepsUpdate([{ title: `Build ${STORED_SECRET}`, status: "in_progress" }]));
    await vi.waitFor(() => expect(readLiveHarnessSteps(key)?.items[0]?.text).toBe("Build [masked]"));

    // Prefixed subagent steps must not overwrite the parent's steps.
    emitUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "child-call-1",
      title: "Run invoke_subagent",
      kind: "other",
      rawInput: { Role: "Helper", Prompt: "Check files", TypeName: "research" },
    });
    emitUpdate({
      ...stepsUpdate([{ title: "Subagent step", status: "in_progress" }]),
      toolCallId: "11111111-2222-3333-4444-555555555555:call-sub-steps",
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readLiveHarnessSteps(key)?.items[0]?.text).toBe("Build [masked]");

    // Closing clears steps immediately and ignores any late update sent while stopping.
    const closing = session.close();
    expect(readLiveHarnessSteps(key)).toBeUndefined();
    emitUpdate(stepsUpdate([{ title: "Late update while closing", status: "in_progress" }]));
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseCloseGate();
    await closing;
    expect(readLiveHarnessSteps(key)).toBeUndefined();

    // ArcHarnessRuntime.close clears steps even when no live session object is held in memory.
    await recordLiveHarnessSteps(
      { sessionKey: key, definition: ANTIGRAVITY_HARNESS },
      stepsUpdate([{ title: "Orphan step", status: "pending" }]),
      async () => [],
      () => 51_000,
    );
    const runtime = new ArcHarnessRuntime({ seat: { release: async () => {} } });
    await runtime.close({
      handle: { sessionKey: key, backend: "arc", runtimeSessionName: "agy-1" },
      reason: "test-close",
    });
    expect(readLiveHarnessSteps(key)).toBeUndefined();
  });
});
