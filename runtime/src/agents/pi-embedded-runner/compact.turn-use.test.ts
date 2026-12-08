/**
 * A compaction's keys are judged by the turn it is for (T-1207): "Compact now" queues its work on lanes that drain from
 * their own context, so the turn is entered inside the lane task. A scope around the enqueue alone is lost when the lane
 * is busy; the key read inside the task still sees the caller's turn, and so do the safeguard's rotation and the
 * compaction's own key read, which read the scope.
 */
import { describe, expect, it } from "vitest";
import type { AccountUseStore } from "../auth-profiles/account-use-refusal.js";
import { accountUseRefusal } from "../auth-profiles/account-use-refusal.js";
import { effectiveTurnUseContext, runInTurnUseScope } from "../turn-use-scope.js";
import { inCompactionTurn } from "./compact.js";

const OPERATOR = { outside: false, unattended: false };
const OUTSIDER = { outside: true, unattended: false };

/** A lane already busy: queued tasks run later, from the context the lane started draining in (no turn). */
function busyLane() {
  const queue: Array<() => Promise<unknown>> = [];
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The drain loop starts here, outside any turn, as a lane's first task does.
  const drained = started.then(async () => {
    for (const task of queue) {
      await task();
    }
  });
  return {
    enqueue<T>(task: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        queue.push(() => task().then(resolve, reject));
      });
    },
    drain: async () => {
      release();
      await drained;
    },
  };
}

const store: AccountUseStore = {
  profiles: { "openai:default": { type: "api_key", provider: "openai", key: "fixture" } }, // secret-scan-ok: inert fixture
  othersUse: { "openai:default": { allowed: false, by: "operator", at: "2026-12-07T08:00:00.000Z" } },
} as unknown as AccountUseStore;

describe("a compaction's key read on a busy lane", () => {
  it("a scope around the enqueue is lost: the task reads an unknown turn, refusing the operator's account", async () => {
    const lane = busyLane();
    const seen = runInTurnUseScope(OPERATOR, () =>
      lane.enqueue(async () => accountUseRefusal(store, "openai:default", effectiveTurnUseContext(undefined))),
    );
    await lane.drain();
    expect(await seen).toBe("not_for_others");
  });

  it("the turn entered inside the task reaches the key read: the operator's Compact now is served", async () => {
    const lane = busyLane();
    const seen = lane.enqueue(
      inCompactionTurn(OPERATOR, async () =>
        accountUseRefusal(store, "openai:default", effectiveTurnUseContext(undefined)),
      ),
    );
    await lane.drain();
    expect(await seen).toBeUndefined();
  });

  it("an outsider's (or unknown) compaction is refused the account off for others", async () => {
    const lane = busyLane();
    const seen = lane.enqueue(
      inCompactionTurn(OUTSIDER, async () =>
        accountUseRefusal(store, "openai:default", effectiveTurnUseContext(undefined)),
      ),
    );
    await lane.drain();
    expect(await seen).toBe("not_for_others");
  });
});
