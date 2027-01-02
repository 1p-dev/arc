/**
 * `job.workspaces.update` must refuse cleanly when the job ends while the
 * handler is awaiting workspace lookup.
 *
 * `job.workspaces.update` reads the job snapshot once and awaits
 * `workspaceFindByLocalPath` / `ensureNamedWorkspaceForLocalPath` before
 * calling `saveJob`. When the job is cancelled during that await, `saveJob`
 * drops the stale `active` write and returns `false`; the RPC must reply
 * with `ok: false` (`invalid_status`), emit no `job.updated`, and leave the
 * cancelled job's workspaces unchanged.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscribeDomainEvents } from "../infra/domain-events/bus.js";
import type { DomainEvent } from "../infra/domain-events/types.js";
import { closePlayerOneDb } from "../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { cancelJob } from "./lifecycle/cancel.js";
import { clearJobLocksForTests } from "./orchestrator/job-mutex.js";
import { registerJobRpcs } from "./rpc-job.js";
import { getJob, saveJob } from "./store/jobs.js";
import { dropTempStore, makeTempStoreDir, mkJob } from "./store/store-test-support.js";

const hookState = vi.hoisted(() => ({
  onFindByLocalPath: undefined as undefined | (() => Promise<void>),
}));

vi.mock("../workspaces/manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workspaces/manager.js")>();
  return {
    ...actual,
    workspaceFindByLocalPath: async (localPath: string) => {
      if (hookState.onFindByLocalPath) {
        const hook = hookState.onFindByLocalPath;
        hookState.onFindByLocalPath = undefined;
        await hook();
      }
      return await actual.workspaceFindByLocalPath(localPath);
    },
  };
});

const JOB_ID = "job-ws-update-cancel-race";
const CANCEL_REASON = "Operator cancelled while workspaces update was running.";
const NOW = new Date("2026-09-13T12:10:00.000Z");

type RpcHandler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload: Record<string, unknown>) => void;
}) => Promise<void>;

let tmpDir: string | undefined;
let handlers: Map<string, RpcHandler>;
let seen: DomainEvent[];
let unsubscribe: (() => void) | undefined;

beforeEach(() => {
  clearJobLocksForTests();
  hookState.onFindByLocalPath = undefined;
  tmpDir = makeTempStoreDir("rpc-job-ws-cancel-race");
  setOrchestrationDbPathForTests(path.join(tmpDir, "orchestration.db"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  handlers = new Map();
  seen = [];
  unsubscribe = subscribeDomainEvents((event) => {
    seen.push(event);
  });

  registerJobRpcs({
    registerGatewayMethod: (name: string, handler: RpcHandler) => {
      handlers.set(name, handler);
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    runtime: { subagent: { run: vi.fn(async () => ({ runId: "run-1" })) } },
  } as never);
});

afterEach(() => {
  hookState.onFindByLocalPath = undefined;
  unsubscribe?.();
  unsubscribe = undefined;
  vi.useRealTimers();
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  closePlayerOneDb();
  clearJobLocksForTests();
  dropTempStore(tmpDir);
  tmpDir = undefined;
});

describe("job.workspaces.update cancellation race", () => {
  it("refuses with invalid_status and emits no job.updated when cancelled before saveJob", async () => {
    if (!tmpDir) {
      throw new Error("Expected tmpDir to be set.");
    }
    const oldWsDir = path.join(tmpDir, "ws-old");
    const newWsDir = path.join(tmpDir, "ws-new");
    fs.mkdirSync(oldWsDir, { recursive: true });
    fs.mkdirSync(newWsDir, { recursive: true });

    const originalWorkspaces = [{ provider: "local" as const, uri: oldWsDir, label: "Old WS", workspaceId: "ws-old" }];
    await saveJob(mkJob(JOB_ID, { workspaces: originalWorkspaces }));

    hookState.onFindByLocalPath = async () => {
      const outcome = await cancelJob({ jobId: JOB_ID, reason: CANCEL_REASON });
      expect(outcome.status, "cancelling the job mid-update must succeed").toBe("ok");
      // Only watch events emitted after the cancellation landed.
      seen.length = 0;
    };

    const handler = handlers.get("job.workspaces.update");
    if (!handler) {
      throw new Error("job.workspaces.update is not registered.");
    }

    const responses: Array<{ ok: boolean; payload: Record<string, unknown> }> = [];
    await handler({
      params: {
        jobId: JOB_ID,
        workspaces: [{ provider: "local", uri: newWsDir, label: "New WS" }],
      },
      respond: (ok, payload) => {
        responses.push({ ok, payload });
      },
    });

    expect(responses).toHaveLength(1);
    expect(responses[0].ok).toBe(false);
    expect(responses[0].payload).toMatchObject({
      error: "invalid_status",
      message: expect.stringMatching(/ended/i),
    });
    expect(responses[0].payload.ok).toBeUndefined();
    expect(
      seen.filter((event) => event.type === "job.updated"),
      "a dropped workspace save must not emit job.updated",
    ).toEqual([]);

    const stored = await getJob(JOB_ID);
    expect(stored?.status).toBe("cancelled");
    expect(stored?.orchestrator?.cancellationReason).toBe(CANCEL_REASON);
    expect(stored?.workspaces).toEqual(originalWorkspaces);
  });
});
