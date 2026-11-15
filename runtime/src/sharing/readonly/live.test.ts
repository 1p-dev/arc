/**
 * Live: a turn ending in the chat takes its Live copies again, no sooner than
 * the interval allows, a burst of turn ends being one refresh, and never a
 * copy that is not Live.
 */

import { describe, expect, it } from "vitest";
import { createReadonlyLiveRefresher } from "./live.js";

function harness(live: Record<string, string[]>) {
  let clock = 1_000_000;
  const timers: Array<{ at: number; run: () => void; cleared: boolean }> = [];
  const refreshed: string[] = [];
  const refresher = createReadonlyLiveRefresher({
    now: () => clock,
    setTimer: (run, ms) => {
      const timer = { at: clock + ms, run, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as { cleared: boolean }).cleared = true;
    },
    listLive: (sessionKey) => (live[sessionKey] ?? []).map((localId) => ({ localId })),
    refresh: async (localId) => {
      refreshed.push(localId);
    },
    intervalMs: 15_000,
  });
  const advance = (ms: number) => {
    clock += ms;
    for (const timer of timers.filter((t) => !t.cleared && t.at <= clock)) {
      timer.cleared = true;
      timer.run();
    }
  };
  return { refresher, refreshed, advance };
}

describe("a Live copy follows its chat", () => {
  it("is taken again shortly after a turn ends", () => {
    const { refresher, refreshed, advance } = harness({ "agent:mai:main": ["copy-1"] });
    refresher.noteTurnEnded("agent:mai:main");
    advance(1_000);
    expect(refreshed).toEqual([]);
    advance(600);
    expect(refreshed).toEqual(["copy-1"]);
  });

  it("is taken again at most once every fifteen seconds, a burst of turn ends being one refresh", () => {
    const { refresher, refreshed, advance } = harness({ "agent:mai:main": ["copy-1"] });
    refresher.noteTurnEnded("agent:mai:main");
    advance(2_000);
    expect(refreshed).toEqual(["copy-1"]);
    for (let turn = 0; turn < 5; turn += 1) {
      refresher.noteTurnEnded("agent:mai:main");
      advance(1_000);
    }
    expect(refreshed).toEqual(["copy-1"]);
    advance(10_000);
    expect(refreshed).toEqual(["copy-1", "copy-1"]);
    advance(60_000);
    expect(refreshed).toEqual(["copy-1", "copy-1"]);
  });

  it("leaves every copy that is not Live, and every other chat, alone", () => {
    const { refresher, refreshed, advance } = harness({ "agent:mai:main": [], "agent:mai:other": ["copy-2"] });
    refresher.noteTurnEnded("agent:mai:main");
    advance(30_000);
    expect(refreshed).toEqual([]);
  });

  it("stops with its gateway, refreshing nothing more", () => {
    const { refresher, refreshed, advance } = harness({ "agent:mai:main": ["copy-1"] });
    refresher.noteTurnEnded("agent:mai:main");
    refresher.stop();
    advance(30_000);
    expect(refreshed).toEqual([]);
  });
});
