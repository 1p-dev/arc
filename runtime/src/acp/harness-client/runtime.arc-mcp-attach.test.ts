import { afterEach, describe, expect, it, vi } from "vitest";
import googleAntigravityPlugin from "../../../extensions/google-antigravity/index.js";
import { useBundledProviderPlugins } from "../../../test/helpers/bundled-provider-plugins.js";
import { ANTIGRAVITY_HARNESS } from "../../canon/harnesses/index.js";
import {
  ensureHarnessSessionCredential,
  resetHarnessSessionCredentialsForTests,
} from "../../mcp-server/harness-session/credential.js";
import type { HarnessMcpAnswer } from "../../mcp-server/harness-session/in-process.js";
import type { AcpRuntimeComputer } from "../runtime/types.js";
import { COMPUTER_CLI_SHELL, resetComputerCliForTests } from "./computer-cli.js";
import { ArcHarnessRuntime } from "./runtime.js";
import type { AcpChannel, AcpLaunch, AcpTransport } from "./transport.js";

vi.mock("../../plugins/providers.runtime.js", async (importOriginal) =>
  (await import("../../../test/helpers/bundled-provider-plugins.js")).providersRuntimeStandIn(
    await importOriginal<typeof import("../../plugins/providers.runtime.js")>(),
  ),
);
useBundledProviderPlugins([googleAntigravityPlugin]);

/**
 * T-137011162840: a turn on Antigravity CLI must never run with Player One's MCP missing. When the adapter finishes
 * session/new without its bridge attaching to the session's relay, Arc ends that process, retries once, and if it
 * still does not attach, ends the process and fails the turn with a clear message before session/prompt is ever sent.
 */

const COMPUTER: AcpRuntimeComputer = { name: "host.example.com-wsl", nodeId: "node-agy-mcp", reach: "computer" };
const HOME = "/home/sam/.player-one/agents/agy-pc";
const CLI_PATH = "/home/sam/.local/bin/agy";
const ATTACHED_NOTIFICATION = JSON.stringify({ jsonrpc: "2.0", method: "notifications/arc_mcp_attached" });

type AdapterAttempt = {
  /** Attach the simulated bridge on `session/new` / `session/resume` before answering. */
  attach: boolean;
  /** Optional delay before sending the attach notification after `session/new` answers. */
  attachDelayMs?: number;
};

type FakeComputer = {
  transport: AcpTransport;
  promptsSent: string[];
  agyLaunches: number;
  agyStops: number;
  closeBridge: (attemptIndex: number) => void;
};

function makeFakeComputer(attempts: AdapterAttempt[]): FakeComputer {
  const promptsSent: string[] = [];
  let agyLaunches = 0;
  let agyStops = 0;
  const bridgeClosers: Array<(() => void) | undefined> = [];

  const textChannel = (text: string): AcpChannel => ({
    stdin: new WritableStream<Uint8Array>(),
    stdout: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    }),
    stop: async () => {},
    exited: Promise.resolve(0),
  });

  const transport: AcpTransport = {
    open: async (launch: AcpLaunch): Promise<AcpChannel> => {
      if (launch.command === "node") {
        return textChannel(HOME);
      }
      if (launch.command === COMPUTER_CLI_SHELL) {
        return textChannel(CLI_PATH);
      }
      const attemptIndex = agyLaunches;
      agyLaunches += 1;
      const plan = attempts[attemptIndex] ?? { attach: false };
      let outController!: ReadableStreamDefaultController<Uint8Array>;
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      let resolveExited!: (code: number | null) => void;
      const exited = new Promise<number | null>((resolve) => {
        resolveExited = resolve;
      });
      let stopped = false;
      let buffer = "";
      let relayHandler: { onData: (data: Uint8Array) => void; onClosed: () => void } | undefined;

      const send = (msg: Record<string, unknown>) => {
        if (!stopped) {
          outController.enqueue(encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`));
        }
      };

      const connectBridge = () => {
        if (!launch.relay) {
          return;
        }
        relayHandler = launch.relay.serve({
          write: async () => {},
          close: () => {},
        });
        bridgeClosers[attemptIndex] = () => {
          relayHandler?.onClosed();
          relayHandler = undefined;
        };
        relayHandler.onData(encoder.encode(`${ATTACHED_NOTIFICATION}\n`));
      };

      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          outController = controller;
        },
      });

      const stdin = new WritableStream<Uint8Array>({
        write(chunk) {
          buffer += decoder.decode(chunk, { stream: true });
          for (let idx = buffer.indexOf("\n"); idx !== -1; idx = buffer.indexOf("\n")) {
            const line = buffer.slice(0, idx).trim();
            buffer = buffer.slice(idx + 1);
            if (!line) {
              continue;
            }
            const req = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
            if (req.id === undefined) {
              continue;
            }
            if (req.method === "initialize") {
              send({
                id: req.id,
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { resume: {}, load: {}, close: {} } },
                },
              });
            } else if (
              req.method === "session/new" ||
              req.method === "session/resume" ||
              req.method === "session/load"
            ) {
              if (plan.attach && !plan.attachDelayMs) {
                connectBridge();
              }
              const sessionId =
                typeof req.params?.sessionId === "string" ? req.params.sessionId : `agy-session-${attemptIndex + 1}`;
              send({
                id: req.id,
                result: { sessionId, configOptions: [] },
              });
              if (plan.attach && plan.attachDelayMs) {
                setTimeout(connectBridge, plan.attachDelayMs);
              }
            } else if (req.method === "session/prompt") {
              const promptBlocks = Array.isArray(req.params?.prompt)
                ? (req.params.prompt as Array<{ text?: string }>)
                : [];
              promptsSent.push(promptBlocks.map((b) => b.text ?? "").join(""));
              send({
                id: req.id,
                result: { stopReason: "end_turn" },
              });
            } else {
              send({ id: req.id, result: {} });
            }
          }
        },
      });

      return {
        stdin,
        stdout,
        relayPath: `/tmp/sidekick-relay-test-${attemptIndex + 1}/s`,
        stop: async () => {
          if (stopped) {
            return;
          }
          stopped = true;
          agyStops += 1;
          bridgeClosers[attemptIndex]?.();
          try {
            outController.close();
          } catch {
            // already closed
          }
          resolveExited(0);
        },
        exited,
      };
    },
  };

  return {
    transport,
    promptsSent,
    get agyLaunches() {
      return agyLaunches;
    },
    get agyStops() {
      return agyStops;
    },
    closeBridge: (attemptIndex: number) => {
      bridgeClosers[attemptIndex]?.();
    },
  };
}

function makeRuntime(computer: FakeComputer, mcpAttachWaitMs = 40): ArcHarnessRuntime {
  return new ArcHarnessRuntime({
    definitionOf: (agent) => (agent === "antigravity" ? ANTIGRAVITY_HARNESS : undefined),
    computer: {
      transport: () => computer.transport,
      facts: () => ({ connected: true, platform: "linux", displayName: COMPUTER.name, relay: true }),
      publicEndpoints: () => undefined,
    },
    relayDeps: {
      catalogue: async () => ({
        protocolVersion: "2025-06-18",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "player-one", version: "1" },
        tools: [{ name: "journal" }],
      }),
      answer: (async () => ({ kind: "answer" }) as HarnessMcpAnswer) as never,
    },
    mcpAttachWaitMs,
  });
}

async function runPrompt(runtime: ArcHarnessRuntime, sessionKey: string, text: string): Promise<void> {
  const handle = await runtime.ensureSession({
    sessionKey,
    agent: "antigravity",
    mode: "persistent",
    computer: COMPUTER,
  });
  for await (const _event of runtime.runTurn({ handle, text, mode: "prompt", requestId: `req-${text}` })) {
    // drain
  }
}

let activeRuntime: ArcHarnessRuntime | undefined;

afterEach(async () => {
  await activeRuntime?.stop();
  activeRuntime = undefined;
  resetHarnessSessionCredentialsForTests();
  resetComputerCliForTests();
});

describe("Antigravity CLI Player One MCP attach verification (T-137011162840)", () => {
  it("retries once via endProcesses when MCP does not attach on open, and prompts once attached", async () => {
    const sessionKey = "agent:agy-pc:acp:retry-succeeds";
    ensureHarnessSessionCredential({ sessionKey, starterSessionKey: "agent:lead:main", agent: "antigravity" });
    const computer = makeFakeComputer([{ attach: false }, { attach: true }]);
    activeRuntime = makeRuntime(computer, 30);

    await runPrompt(activeRuntime, sessionKey, "hello");

    expect(computer.agyLaunches).toBe(2);
    expect(computer.agyStops).toBe(1);
    expect(computer.promptsSent).toEqual(["hello"]);
  });

  it("never sends session/prompt and fails with a clear actionable error when retry also fails to attach", async () => {
    const sessionKey = "agent:agy-pc:acp:retry-fails";
    ensureHarnessSessionCredential({ sessionKey, starterSessionKey: "agent:lead:main", agent: "antigravity" });
    const computer = makeFakeComputer([{ attach: false }, { attach: false }]);
    activeRuntime = makeRuntime(computer, 30);

    await expect(runPrompt(activeRuntime, sessionKey, "do work")).rejects.toThrow(
      /Player One's MCP did not attach to Antigravity CLI on host.example.com-wsl after retrying once.*journal, context_search, manager_respond, teammate.*Send the message again/u,
    );

    expect(computer.agyLaunches).toBe(2);
    expect(computer.agyStops).toBe(2);
    expect(computer.promptsSent).toEqual([]);
  });

  it("adds no wait on normal turns once the bridge attached at open", async () => {
    const sessionKey = "agent:agy-pc:acp:fast-path";
    ensureHarnessSessionCredential({ sessionKey, starterSessionKey: "agent:lead:main", agent: "antigravity" });
    const computer = makeFakeComputer([{ attach: true }]);
    // Huge wait ceiling proves a healthy turn never hits the timer.
    activeRuntime = makeRuntime(computer, 5_000);

    const t1 = performance.now();
    await runPrompt(activeRuntime, sessionKey, "turn-1");
    const turn1Ms = performance.now() - t1;

    const t2 = performance.now();
    await runPrompt(activeRuntime, sessionKey, "turn-2");
    const turn2Ms = performance.now() - t2;

    expect(computer.agyLaunches).toBe(1);
    expect(computer.promptsSent).toEqual(["turn-1", "turn-2"]);
    expect(turn1Ms).toBeLessThan(500);
    expect(turn2Ms).toBeLessThan(200);
  });

  it("detects when the bridge dropped between turns and re-attaches on the next turn", async () => {
    const sessionKey = "agent:agy-pc:acp:drop-between-turns";
    ensureHarnessSessionCredential({ sessionKey, starterSessionKey: "agent:lead:main", agent: "antigravity" });
    const computer = makeFakeComputer([{ attach: true }, { attach: true }]);
    activeRuntime = makeRuntime(computer, 30);

    await runPrompt(activeRuntime, sessionKey, "turn-1");
    expect(computer.agyLaunches).toBe(1);

    // Bridge drops between turns while the adapter process stays alive.
    computer.closeBridge(0);
    await vi.waitFor(() => expect(computer.promptsSent).toHaveLength(1));

    await runPrompt(activeRuntime, sessionKey, "turn-2");
    expect(computer.agyLaunches).toBe(2);
    expect(computer.agyStops).toBe(1);
    expect(computer.promptsSent).toEqual(["turn-1", "turn-2"]);
  });
});
