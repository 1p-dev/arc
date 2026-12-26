import { expect, it, vi } from "vitest";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import { resolveSessionLane } from "../pi-embedded-runner/lanes.js";
import { noticePassedOverHarness } from "./passed-over-harness-notice.js";

const note = "This chat runs on Arc.";

it("is written before the message goes on, but does not hold it up behind a turn that already runs", async () => {
  const sessionKey = "agent:planner:chat:busy-lane";
  const written = vi.fn();
  const append = vi.fn(async () =>
    enqueueCommandInLane(resolveSessionLane(sessionKey), async () => {
      written();
      return { ok: true };
    }),
  );
  await noticePassedOverHarness({ sessionKey, note }, append);
  expect(written).toHaveBeenCalledTimes(1);

  let endTurn = () => {};
  const turn = enqueueCommandInLane(
    resolveSessionLane(sessionKey),
    () => new Promise<void>((resolve) => (endTurn = resolve)),
  );
  await noticePassedOverHarness({ sessionKey, note }, append);
  expect(written).toHaveBeenCalledTimes(1);
  endTurn();
  await turn;
  await vi.waitFor(() => expect(written).toHaveBeenCalledTimes(2));
});
