/**
 * How full a coding harness's context is, and when it last searched memory: kept per harness session from what it
 * reports, so the memory nudges can read it (`acp/harness-nudges.ts`; Websites `arc/work/memory-nudge/plan.md`,
 * step B) and later a context gauge in its chat. Before this nothing kept a harness's `usage_update`.
 *
 * Fed from the session's listener (`live-session.ts`), the one place every update of the session passes, Arc's turns
 * and the harness's own. The adapter's `used` and `size` are taken as it sends them (Claude Code and Codex send them;
 * others may not). A memory search is a tool call titled as the harness's definition says it names Arc's
 * `context_search` (`acp.memorySearchCall`), so nothing here names a harness.
 *
 * Kept in memory as it comes and written to the session's row once per turn that ends (`harnessContextFill`), never
 * per update: a turn may send hundreds. The row's `turns` counts Arc's turns that reached the harness, which is how a
 * nudge tells a session with history from a fresh one. A row with no fill yet (a session that ran before the fill was
 * kept) is written at its first `usage_update`, and counts as having history when the session was opened from its
 * stored id. A failed write is logged; the next turn's end writes again.
 */

import type { HarnessDefinition } from "../../canon/harnesses/index.js";
import { SessionStore } from "../../config/sessions.js";
import type { HarnessContextFill, SessionEntry } from "../../config/sessions/types.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { resolveGlobalMap } from "../../shared/global-singleton.js";
import type { HarnessDriftState } from "../harness-nudge/drift.js";
import { resolveSessionStorePathForAcp } from "../runtime/session-meta.js";

const log = createSubsystemLogger("harness-client");

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

/** The fill a session's row recorded, read leniently: a row written by hand or by an older build gives none. */
export function readHarnessContextFill(entry: Pick<SessionEntry, "harnessContextFill"> | undefined) {
  const stored: unknown = entry?.harnessContextFill;
  if (!isFields(stored)) {
    return undefined;
  }
  const at = count(stored.at);
  const turns = count(stored.turns);
  if (at === undefined || turns === undefined) {
    return undefined;
  }
  const used = count(stored.used);
  const size = count(stored.size);
  const memorySearchAt = count(stored.memorySearchAt);
  const steps = count(stored.steps);
  const driftNudgeBucket = count(stored.driftNudgeBucket);
  return {
    at,
    turns,
    ...(used !== undefined ? { used } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(memorySearchAt !== undefined ? { memorySearchAt } : {}),
    ...(steps !== undefined ? { steps } : {}),
    ...(driftNudgeBucket !== undefined ? { driftNudgeBucket } : {}),
  } satisfies HarnessContextFill;
}

function rawInputRecord(raw: unknown): Fields | undefined {
  if (isFields(raw)) {
    return raw;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isFields(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether an ACP session update is the harness's call to Arc's `context_search`, by the title its definition declares
 * (`acp.memorySearchCall`); the memory nudges read the same (`acp/harness-nudge/observer.ts`).
 */
export function isMemorySearchCall(definition: Pick<HarnessDefinition, "acp">, update: unknown): boolean {
  const spec = definition.acp.memorySearchCall;
  if (!spec || !isFields(update)) {
    return false;
  }
  const call = update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update";
  if (!call || typeof update.title !== "string") {
    return false;
  }
  const trimmed = update.title.trim();
  if (trimmed === spec.title) {
    return true;
  }
  if (!spec.alternateTitles?.includes(trimmed)) {
    return false;
  }
  if (!spec.serverField) {
    return true;
  }
  const input = rawInputRecord(update.rawInput);
  return input?.[spec.serverField.field] === spec.serverField.value;
}

export type HarnessContextFillDeps = {
  now?: () => number;
  /** Writes the fill on the session's row; the row's store by default. */
  write?: (sessionKey: string, fill: HarnessContextFill) => Promise<void>;
  /** The fill the row holds when the session opens here (a restart keeps the count); the row by default. */
  read?: (sessionKey: string) => HarnessContextFill | undefined;
  /** Reads `#1265`'s `SessionEntry.searchedRepos` lazily when R2 checks an unsearched repo; the row by default. */
  readSearchedRepos?: (sessionKey: string) => readonly string[];
};

/**
 * What each open session last reported, ahead of its row, which is written only when a turn ends: an agent that asks how
 * full its context is asks during a turn. One map per process, since the tools can be a second evaluation of this module.
 */
const liveFills = resolveGlobalMap<string, { from: HarnessContextFillRecorder; fill: HarnessContextFill }>(
  Symbol.for("player-one.acp.harness-context-fill.live"),
);

/** What a harness session last reported: the open session's own, else what its row recorded. */
export function latestHarnessContextFill(
  sessionKey: string,
  entry: Pick<SessionEntry, "harnessContextFill"> | undefined,
): HarnessContextFill | undefined {
  return liveFills.get(sessionKey)?.fill ?? readHarnessContextFill(entry);
}

/** One harness session's fill, as its updates come. */
export class HarnessContextFillRecorder {
  private fill: HarnessContextFill | undefined;
  private loaded = false;
  /** The row held no fill when the session opened here, and none has been written since. */
  private unstored = false;
  /** It was opened from a stored id, so it has had a prompt before (`HarnessLiveSession.open`). */
  private resumed = false;
  /** The session closed: an update that still arrives is kept for the row and no longer answers for the key. */
  private ended = false;
  private readonly now: () => number;

  constructor(
    private readonly sessionKey: string,
    private readonly definition: Pick<HarnessDefinition, "acp">,
    private readonly deps: HarnessContextFillDeps = {},
  ) {
    this.now = deps.now ?? Date.now;
  }

  /**
   * The session was opened again from its stored id: it had a prompt before, so a row with no fill yet (a session that
   * ran before the fill was kept) counts as having history.
   */
  openedFromStoredId(): void {
    this.resumed = true;
  }

  private current(): HarnessContextFill {
    if (!this.loaded) {
      this.loaded = true;
      this.fill ??= (this.deps.read ?? readStoredFill)(this.sessionKey);
      this.unstored = this.fill === undefined;
    }
    this.fill ??= { at: this.now(), turns: this.resumed ? 1 : 0 };
    return this.fill;
  }

  private async store(fill: HarnessContextFill): Promise<void> {
    this.unstored = false;
    try {
      await (this.deps.write ?? writeStoredFill)(this.sessionKey, fill);
    } catch (error) {
      log.warn(
        `evt=harness-context-fill-not-stored session=${this.sessionKey} error=${error instanceof Error ? error.name : "unknown"}`,
      );
    }
  }

  /** Takes one ACP session update: a `usage_update`, or the call that searches memory; anything else is ignored. */
  heard(update: unknown): void {
    if (!isFields(update)) {
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      const used = count(update.used);
      const size = count(update.size);
      if (used === undefined && size === undefined) {
        return;
      }
      const fill = this.current();
      this.fill = {
        ...fill,
        at: this.now(),
        ...(used !== undefined ? { used } : {}),
        ...(size !== undefined ? { size } : {}),
      };
      if (!this.ended) {
        liveFills.set(this.sessionKey, { from: this, fill: this.fill });
      }
      // A row with no fill yet gets its first at once, not at the turn's end: a session already running when the
      // fill began to be kept is then known by its next send.
      if (this.unstored) {
        void this.store(this.fill);
      }
      return;
    }
    if (isMemorySearchCall(this.definition, update)) {
      this.fill = { ...this.current(), memorySearchAt: this.now() };
    }
  }

  /** The session closed: its row answers from here on, unless a newer session already reports under the same key. */
  closed(): void {
    this.ended = true;
    if (liveFills.get(this.sessionKey)?.from === this) {
      liveFills.delete(this.sessionKey);
    }
  }

  /** Returns the persisted drift step count and bucket for resuming across restarts. */
  readDriftState(): HarnessDriftState {
    const fill = this.current();
    return { steps: fill.steps ?? 0, bucket: fill.driftNudgeBucket ?? 0 };
  }

  /** Records updated drift step count and bucket on the fill; flushes to disk immediately when `flush` is true. */
  recordDriftState(state: HarnessDriftState, options: { flush: boolean }): void {
    const fill = this.current();
    this.fill = {
      ...fill,
      steps: state.steps,
      driftNudgeBucket: state.bucket,
    };
    if (options.flush) {
      void this.store(this.fill);
    }
  }

  /** Reads `#1265`'s server-side `SessionEntry.searchedRepos` on demand (never called on every update). */
  readSearchedRepos(): readonly string[] {
    return (this.deps.readSearchedRepos ?? readStoredSearchedRepos)(this.sessionKey);
  }

  /** One of Arc's turns ended: it counts, and the fill is written on the row. */
  async turnEnded(): Promise<void> {
    const fill = { ...this.current() };
    fill.turns += 1;
    this.fill = fill;
    await this.store(fill);
  }
}

function readStoredFill(sessionKey: string): HarnessContextFill | undefined {
  try {
    const { storePath } = resolveSessionStorePathForAcp({ sessionKey });
    return readHarnessContextFill(SessionStore.get(storePath, sessionKey));
  } catch {
    return undefined;
  }
}

function readStoredSearchedRepos(sessionKey: string): readonly string[] {
  try {
    const { storePath } = resolveSessionStorePathForAcp({ sessionKey });
    const repos = SessionStore.get(storePath, sessionKey)?.searchedRepos;
    return Array.isArray(repos) ? [...repos] : [];
  } catch {
    return [];
  }
}

/** On the row as it is, its activity untouched: a fill is no activity of the session's. */
async function writeStoredFill(sessionKey: string, fill: HarnessContextFill): Promise<void> {
  const { storePath } = resolveSessionStorePathForAcp({ sessionKey });
  await SessionStore.mutate(storePath, sessionKey, (entry) =>
    entry ? { ...entry, harnessContextFill: fill } : undefined,
  );
}
