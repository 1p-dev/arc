/**
 * A coding harness's background work, ended by a gateway restart while the harness was between turns, told to it.
 *
 * A restart ends every harness's process tree with the gateway (`docs/technical/subsystems/coding-harness.md`, step
 * 9), and with it whatever the harness had left running after a step returned: Claude Code's background commands and
 * monitors, which report back as a turn the harness starts itself. A turn the restart cut is resumed at boot with a
 * restart notice; a harness that was between turns has no turn to resume, so nothing told it, and it slept on while
 * the run it was waiting for finished unheard (24 Nov 2026: a cmt run ended at 22:14 Malta, 11 minutes after a deploy
 * of mai killed the worker's four watchers, and the worker heard nothing for 90 minutes).
 *
 * So the gateway records, as it stops, each harness session it held open and whether a turn was running
 * (`recordHarnessSessionsAtStop`), and at boot tells each one that was between turns, once, which background steps it
 * had started since its last prompted turn (`tellHarnessesOfLostWork`): a typed `harness-work-lost` turn, through
 * the durable input queue, with the harness's tools, so it checks on what it was waiting for and starts it again.
 * Which steps leave work running is the harness definition's (`acp.backgroundWork`); a harness without one, or with
 * no such step, is told nothing. The steps come from Arc's own transcript, not the harness's machine, so this works
 * for a harness on a paired computer too, whose processes the gateway cannot see. A step may have finished before the
 * restart, which the transcript cannot say: the notice says "may".
 */

import fs from "node:fs";
import path from "node:path";
import type { DeliverSessionInputParams } from "../agents/session-input/types.js";
import { harnessDefinitionOf } from "../canon/harnesses/index.js";
import { playerOneStatePath } from "../canon/paths.js";

export const HARNESS_WORK_LOST_TYPE = "harness-work-lost" as const;

/** A harness session the stopping gateway held open: its harness, and whether one of Arc's turns ran on it. */
export type StoppedHarnessSession = { sessionKey: string; harness: string; inTurn: boolean };

type StopRecord = { stoppedAt: number; sessions: StoppedHarnessSession[] };

/** How far back a background step counts, whatever the transcript says: a restart a day later tells nothing. */
const LOOKBACK_MS = 6 * 60 * 60_000;
/** How much of a transcript's end is read, as the input queue's delivery proof reads it (`session-input/gateway.ts`). */
const TAIL_BYTES = 1024 * 1024;
const MAX_STEPS = 10;
const MAX_LABEL = 200;

export function harnessStopRecordPath(): string {
  return playerOneStatePath("harness", "stopped-sessions.json");
}

/** Written as the gateway stops (`ArcHarnessRuntime.stop`), synchronously, since nothing deferred runs after it. */
export function recordHarnessSessionsAtStop(
  sessions: readonly StoppedHarnessSession[],
  deps: { file?: string; now?: () => number } = {},
): void {
  if (sessions.length === 0) {
    return;
  }
  const file = deps.file ?? harnessStopRecordPath();
  const record: StopRecord = { stoppedAt: (deps.now ?? Date.now)(), sessions: [...sessions] };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
}

/** Read once at boot and removed, so a second boot tells nothing twice. Undefined when none was written. */
function takeStopRecord(file: string): StopRecord | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  fs.rmSync(file, { force: true });
  try {
    const parsed = JSON.parse(raw) as Partial<StopRecord>;
    if (typeof parsed.stoppedAt !== "number" || !Array.isArray(parsed.sessions)) {
      return undefined;
    }
    const sessions = parsed.sessions.filter(
      (entry): entry is StoppedHarnessSession =>
        typeof entry?.sessionKey === "string" && typeof entry.harness === "string" && typeof entry.inTurn === "boolean",
    );
    return { stoppedAt: parsed.stoppedAt, sessions };
  } catch {
    return undefined;
  }
}

type TranscriptRow = { type?: string; timestamp?: string; message?: Record<string, unknown> };

function isPromptedTurnStart(message: Record<string, unknown>): boolean {
  if (message.role !== "user") {
    return false;
  }
  const kind = (message.provenance as { kind?: unknown } | undefined)?.kind;
  // A turn the harness starts itself is led by Arc's own entry; any other user row is a prompt.
  return kind !== "internal_system";
}

function stepLabel(input: Record<string, unknown> | undefined, raw: string): string {
  const fields = [input?.command, input?.description].filter((value): value is string => typeof value === "string");
  const label = (fields[0] ?? raw).replace(/\s+/g, " ").trim();
  return label.length > MAX_LABEL ? `${label.slice(0, MAX_LABEL - 1)}…` : label;
}

/**
 * Pure. The background steps a harness started since its last prompted turn began (and within the lookback), oldest
 * first, as labels: each step's command, or its description, from the row Arc's transcript holds for it.
 */
export function backgroundStepsSinceLastPrompt(params: {
  rows: readonly TranscriptRow[];
  backgroundWork: { inputFlag?: string; titles?: readonly string[] };
  before: number;
}): string[] {
  const { rows, backgroundWork } = params;
  let start = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const message = rows[index]?.message;
    if (rows[index]?.type === "message" && message && isPromptedTurnStart(message)) {
      start = index;
      break;
    }
  }
  const steps: string[] = [];
  for (const row of rows.slice(start)) {
    const at = Date.parse(row.timestamp ?? "");
    if (row.type !== "message" || row.message?.role !== "assistant" || !(at > params.before - LOOKBACK_MS)) {
      continue;
    }
    const content = Array.isArray(row.message.content) ? (row.message.content as Array<Record<string, unknown>>) : [];
    for (const part of content) {
      if (part.type !== "toolCall") {
        continue;
      }
      const args = (part.arguments ?? {}) as { title?: unknown; input?: unknown };
      const raw = typeof args.input === "string" ? args.input : "";
      let input: Record<string, unknown> | undefined;
      try {
        input = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        input = undefined;
      }
      const flagged = backgroundWork.inputFlag !== undefined && input?.[backgroundWork.inputFlag] === true;
      const titled = typeof args.title === "string" && (backgroundWork.titles ?? []).includes(args.title);
      if (flagged || titled) {
        steps.push(stepLabel(input, raw));
      }
    }
  }
  return steps.slice(-MAX_STEPS);
}

/** Pure. The turn that tells a harness its background work ended with the restart. */
export function harnessWorkLostDelivery(params: {
  sessionKey: string;
  stoppedAt: number;
  steps: readonly string[];
}): DeliverSessionInputParams {
  const at = new Date(params.stoppedAt).toISOString();
  const list = params.steps.map((step, index) => `${index + 1}. ${step}`).join("\n");
  const text =
    `The gateway restarted at ${at}, while you were between turns. A restart ends your harness's processes, so the ` +
    `background work you had started ended with it, and nothing will report it. These steps of yours may still have ` +
    `been running:\n${list}\n` +
    "If you were waiting on one, check its result where it runs (a runner's log on the NAS, for example) and start " +
    "again what still needs to run. For a run on another machine, mint a run_notice URL so its result reaches you " +
    "even across a restart.";
  return {
    sessionKey: params.sessionKey,
    idempotencyKey: `${HARNESS_WORK_LOST_TYPE}:${params.stoppedAt}:${params.sessionKey}`,
    input: {
      kind: "system",
      type: HARNESS_WORK_LOST_TYPE,
      text,
      data: {
        stoppedAt: params.stoppedAt,
        steps: [...params.steps],
        uiMessage: `Restart ended ${params.steps.length} background step${params.steps.length === 1 ? "" : "s"}`,
      },
    },
  };
}

function readTail(file: string): TranscriptRow[] {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    // A read that starts mid-file starts mid-line.
    const whole = size > length ? lines.slice(1) : lines;
    return whole.flatMap((line) => {
      try {
        return line.trim() ? [JSON.parse(line) as TranscriptRow] : [];
      } catch {
        return [];
      }
    });
  } finally {
    fs.closeSync(fd);
  }
}

export type HarnessWorkLostDeps = {
  deliver: (params: DeliverSessionInputParams) => Promise<unknown>;
  /** The session's transcript file, or undefined when it has none. */
  transcriptOf: (sessionKey: string) => string | undefined;
  log: { info: (message: string) => void; warn: (message: string) => void };
  file?: string;
  readRows?: (file: string) => TranscriptRow[];
};

/** At boot, after the input queue has started: each harness that was between turns is told what the restart ended. */
export async function tellHarnessesOfLostWork(deps: HarnessWorkLostDeps): Promise<number> {
  const record = takeStopRecord(deps.file ?? harnessStopRecordPath());
  if (!record) {
    return 0;
  }
  let told = 0;
  for (const session of record.sessions) {
    // A cut turn is resumed with a restart notice of its own (`gateway/active-runs.ts`).
    if (session.inTurn) {
      continue;
    }
    const backgroundWork = harnessDefinitionOf(session.harness)?.acp.backgroundWork;
    if (!backgroundWork) {
      continue;
    }
    try {
      const transcript = deps.transcriptOf(session.sessionKey);
      if (!transcript) {
        continue;
      }
      const steps = backgroundStepsSinceLastPrompt({
        rows: (deps.readRows ?? readTail)(transcript),
        backgroundWork,
        before: record.stoppedAt,
      });
      if (steps.length === 0) {
        continue;
      }
      await deps.deliver(
        harnessWorkLostDelivery({ sessionKey: session.sessionKey, stoppedAt: record.stoppedAt, steps }),
      );
      told += 1;
      deps.log.info(`evt=harness-work-lost session=${session.sessionKey} steps=${steps.length}`);
    } catch (error) {
      deps.log.warn(
        `evt=harness-work-lost-failed session=${session.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }
  return told;
}
