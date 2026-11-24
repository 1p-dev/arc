import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessSystemEntryRefusal } from "../acp/harness-system-notice.js";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import {
  backgroundStepsSinceLastPrompt,
  HARNESS_WORK_LOST_TYPE,
  harnessWorkLostDelivery,
  recordHarnessSessionsAtStop,
  tellHarnessesOfLostWork,
} from "./harness-work-lost.js";

const CLAUDE_BACKGROUND = { inputFlag: "run_in_background", titles: ["Monitor"] } as const;
const STOPPED_AT = Date.parse("2026-11-24T21:03:23Z");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-work-lost-"));
  dirs.push(dir);
  return dir;
}

function at(minutesBefore: number): string {
  return new Date(STOPPED_AT - minutesBefore * 60_000).toISOString();
}

function user(minutesBefore: number, kind: string, text: string) {
  return {
    type: "message",
    timestamp: at(minutesBefore),
    message: { role: "user", content: text, provenance: { kind } },
  };
}

function step(minutesBefore: number, title: string, input: Record<string, unknown>) {
  return {
    type: "message",
    timestamp: at(minutesBefore),
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          name: "harness_execute",
          arguments: { title, kind: "execute", input: JSON.stringify(input) },
        },
      ],
    },
  };
}

// The worker's turn on 24 Nov 2026: a teammate's message, then a full run started and watched in the background.
const WORKER_ROWS = [
  step(70, "Terminal", { command: "sleep 600 # before the last prompt", run_in_background: true }),
  user(10, "inter_session", "From your manager: run the full checks."),
  step(9, "Terminal", { command: "ssh nas 'start the full run'" }),
  step(8, "Terminal", { command: "until ssh nas 'grep -q exit run.log'; do sleep 30; done", run_in_background: true }),
  step(7, "Monitor", { description: "cmt full run result", command: "until done; do sleep 30; done" }),
  user(4, "internal_system", "[system] Claude Code started this turn on its own: a background task of its own ended."),
];

describe("which background steps a restart ended", () => {
  it("names the background commands and monitors started since the last prompted turn, not foreground steps", () => {
    expect(
      backgroundStepsSinceLastPrompt({ rows: WORKER_ROWS, backgroundWork: CLAUDE_BACKGROUND, before: STOPPED_AT }),
    ).toEqual(["until ssh nas 'grep -q exit run.log'; do sleep 30; done", "until done; do sleep 30; done"]);
  });

  it("counts a turn the harness started itself as part of the turn before it, not as a new prompt", () => {
    const rows = [...WORKER_ROWS, step(2, "Monitor", { description: "a later watch" })];
    expect(
      backgroundStepsSinceLastPrompt({ rows, backgroundWork: CLAUDE_BACKGROUND, before: STOPPED_AT }),
    ).toHaveLength(3);
  });

  it("names nothing older than the lookback, and nothing for a harness whose definition names no background work", () => {
    const old = [user(800, "external_user", "go"), step(700, "Monitor", { description: "long ago" })];
    expect(
      backgroundStepsSinceLastPrompt({ rows: old, backgroundWork: CLAUDE_BACKGROUND, before: STOPPED_AT }),
    ).toEqual([]);
    expect(backgroundStepsSinceLastPrompt({ rows: WORKER_ROWS, backgroundWork: {}, before: STOPPED_AT })).toEqual([]);
  });
});

describe("the notice a harness between turns is given", () => {
  it("is a typed harness-work-lost turn naming each step, keyed to the restart and the session", () => {
    const delivery = harnessWorkLostDelivery({
      sessionKey: "agent:arc-coder:acp:w",
      stoppedAt: STOPPED_AT,
      steps: ["a", "b"],
    });
    expect(delivery.idempotencyKey).toBe(`harness-work-lost:${STOPPED_AT}:agent:arc-coder:acp:w`);
    expect(delivery.input).toMatchObject({ kind: "system", type: HARNESS_WORK_LOST_TYPE, data: { steps: ["a", "b"] } });
    const text = delivery.input.kind === "system" ? delivery.input.text : "";
    expect(text).toContain("1. a\n2. b");
    expect(text).toContain("run_notice");
  });

  it("is an entry a coding harness takes, with its tools", () => {
    expect(harnessSystemEntryRefusal([{ type: HARNESS_WORK_LOST_TYPE }])).toBeUndefined();
  });
});

describe("telling harnesses at boot", () => {
  function setup(sessions: Array<{ sessionKey: string; harness: string; inTurn: boolean }>) {
    const dir = tempDir();
    const file = path.join(dir, "harness", "stopped-sessions.json");
    recordHarnessSessionsAtStop(sessions, { file, now: () => STOPPED_AT });
    const delivered: DeliverSessionInputParams[] = [];
    const log = { info: vi.fn(), warn: vi.fn() };
    const deps = {
      file,
      log,
      deliver: async (params: DeliverSessionInputParams) => {
        delivered.push(params);
      },
      transcriptOf: (sessionKey: string) => `/transcripts/${sessionKey}`,
      readRows: () => WORKER_ROWS,
    };
    return { file, delivered, log, deps };
  }

  it("tells an idle harness once, and a second boot tells nothing", async () => {
    const { file, delivered, deps } = setup([
      { sessionKey: "agent:arc-coder:acp:w", harness: "claude", inTurn: false },
    ]);
    expect(await tellHarnessesOfLostWork(deps)).toBe(1);
    expect(delivered.map((entry) => entry.sessionKey)).toEqual(["agent:arc-coder:acp:w"]);
    expect(fs.existsSync(file)).toBe(false);
    expect(await tellHarnessesOfLostWork(deps)).toBe(0);
    expect(delivered).toHaveLength(1);
  });

  it("leaves a cut turn to its own resume, and tells nothing to a harness with no background work defined", async () => {
    const { delivered, deps } = setup([
      { sessionKey: "agent:arc-coder:acp:busy", harness: "claude", inTurn: true },
      { sessionKey: "agent:x:acp:other", harness: "opencode", inTurn: false },
    ]);
    expect(await tellHarnessesOfLostWork(deps)).toBe(0);
    expect(delivered).toEqual([]);
  });

  it("keeps telling the others when one delivery fails, and logs it without the notice's text", async () => {
    const { delivered, log, deps } = setup([
      { sessionKey: "agent:arc-coder:acp:gone", harness: "claude", inTurn: false },
      { sessionKey: "agent:arc-coder:acp:w", harness: "claude", inTurn: false },
    ]);
    const told = await tellHarnessesOfLostWork({
      ...deps,
      deliver: async (params) => {
        if (params.sessionKey.endsWith("gone")) {
          throw new Error("target chat does not exist");
        }
        delivered.push(params);
      },
    });
    expect(told).toBe(1);
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("evt=harness-work-lost-failed"));
    expect(String(log.warn.mock.calls[0]?.[0])).not.toContain("sleep");
  });

  it("writes no record for a gateway that held no harness session", () => {
    const dir = tempDir();
    const file = path.join(dir, "harness", "stopped-sessions.json");
    recordHarnessSessionsAtStop([], { file });
    expect(fs.existsSync(file)).toBe(false);
  });
});
