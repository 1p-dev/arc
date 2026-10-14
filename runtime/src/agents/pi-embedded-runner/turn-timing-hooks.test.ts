// Tests for the hook-phase half of turn timing.
//
// Two properties matter and neither is the arithmetic. First, off means off:
// every entry point checks the env flag before touching anything, because this
// runs on the per-turn hot path and the cost when disabled must be one string
// test. Second, the map is bounded and self-clearing -- abandoned turns
// (provider errors, aborts) would otherwise accumulate for the life of the
// runtime process.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordLlmInput, recordLlmOutput, recordPromptBuildPhase, turnTimingEnabled } from "./turn-timing-hooks.js";

const FLAG = "PLAYER_ONE_TURN_TIMING";
let logged: string[];
let previousFlag: string | undefined;

function enable(value = "1") {
  process.env[FLAG] = value;
}
function disable() {
  delete process.env[FLAG];
}

/** A session key nothing else in the run has used: the map is process-wide. */
let seq = 0;
function freshSession(): string {
  seq += 1;
  return `agent:main:webchat:turn-${seq}`;
}

beforeEach(() => {
  previousFlag = process.env[FLAG];
  logged = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logged.push(String(line));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (previousFlag === undefined) {
    delete process.env[FLAG];
  } else {
    process.env[FLAG] = previousFlag;
  }
});

describe("turnTimingEnabled", () => {
  it("accepts the documented truthy spellings", () => {
    for (const value of ["1", "true", "TRUE", "yes", "on", " on ", "Yes"]) {
      enable(value);
      expect(turnTimingEnabled()).toBe(true);
    }
  });

  it("is off for anything else, including a plausible near-miss", () => {
    for (const value of ["0", "false", "no", "off", "", "  ", "enabled", "2"]) {
      enable(value);
      expect(turnTimingEnabled()).toBe(false);
    }
  });

  it("is off when the variable is unset", () => {
    disable();
    expect(turnTimingEnabled()).toBe(false);
  });
});

describe("when the flag is off", () => {
  it("records nothing and logs nothing", () => {
    disable();
    const session = freshSession();
    recordPromptBuildPhase("main", session, "tools", 4);
    recordPromptBuildPhase("main", session, "context", 62);
    recordLlmInput("main", session);
    recordLlmOutput("main", session);
    expect(logged).toEqual([]);
  });

  it("leaves no half-built state for a later enabled turn to report", () => {
    // A turn that starts disabled and finishes enabled must not produce a
    // breakdown line with marks that were never taken.
    const session = freshSession();
    disable();
    recordPromptBuildPhase("main", session, "tools", 4);
    recordPromptBuildPhase("main", session, "context", 62);
    enable();
    recordLlmInput("main", session);
    expect(logged).toEqual([]);
  });
});

describe("the prompt-build breakdown line", () => {
  beforeEach(() => enable());

  it("reports both phases and the gap to the provider request", () => {
    const session = freshSession();
    recordPromptBuildPhase("main", session, "tools", 4);
    recordPromptBuildPhase("main", session, "context", 62);
    recordLlmInput("main", session);

    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("[turn-timing]");
    expect(logged[0]).toContain("agent=main");
    expect(logged[0]).toContain("tools-phase=4ms");
    expect(logged[0]).toContain("context-phase=62ms");
    expect(logged[0]).toContain("hook-end->llm_input=");
  });

  it("shortens a long session key to its tail, which is the identifying half", () => {
    const session = `agent:main:telegram:${"x".repeat(80)}-tail`;
    recordPromptBuildPhase("main", session, "context", 1);
    recordLlmInput("main", session);
    expect(logged[0]).toContain("session=…");
    expect(logged[0]).toContain("tail");
    expect(logged[0]).not.toContain("x".repeat(40));
  });

  it("leaves a short session key intact", () => {
    const session = "agent:m:aa:1";
    recordPromptBuildPhase("m", session, "context", 1);
    recordLlmInput("m", session);
    expect(logged[0]).toContain(`session=${session}`);
    expect(logged[0]).not.toContain("…");
  });

  it("anchors on the context phase when no tools phase ran", () => {
    // The tools filter can return nothing, so the context phase has to be able
    // to start the turn, or the total would be missing for those turns.
    const session = freshSession();
    recordPromptBuildPhase("main", session, "context", 30);
    recordLlmInput("main", session);
    expect(logged[0]).toContain("tools-phase=-ms");
    expect(logged[0]).toContain("context-phase=30ms");

    recordLlmOutput("main", session);
    expect(logged[1]).toContain("total=");
  });

  it("says nothing at llm_input for a continuation call with no prompt build", () => {
    // Tool-call loops re-enter the provider without rebuilding the prompt;
    // those calls report only their round-trip, at llm_output.
    const session = freshSession();
    recordLlmInput("main", session);
    expect(logged).toEqual([]);
  });
});

describe("the provider line", () => {
  beforeEach(() => enable());

  it("reports the round trip and the turn total", () => {
    const session = freshSession();
    recordPromptBuildPhase("main", session, "tools", 4);
    recordLlmInput("main", session);
    logged.length = 0;
    recordLlmOutput("main", session);

    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("provider=");
    expect(logged[0]).toContain("total=");
  });

  it("says nothing when no request was ever marked", () => {
    recordLlmOutput("main", freshSession());
    expect(logged).toEqual([]);
  });

  it("clears the turn so a continuation call cannot re-report a stale total", () => {
    const session = freshSession();
    recordPromptBuildPhase("main", session, "tools", 4);
    recordLlmInput("main", session);
    recordLlmOutput("main", session);
    logged.length = 0;

    // Second provider round-trip in the same run: it has an llm_input of its
    // own, but the turn anchor is gone, so it reports provider time only.
    recordLlmInput("main", session);
    recordLlmOutput("main", session);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("provider=");
    expect(logged[0]).not.toContain("total=");
  });
});

describe("keying", () => {
  beforeEach(() => enable());

  it("keeps two agents on one session key apart", () => {
    const session = freshSession();
    recordPromptBuildPhase("main", session, "context", 10);
    recordPromptBuildPhase("jake", session, "context", 20);
    recordLlmInput("main", session);
    recordLlmInput("jake", session);
    expect(logged[0]).toContain("context-phase=10ms");
    expect(logged[1]).toContain("context-phase=20ms");
  });

  it("treats a null session key as its own bucket rather than throwing", () => {
    recordPromptBuildPhase("main", null, "context", 5);
    recordLlmInput("main", null);
    expect(logged[0]).toContain("session=");
    expect(logged[0]).toContain("context-phase=5ms");
  });

  it("bounds the map, so abandoned turns cannot accumulate", () => {
    // 200 entries is the cap. Start one turn, abandon 200 more, and the first
    // must have been evicted: its llm_output reports nothing.
    const abandoned = freshSession();
    recordPromptBuildPhase("main", abandoned, "tools", 1);
    recordLlmInput("main", abandoned);
    for (let i = 0; i < 200; i++) {
      recordPromptBuildPhase("main", freshSession(), "tools", 1);
    }
    logged.length = 0;
    recordLlmOutput("main", abandoned);
    expect(logged).toEqual([]);
  });
});
