import { describe, expect, it, vi } from "vitest";
import type { LogFields, TaggedLogger } from "../logging/tagged-log.js";
import type { SessionTreeNode } from "../sessions/session-subtree.js";
import { BRANCH_STOP_EVENTS, stopSessionBranch, type BranchStopDeps } from "./session-branch-stop.js";

/**
 * The order and the guards of a branch stop, with every effect handed in:
 * the registry's cascade first, then each session the listing names, proved
 * below before it is stopped, a harness skipped and logged.
 */

const ROOT = "agent:main:subagent:manager";

function node(
  key: string,
  depth: number,
  parentKey: string,
  kind: SessionTreeNode["kind"] = "subagent",
): SessionTreeNode {
  return { key, parentKey, depth, agentId: "main", kind, state: "running", label: key.split(":").at(-1) };
}

function capturingLog(): TaggedLogger & { lines: Array<{ level: string; fields: LogFields }> } {
  const lines: Array<{ level: string; fields: LogFields }> = [];
  return {
    lines,
    info: (fields) => lines.push({ level: "info", fields }),
    warn: (fields) => lines.push({ level: "warn", fields }),
    error: (fields) => lines.push({ level: "error", fields }),
    infoDedup: (fields) => lines.push({ level: "info", fields }),
  } as TaggedLogger & { lines: Array<{ level: string; fields: LogFields }> };
}

function deps(params: {
  nodes: SessionTreeNode[];
  registry?: Record<string, string[]>;
  notBelow?: string[];
  listing?: () => Iterable<SessionTreeNode[]>;
}) {
  const stopped: string[] = [];
  const registryCalls: string[] = [];
  const log = capturingLog();
  const built: BranchStopDeps = {
    stopRegistryBelow: async (sessionKey, seen) => {
      registryCalls.push(sessionKey);
      const children = (params.registry?.[sessionKey] ?? []).filter((key) => !seen.has(key));
      for (const key of children) {
        seen.add(key);
      }
      return { killed: children.length, labels: children, keys: children };
    },
    stopSession: vi.fn(async (target: SessionTreeNode) => {
      stopped.push(target.key);
      return { killed: true, label: target.label ?? target.key };
    }),
    listBelow: params.listing ?? (() => [params.nodes]),
    belowCheck: () => (key) => !params.notBelow?.includes(key),
    log,
  };
  return { deps: built, stopped, registryCalls, log };
}

describe("stopSessionBranch", () => {
  it("stops what the registry's cascade never reached, a teammate helper and what is below it", async () => {
    const worker = node("agent:main:subagent:worker", 1, ROOT);
    const helper = node("agent:writer:subagent:a2a-helper", 2, worker.key);
    const helperChild = node("agent:main:subagent:helper-child", 3, helper.key);
    const setup = deps({
      nodes: [worker, helper, helperChild],
      registry: { [ROOT]: [worker.key], [helper.key]: [helperChild.key] },
    });

    const result = await stopSessionBranch({ sessionKey: ROOT, seen: new Set([ROOT]), deps: setup.deps });

    // The registry stopped the worker; the sweep stopped the helper, and the
    // registry's cascade below the helper stopped the run it started.
    expect(setup.stopped).toEqual([helper.key]);
    expect(setup.registryCalls).toEqual([ROOT, helper.key]);
    expect(result).toEqual({
      killed: 3,
      labels: [worker.key, "a2a-helper", helperChild.key],
      failed: [],
    });
  });

  it("stops each level before the one below it", async () => {
    const a = node("agent:main:subagent:a", 1, ROOT);
    const b = node("agent:main:subagent:b", 2, a.key);
    const c = node("agent:main:subagent:c", 3, b.key);
    const setup = deps({ nodes: [a, b, c] });
    await stopSessionBranch({ sessionKey: ROOT, seen: new Set(), deps: setup.deps });
    expect(setup.stopped).toEqual([a.key, b.key, c.key]);
  });

  it("leaves running a session the stored links do not put below, and logs it", async () => {
    const outsider = node("agent:main:subagent:outsider", 1, ROOT);
    const inside = node("agent:main:subagent:inside", 1, ROOT);
    const setup = deps({ nodes: [outsider, inside], notBelow: [outsider.key] });

    await stopSessionBranch({ sessionKey: ROOT, seen: new Set(), deps: setup.deps });

    expect(setup.stopped).toEqual([inside.key]);
    expect(setup.log.lines).toContainEqual({
      level: "warn",
      fields: { evt: BRANCH_STOP_EVENTS.unproven, session: outsider.key, root: ROOT },
    });
  });

  it("stops a coding-harness session like any other in the branch", async () => {
    const harness = node("agent:codex:acp:harness", 1, ROOT, "acp");
    const after = node("agent:main:subagent:after", 1, ROOT);
    const setup = deps({ nodes: [harness, after] });

    await stopSessionBranch({ sessionKey: ROOT, seen: new Set(), deps: setup.deps });

    expect(setup.stopped).toEqual([harness.key, after.key]);
  });

  it("one session that fails to stop does not end the sweep: it is logged, reported, and the rest are stopped", async () => {
    const broken = node("agent:main:subagent:broken", 1, ROOT);
    const after = node("agent:main:subagent:after", 1, ROOT);
    const setup = deps({ nodes: [broken, after] });
    const stopSession = setup.deps.stopSession;
    setup.deps.stopSession = async (target) => {
      if (target.key === broken.key) {
        throw new Error("database is locked");
      }
      return stopSession(target);
    };

    const result = await stopSessionBranch({ sessionKey: ROOT, seen: new Set(), deps: setup.deps });

    expect(setup.stopped).toEqual([after.key]);
    expect(result.failed).toEqual([broken.key]);
    expect(setup.log.lines.filter((line) => line.fields.evt === BRANCH_STOP_EVENTS.nodeFailed)).toEqual([
      {
        level: "warn",
        fields: {
          evt: BRANCH_STOP_EVENTS.nodeFailed,
          session: broken.key,
          root: ROOT,
          error: "Error: database is locked",
        },
      },
    ]);
  });

  it("lists again once after the sweep, so a session started while it ran is stopped too", async () => {
    const early = node("agent:main:subagent:early", 1, ROOT);
    const late = node("agent:main:subagent:late", 2, early.key);
    let reads = 0;
    const setup = deps({
      nodes: [],
      // The first read is taken before `early` is stopped; by the second it
      // had started `late`.
      listing: () => {
        reads += 1;
        return [reads === 1 ? [early] : [early, late]];
      },
    });

    await stopSessionBranch({ sessionKey: ROOT, seen: new Set(), deps: setup.deps });

    expect(setup.stopped).toEqual([early.key, late.key]);
    expect(reads).toBe(2);
  });

  // The queue lane's `queued` state (d986138fba): a session the registry's
  // walk passed over, its run ended, can have a turn waiting in a lane to start.
  it.each([
    ["a turn queued to start", "queued" as const, true],
    ["a turn running", "running" as const, true],
    ["nothing going", "done" as const, false],
  ])("stops a passed-over session with %s, and only then", async (_case, state, stopsIt) => {
    const worker = { ...node("agent:main:subagent:worker", 1, ROOT), state };
    const setup = deps({ nodes: [worker] });

    await stopSessionBranch({ sessionKey: ROOT, seen: new Set([ROOT, worker.key]), deps: setup.deps });

    expect(setup.stopped).toEqual(stopsIt ? [worker.key] : []);
  });

  it.each([
    [true, 1],
    [false, 0],
  ])("a finished session the registry's walk passed, with a turn on its way: %s", async (coming, stops) => {
    const worker: SessionTreeNode = { ...node("agent:main:subagent:worker", 1, ROOT), state: "done" };
    const setup = deps({ nodes: [worker] });
    await stopSessionBranch({
      sessionKey: ROOT,
      seen: new Set([ROOT, worker.key]),
      deps: { ...setup.deps, isTurnComing: () => coming },
    });
    expect(setup.stopped).toHaveLength(stops);
  });

  it("never stops a session twice across branches", async () => {
    const shared = node("agent:main:subagent:shared", 1, ROOT);
    const setup = deps({ nodes: [shared] });
    const seen = new Set<string>();
    const stoppedKeys = new Set<string>();
    await stopSessionBranch({ sessionKey: ROOT, seen, stopped: stoppedKeys, deps: setup.deps });
    await stopSessionBranch({ sessionKey: ROOT, seen, stopped: stoppedKeys, deps: setup.deps });
    expect(setup.stopped).toEqual([shared.key]);
  });

  it("a listing that fails still leaves the registry's cascade done, and says so", async () => {
    const setup = deps({
      nodes: [],
      registry: { [ROOT]: ["agent:main:subagent:worker"] },
      listing: () => {
        throw new Error("catalogue unavailable");
      },
    });

    const result = await stopSessionBranch({ sessionKey: ROOT, seen: new Set(), deps: setup.deps });

    expect(result.killed).toBe(1);
    expect(setup.log.lines.map((line) => line.fields.evt)).toEqual([BRANCH_STOP_EVENTS.listingFailed]);
  });

  it("reads the branch once when its sweep stopped nothing", async () => {
    const idle = node("agent:main:subagent:idle", 1, ROOT);
    let reads = 0;
    const setup = deps({
      nodes: [],
      listing: () => {
        reads += 1;
        return [[idle]];
      },
    });
    setup.deps.stopSession = async (target) => ({ killed: false, label: target.key });

    await stopSessionBranch({ sessionKey: ROOT, seen: new Set(), deps: setup.deps });

    expect(reads).toBe(1);
  });

  it("sweeps every page of the listing, not only the first", async () => {
    const first = node("agent:main:subagent:first", 1, ROOT);
    const second = node("agent:main:subagent:second", 2, first.key);
    const setup = deps({ nodes: [], listing: () => [[first], [second]] });
    await stopSessionBranch({ sessionKey: ROOT, seen: new Set(), deps: setup.deps });
    expect(setup.stopped).toEqual([first.key, second.key]);
  });
});
