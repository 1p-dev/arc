/**
 * What the memory nudges see of one coding harness session (memory-nudge step C, Websites
 * `arc/work/memory-nudge/plan.md`): read from the ACP updates its live session hears (`live-session.ts`), the same
 * stream step B's context-fill recorder reads. Pure: no clock, no I/O; the engine (`engine.ts`) asks it at a seam.
 *
 * Nothing here names a harness. What differs between them is read from its definition: how its memory search is
 * titled (`acp.memorySearchCall`, shared with `context-fill.ts`) and how it reports a compaction
 * (`acp.capabilities.compaction.call`). A harness that declares no compaction call is read as having compacted when
 * its `used` falls to under half of its last value.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { isMemorySearchCall } from "../harness-client/context-fill.js";

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

/** Calls with no memory search after which a hunting call is worth a nudge (R1; raised from 40 to 60, Frank 2 Dec 2026). */
export const HUNT_AFTER_CALLS = 60;

/** Below this many tokens a fall in `used` is too small to read as a compaction. */
const COMPACTION_FALL_FLOOR = 20_000;

/**
 * A shell command that hunts through code: `grep`, `rg`, `find` and their kin, as the command's first word or after a
 * shell separator. A command name, never the model's words, so nothing here hangs on a language.
 */
const HUNTING_COMMAND = /(?:^|[\s;&|(`'"])(?:git\s+grep|grep|egrep|fgrep|rg|ag|ack|fd|find)(?=\s|$)/;

/**
 * Whether a new tool call hunts through code: ACP kind `search` (a harness's own search tool), or kind `execute`
 * whose title runs a hunting command (adapters title a shell call by its command).
 */
export function isHuntingCall(update: Fields): boolean {
  if (update.kind === "search") {
    return true;
  }
  return update.kind === "execute" && typeof update.title === "string" && HUNTING_COMMAND.test(update.title);
}

/** What the observer has seen, as the rules read it (`rules.ts`). */
export type HarnessNudgeView = {
  /** Tool calls started since its last memory search (or since it was first heard here). */
  callsSinceSearch: number;
  /** Every tool call started since it was first heard here: the count cool-downs and the acted check use. */
  calls: number;
  /** A hunting call came after `HUNT_AFTER_CALLS` calls with no memory search, and no search has come since. */
  hunting: boolean;
  /** The last `usage_update`'s figures, as the harness sent them. */
  used?: number;
  size?: number;
  /** Compactions seen: each one starts a new generation of its context. */
  generation: number;
};

/** One harness session's view, as its updates come. */
export class HarnessNudgeObserver {
  private callsSinceSearch = 0;
  private calls = 0;
  private hunting = false;
  private used: number | undefined;
  private size: number | undefined;
  private generation = 0;
  /** A memory search heard since `takeSearched` was last asked. */
  private searched = false;

  constructor(private readonly definition: Pick<HarnessDefinition, "acp">) {}

  /** Takes one ACP session update; anything that is neither a tool call nor usage is ignored. */
  heard(update: unknown): void {
    if (!isFields(update)) {
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      this.heardUsage(update);
      return;
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return;
    }
    if (isMemorySearchCall(this.definition, update)) {
      this.callsSinceSearch = 0;
      this.hunting = false;
      this.searched = true;
      return;
    }
    // A call starts with its `tool_call`; its `tool_call_update`s only change it.
    if (update.sessionUpdate !== "tool_call") {
      return;
    }
    const compactionTitle = this.definition.acp.capabilities?.compaction?.call?.title;
    if (compactionTitle && typeof update.title === "string" && update.title.trim() === compactionTitle) {
      this.generation += 1;
      // The fill it reported was the old generation's: adapters end the compaction call before they send the new one
      // (claude-agent-acp 0.109.0 finishes the call, then sends usage; codex-acp 1.13.1 only after the next model
      // call), so the old figure must not read as close to compacting in the new generation.
      this.used = undefined;
      return;
    }
    this.calls += 1;
    this.callsSinceSearch += 1;
    if (this.callsSinceSearch > HUNT_AFTER_CALLS && isHuntingCall(update)) {
      this.hunting = true;
    }
  }

  private heardUsage(update: Fields): void {
    const used = count(update.used);
    const size = count(update.size);
    if (used !== undefined) {
      const last = this.used;
      // A harness that reports no compaction call: a fall to under half is its context starting again.
      if (
        !this.definition.acp.capabilities?.compaction?.call &&
        last !== undefined &&
        last >= COMPACTION_FALL_FLOOR &&
        used < last / 2
      ) {
        this.generation += 1;
      }
      this.used = used;
    }
    if (size !== undefined) {
      this.size = size;
    }
  }

  /** Whether a memory search was heard since the last ask: the engine's acted check. */
  takeSearched(): boolean {
    const searched = this.searched;
    this.searched = false;
    return searched;
  }

  get view(): HarnessNudgeView {
    return {
      callsSinceSearch: this.callsSinceSearch,
      calls: this.calls,
      hunting: this.hunting,
      ...(this.used !== undefined ? { used: this.used } : {}),
      ...(this.size !== undefined ? { size: this.size } : {}),
      generation: this.generation,
    };
  }
}
