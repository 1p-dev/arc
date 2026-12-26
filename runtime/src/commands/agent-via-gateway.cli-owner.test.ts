import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `1p agent` run here (`--local`, or the fallback when the gateway call fails) marks its run for the check on a model
 * that runs as a program here, for as long as `agentCommand` runs. The gateway path marks nothing. The mark changes
 * nothing the tool gate reads.
 */

vi.mock("../gateway/call.js", () => ({
  callGateway: vi.fn(),
  randomIdempotencyKey: () => "idem-1",
}));
vi.mock("./agent.js", () => ({
  agentCommand: vi.fn(),
}));
vi.mock("../sessions/session-origin.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/session-origin.js")>()),
  readSessionOrigin: () => "operator",
}));
vi.mock("../jobs/store/job-origin.js", () => ({
  readJobOriginForSession: () => undefined,
  readJobScheduledJobsForSession: () => undefined,
}));
vi.mock("../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: () => null,
}));

import { cliOwnerRunDoor, markCliOwnerRun, resetCliOwnerRunsForTest } from "../agents/cli-owner-runs.js";
import { withSessionPassOnMark } from "../agents/tools/policy/inside-session.js";
import { isOutsideTurnForGate, turnOriginHasOwnerFlag } from "../agents/tools/policy/outside-turn-gate.js";
import { readTurnOrigin, resetRunTurnOriginsForTest } from "../agents/turn-origin.js";
import type { PlayerOneConfig } from "../config/config.js";
import * as configModule from "../config/config.js";
import { callGateway } from "../gateway/call.js";
import type { RuntimeEnv } from "../runtime.js";
import { agentCliCommand } from "./agent-via-gateway.js";
import { agentCommand } from "./agent.js";

const runtime: RuntimeEnv = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(),
};

const configSpy = vi.spyOn(configModule, "loadConfig");

let stateDir = "";
const previousEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-agent-cli-owner-state-"));
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    previousEnv[key] = process.env[key];
  }
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(stateDir, "1p.json");
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, JSON.stringify({}));
});

afterAll(() => {
  for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH"]) {
    if (previousEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previousEnv[key];
    }
  }
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function mockConfig(storePath: string, overrides?: Partial<PlayerOneConfig>) {
  configSpy.mockReturnValue({
    agents: {
      defaults: {
        timeoutSeconds: 600,
        ...overrides?.agents?.defaults,
      },
    },
    session: {
      store: storePath,
      mainKey: "main",
      ...overrides?.session,
    },
    gateway: overrides?.gateway,
  });
}

async function withTempStore(fn: (ctx: { dir: string; store: string }) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-agent-cli-owner-"));
  const store = path.join(dir, "sessions.json");
  mockConfig(store);
  try {
    await fn({ dir, store });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

type AgentCommandOpts = Parameters<typeof agentCommand>[0];
type AgentCommandResult = Awaited<ReturnType<typeof agentCommand>>;

const LOCAL_RESULT = {
  payloads: [{ text: "local" }],
  meta: { durationMs: 1, agentMeta: { sessionId: "s", provider: "p", model: "m" } },
} as unknown as AgentCommandResult;

/** What the local agent command saw of its run while it ran. */
type SeenRun = { runId: string | undefined; door: ReturnType<typeof cliOwnerRunDoor> };

function recordLocalRun(): SeenRun[] {
  const seen: SeenRun[] = [];
  vi.mocked(agentCommand).mockImplementation(async (opts: AgentCommandOpts) => {
    seen.push({ runId: opts.runId, door: cliOwnerRunDoor(opts.runId) });
    return LOCAL_RESULT;
  });
  return seen;
}

const MAIN_KEY = "agent:main:main";

/** The owner flag the tool gate reads for an owner's turn in the main chat. */
function ownerFlagForMainTurn(): boolean {
  return turnOriginHasOwnerFlag(
    withSessionPassOnMark(readTurnOrigin({ sessionKey: MAIN_KEY, trigger: "user", senderIsOwner: true }), MAIN_KEY),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  resetCliOwnerRunsForTest();
  resetRunTurnOriginsForTest();
});

afterEach(() => {
  resetCliOwnerRunsForTest();
  resetRunTurnOriginsForTest();
});

describe("agentCliCommand marks a run it runs here", () => {
  it("marks a --local run as the local command while agentCommand runs, under a new run id", async () => {
    await withTempStore(async () => {
      const seen = recordLocalRun();

      await agentCliCommand({ message: "hi", to: "+1555", local: true }, runtime);

      expect(callGateway).not.toHaveBeenCalled();
      expect(agentCommand).toHaveBeenCalledTimes(1);
      expect(seen).toHaveLength(1);
      const runId = seen[0]?.runId;
      expect(typeof runId).toBe("string");
      expect(runId?.trim()).not.toBe("");
      expect(seen[0]?.door).toEqual({ kind: "local-command" });
      expect(cliOwnerRunDoor(runId)).toBeUndefined();
    });
  });

  it("gives two --local runs different run ids", async () => {
    await withTempStore(async () => {
      const seen = recordLocalRun();

      await agentCliCommand({ message: "one", to: "+1555", local: true }, runtime);
      await agentCliCommand({ message: "two", to: "+1555", local: true }, runtime);

      expect(seen).toHaveLength(2);
      expect(seen[0]?.runId).not.toBe(seen[1]?.runId);
    });
  });

  it("keeps a run id the caller gave and marks it", async () => {
    await withTempStore(async () => {
      const seen = recordLocalRun();

      await agentCliCommand({ message: "hi", to: "+1555", local: true, runId: "  run-given-1  " }, runtime);

      expect(seen).toEqual([{ runId: "run-given-1", door: { kind: "local-command" } }]);
      expect(cliOwnerRunDoor("run-given-1")).toBeUndefined();
    });
  });

  it("releases the mark when agentCommand throws", async () => {
    await withTempStore(async () => {
      let seenRunId: string | undefined;
      vi.mocked(agentCommand).mockImplementationOnce(async (opts: AgentCommandOpts) => {
        seenRunId = opts.runId;
        expect(cliOwnerRunDoor(opts.runId)).toEqual({ kind: "local-command" });
        throw new Error("model failed");
      });

      await expect(agentCliCommand({ message: "hi", to: "+1555", local: true }, runtime)).rejects.toThrow(
        "model failed",
      );

      expect(seenRunId).toBeTruthy();
      expect(cliOwnerRunDoor(seenRunId)).toBeUndefined();
    });
  });

  it("does not take over a run id another door has marked", async () => {
    await withTempStore(async () => {
      const release = markCliOwnerRun("run-shared-1", { kind: "browser-voice" });
      try {
        const seen = recordLocalRun();

        await agentCliCommand({ message: "hi", to: "+1555", local: true, runId: "run-shared-1" }, runtime);

        expect(seen).toEqual([{ runId: "run-shared-1", door: { kind: "browser-voice" } }]);
        expect(cliOwnerRunDoor("run-shared-1")).toEqual({ kind: "browser-voice" });
      } finally {
        release();
      }
    });
  });

  it("marks nothing when the gateway runs the command", async () => {
    await withTempStore(async () => {
      let doorDuringGatewayCall: ReturnType<typeof cliOwnerRunDoor> | "unset" = "unset";
      vi.mocked(callGateway).mockImplementation((async (request: { params?: { idempotencyKey?: string } }) => {
        doorDuringGatewayCall = cliOwnerRunDoor(request.params?.idempotencyKey);
        return { runId: "idem-1", status: "ok", result: { payloads: [{ text: "hello" }], meta: { stub: true } } };
      }) as unknown as typeof callGateway);

      await agentCliCommand({ message: "hi", to: "+1555" }, runtime);

      expect(callGateway).toHaveBeenCalledTimes(1);
      expect(agentCommand).not.toHaveBeenCalled();
      expect(doorDuringGatewayCall).toBeUndefined();
      expect(cliOwnerRunDoor("idem-1")).toBeUndefined();
    });
  });

  it("marks nothing for a gateway call given a run id", async () => {
    await withTempStore(async () => {
      let doorDuringGatewayCall: ReturnType<typeof cliOwnerRunDoor> | "unset" = "unset";
      vi.mocked(callGateway).mockImplementation((async () => {
        doorDuringGatewayCall = cliOwnerRunDoor("run-given-2");
        return { runId: "run-given-2", status: "ok", result: { payloads: [{ text: "hello" }] } };
      }) as unknown as typeof callGateway);

      await agentCliCommand({ message: "hi", to: "+1555", runId: "run-given-2" }, runtime);

      expect(vi.mocked(callGateway).mock.calls[0]?.[0]).toMatchObject({
        params: { idempotencyKey: "run-given-2" },
      });
      expect(doorDuringGatewayCall).toBeUndefined();
    });
  });

  it("marks the run here when the gateway call fails and the command falls back", async () => {
    await withTempStore(async () => {
      vi.mocked(callGateway).mockRejectedValue(new Error("gateway not connected"));
      const seen = recordLocalRun();

      await agentCliCommand({ message: "hi", to: "+1555" }, runtime);

      expect(callGateway).toHaveBeenCalledTimes(1);
      expect(agentCommand).toHaveBeenCalledTimes(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.runId?.trim()).toBeTruthy();
      expect(seen[0]?.door).toEqual({ kind: "local-command" });
      expect(cliOwnerRunDoor(seen[0]?.runId)).toBeUndefined();
    });
  });

  it("marks the fallback under the run id the caller gave", async () => {
    await withTempStore(async () => {
      vi.mocked(callGateway).mockRejectedValue(new Error("gateway not connected"));
      const seen = recordLocalRun();

      await agentCliCommand({ message: "hi", to: "+1555", runId: "run-given-3" }, runtime);

      expect(seen).toEqual([{ runId: "run-given-3", door: { kind: "local-command" } }]);
      expect(cliOwnerRunDoor("run-given-3")).toBeUndefined();
    });
  });
});

describe("agentCliCommand's mark and the tool gate", () => {
  it("reads the same owner flag for the main chat's turn while the local run is marked and after", async () => {
    await withTempStore(async () => {
      const during: Array<{ ownerFlag: boolean; runOutside: boolean; door: ReturnType<typeof cliOwnerRunDoor> }> = [];
      vi.mocked(agentCommand).mockImplementation(async (opts: AgentCommandOpts) => {
        during.push({
          ownerFlag: ownerFlagForMainTurn(),
          runOutside: isOutsideTurnForGate({ runId: opts.runId }),
          door: cliOwnerRunDoor(opts.runId),
        });
        return LOCAL_RESULT;
      });

      await agentCliCommand({ message: "hi", to: "+1555", local: true, runId: "run-gate-1" }, runtime);

      expect(during).toHaveLength(1);
      expect(during[0]?.door).toEqual({ kind: "local-command" });
      expect(during[0]?.ownerFlag).toBe(ownerFlagForMainTurn());
      // The mark holds no turn origin: a run with none is outside for the gate, marked or not.
      expect(during[0]?.runOutside).toBe(true);
      expect(isOutsideTurnForGate({ runId: "run-gate-1" })).toBe(true);
    });
  });
});
