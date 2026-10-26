import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { noteShareRunEnded, noteShareTouched, setPresenceDepsForTests } from "./presence.js";

let sent: Array<[string, string]>;
let timers: Array<() => void>;

beforeEach(() => {
  sent = [];
  timers = [];
  setPresenceDepsForTests({
    now: () => 1,
    setTimer: (run) => {
      timers.push(run);
      return { cancel: () => {} };
    },
    send: async (shareLocalId, turn) => {
      sent.push([shareLocalId, turn]);
    },
  });
});

afterEach(() => {
  setPresenceDepsForTests(null);
});

function flush(): void {
  const pending = timers.splice(0);
  for (const run of pending) {
    run();
  }
}

describe("presence is sent per share, for turns that touched it (finding 24)", () => {
  it("sends nothing for a turn that touches no share", () => {
    noteShareRunEnded("run-1");
    flush();
    expect(sent).toEqual([]);
  });

  it("tells share X's roster running and then idle, and nobody else", () => {
    noteShareTouched({ runId: "run-1", shareLocalId: "share-x" });
    noteShareTouched({ runId: "run-1", shareLocalId: "share-x" });
    noteShareRunEnded("run-1");
    flush();
    expect(sent).toEqual([
      ["share-x", "running"],
      ["share-x", "idle"],
    ]);
  });

  it("ignores a touch outside any run", () => {
    noteShareTouched({ sessionKey: "agent:general:dashboard:none", shareLocalId: "share-y" });
    flush();
    expect(sent).toEqual([]);
  });
});
