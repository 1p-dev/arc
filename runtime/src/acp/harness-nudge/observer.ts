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
import {
  extractKnownReposFromSearchCall,
  extractSearchedReposFromSearchCall,
  extractTouchedReposFromUpdate,
  isActualMemorySearchAction,
  KnownRepoIndex,
  normalizeSearchedRepo,
  repoKey,
  repoMatchesSearched,
  resolveTouchedRepo,
  type NormalizedRepo,
  type TouchedRepo,
} from "./repo-signals.js";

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
/** Cap per-session repo sets so memory stays bounded even in long-lived sessions. */
const MAX_TRACKED_SEARCHED_REPOS = 64;
const MAX_TRACKED_UNSEARCHED_REPOS = 32;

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

/** What the observer has seen, as the rules read it (`rules.ts`, `drift.ts`). */
export type HarnessNudgeView = {
  /** Tool calls started since its last memory search (or since it was first heard here). */
  callsSinceSearch: number;
  /** Every non-memory-search tool call started since it was first heard here: the count cool-downs and acted checks use. */
  calls: number;
  /**
   * Separate assistant step count for the periodic drift check (`drift.ts`): every non-compaction tool call
   * (including memory searches) plus each contiguous non-whitespace reply segment, cumulative across the session.
   */
  steps: number;
  /** A hunting call came after `HUNT_AFTER_CALLS` calls with no memory search, and no search has come since. */
  hunting: boolean;
  /** The last `usage_update`'s figures, as the harness sent them. */
  used?: number;
  size?: number;
  /** Compactions seen: each one starts a new generation of its context. */
  generation: number;
  /** Whether a real memory search (not `named_sources`/`read`) was heard in the current generation. */
  searchedInGeneration?: boolean;
  /** Repositories touched by git/gh calls in the current generation that have not been searched yet (R2). */
  unsearchedRepos?: readonly TouchedRepo[];
  /** Bare repo names among `unsearchedRepos` known to be ambiguous across multiple owners (never matched to an owner/repo). */
  ambiguousBareRepos?: readonly string[];
  /**
   * Connected repository memory spaces when the seam's connected-spaces read succeeded; omitted when unavailable or
   * failed so R2 falls back to search-first wording instead of R2b.
   */
  connectedRepos?: readonly NormalizedRepo[];
};

/** Whether an `agent_message_chunk` update carries non-whitespace text. */
function hasNonEmptyReplyText(update: Fields): boolean {
  const content = update.content;
  if (!isFields(content) || (content.type !== undefined && content.type !== "text")) {
    return false;
  }
  return typeof content.text === "string" && content.text.trim().length > 0;
}

function isRepoTouchKind(kind: unknown): boolean {
  return kind === "execute" || kind === "read" || kind === "edit" || kind === "search";
}

function rawInputSignature(raw: unknown): string {
  if (typeof raw === "string") {
    return raw;
  }
  if (!isFields(raw)) {
    return "";
  }
  for (const key of [
    "command",
    "CommandLine",
    "file_path",
    "Path",
    "path",
    "TargetFile",
    "SearchPath",
    "DirectoryPath",
  ]) {
    const val = raw[key];
    if (typeof val === "string") {
      return val;
    }
  }
  return "";
}

/** One harness session's view, as its updates come. */
export class HarnessNudgeObserver {
  private callsSinceSearch = 0;
  private calls = 0;
  private steps = 0;
  /** Whether the current assistant reply segment has already been counted as one step. */
  private inReply = false;
  private hunting = false;
  private used: number | undefined;
  private size: number | undefined;
  private generation = 0;
  /** A memory search heard since `takeSearched` was last asked. */
  private searched = false;
  /** Whether a real memory search was heard in the current generation (cleared at compaction). */
  private searchedInGeneration = false;
  /** Last execute tool call id + command fields so repeated `tool_call_update` frames skip re-parsing. */
  private lastExecuteId: string | undefined;
  private lastExecuteTitle: string | undefined;
  private lastExecuteRaw: string | undefined;
  /** Repositories searched in the current generation (cleared at compaction). */
  private readonly searchedRepos = new Map<string, NormalizedRepo>();
  /** Repositories touched by git/gh calls in the current generation without a prior search (cleared at compaction). */
  private readonly unsearchedRepos = new Map<string, TouchedRepo>();
  /**
   * Bounded, identity-only map from bare repo names to unambiguous `owner/repo` identities.
   * Survives compaction (never marks a repo searched) so post-compaction bare paths still name `owner/repo`.
   */
  private readonly knownRepos = new KnownRepoIndex();

  constructor(private readonly definition: Pick<HarnessDefinition, "acp">) {}

  /** Restores persisted assistant steps on resume or restart without recounting the transcript. */
  hydrateSteps(steps: number): void {
    const valid = count(steps);
    if (valid !== undefined && valid > this.steps) {
      this.steps = valid;
    }
  }

  /** Ends any open assistant reply segment so the next turn's reply counts as a new step. */
  turnEnded(): void {
    this.inReply = false;
  }

  /** Takes one ACP session update; updates tool calls, assistant reply segments, and usage. */
  heard(update: unknown): void {
    if (!isFields(update)) {
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      this.heardUsage(update);
      return;
    }
    if (update.sessionUpdate === "agent_message_chunk") {
      if (!this.inReply && hasNonEmptyReplyText(update)) {
        this.inReply = true;
        this.steps += 1;
      }
      return;
    }
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return;
    }
    if (isMemorySearchCall(this.definition, update)) {
      this.callsSinceSearch = 0;
      this.hunting = false;
      this.searched = true;
      if (isActualMemorySearchAction(update)) {
        this.searchedInGeneration = true;
      }
      for (const known of extractKnownReposFromSearchCall(update)) {
        this.knownRepos.add(known);
      }
      const searchedRepos = extractSearchedReposFromSearchCall(update);
      if (searchedRepos.length > 0) {
        this.recordSearchedRepos(searchedRepos);
      }
      if (update.sessionUpdate === "tool_call") {
        this.inReply = false;
        this.steps += 1;
      }
      return;
    }
    // A call starts with its `tool_call`; its `tool_call_update`s only change it (e.g. streamed command/path `rawInput`).
    if (update.sessionUpdate !== "tool_call") {
      if (isRepoTouchKind(update.kind) || update.rawInput !== undefined || Array.isArray(update.locations)) {
        this.recordTouchedRepos(update);
      }
      return;
    }
    const compactionTitle = this.definition.acp.capabilities?.compaction?.call?.title;
    if (compactionTitle && typeof update.title === "string" && update.title.trim() === compactionTitle) {
      this.bumpGeneration();
      // The fill it reported was the old generation's: adapters end the compaction call before they send the new one
      // (claude-agent-acp 0.109.0 finishes the call, then sends usage; codex-acp 1.13.1 only after the next model
      // call), so the old figure must not read as close to compacting in the new generation.
      this.used = undefined;
      return;
    }
    this.inReply = false;
    this.steps += 1;
    this.calls += 1;
    this.callsSinceSearch += 1;
    if (this.callsSinceSearch > HUNT_AFTER_CALLS && isHuntingCall(update)) {
      this.hunting = true;
    }
    if (isRepoTouchKind(update.kind)) {
      this.recordTouchedRepos(update);
    }
  }

  private bumpGeneration(): void {
    this.generation += 1;
    this.searchedInGeneration = false;
    this.searchedRepos.clear();
    this.unsearchedRepos.clear();
    // `knownRepos` stays intact across compactions: it holds identity only, never search state.
  }

  private recordSearchedRepos(repos: readonly NormalizedRepo[]): void {
    for (const repo of repos) {
      const key = repoKey(repo);
      if (!this.searchedRepos.has(key) && this.searchedRepos.size < MAX_TRACKED_SEARCHED_REPOS) {
        this.searchedRepos.set(key, repo);
      }
    }
    if (this.unsearchedRepos.size > 0) {
      for (const [key, touched] of this.unsearchedRepos) {
        if (repoMatchesSearched(touched, this.searchedRepos.values(), this.knownRepos)) {
          this.unsearchedRepos.delete(key);
        }
      }
    }
  }

  private recordTouchedRepos(update: Fields): void {
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (id) {
      const title = typeof update.title === "string" ? update.title : "";
      const rawSig = rawInputSignature(update.rawInput);
      const locSig = Array.isArray(update.locations) ? String(update.locations.length) : "";
      const sig = locSig ? `${rawSig}\0${locSig}` : rawSig;
      if (
        update.sessionUpdate === "tool_call_update" &&
        id === this.lastExecuteId &&
        title === this.lastExecuteTitle &&
        sig === this.lastExecuteRaw
      ) {
        return;
      }
      this.lastExecuteId = id;
      this.lastExecuteTitle = title;
      this.lastExecuteRaw = sig;
    }
    const touched = extractTouchedReposFromUpdate(update);
    if (touched.length === 0) {
      return;
    }
    for (const repo of touched) {
      if (repo.full) {
        this.knownRepos.add({ full: repo.full, bare: repo.bare, display: repo.display });
      }
      if (repoMatchesSearched(repo, this.searchedRepos.values(), this.knownRepos)) {
        continue;
      }
      const key = repoKey(repo);
      if (!this.unsearchedRepos.has(key) && this.unsearchedRepos.size < MAX_TRACKED_UNSEARCHED_REPOS) {
        this.unsearchedRepos.set(key, repo);
      }
    }
  }

  /**
   * Absorbs server-side searched repository names (from `#1265`'s `SessionEntry.searchedRepos` fallback) into the
   * current generation's searched set (and identity-only `knownRepos`) and clears any now-covered unsearched repos.
   */
  absorbSearchedRepos(rawRepos: readonly string[]): void {
    this.knownRepos.addManyRaw(rawRepos);
    const normalized: NormalizedRepo[] = [];
    for (const raw of rawRepos) {
      const parsed = normalizeSearchedRepo(raw);
      if (parsed) {
        normalized.push(parsed);
      }
    }
    if (normalized.length > 0) {
      this.recordSearchedRepos(normalized);
    }
  }

  /**
   * Absorbs identity-only `owner/repo` names (from connected repository memory spaces or prior session records) so
   * bare path names resolve unambiguously to `owner/repo`. Never marks any repository as searched.
   */
  absorbKnownRepos(rawRepos: readonly string[]): void {
    this.knownRepos.addManyRaw(rawRepos);
    if (this.unsearchedRepos.size > 0 && this.searchedRepos.size > 0) {
      for (const [key, touched] of this.unsearchedRepos) {
        if (repoMatchesSearched(touched, this.searchedRepos.values(), this.knownRepos)) {
          this.unsearchedRepos.delete(key);
        }
      }
    }
  }

  /** Whether any pending unsearched repo originated from a bare path (no explicit owner in the command). */
  hasRawBareUnsearchedRepos(): boolean {
    for (const repo of this.unsearchedRepos.values()) {
      if (!repo.full) {
        return true;
      }
    }
    return false;
  }

  /** Whether any pending unsearched repo is still unresolved bare (not resolved to `owner/repo` and not ambiguous). */
  hasUnresolvedBareUnsearchedRepos(): boolean {
    for (const repo of this.projectedUnsearchedRepos().repos) {
      if (!repo.full && !this.knownRepos.isAmbiguous(repo.bare)) {
        return true;
      }
    }
    return false;
  }

  private projectedUnsearchedRepos(): { repos: TouchedRepo[]; ambiguousBare: string[] } {
    if (this.unsearchedRepos.size === 0) {
      return { repos: [], ambiguousBare: [] };
    }
    const repos: TouchedRepo[] = [];
    const seen = new Set<string>();
    const ambiguous = new Set<string>();
    for (const raw of this.unsearchedRepos.values()) {
      const resolved = resolveTouchedRepo(raw, this.knownRepos);
      if (repoMatchesSearched(resolved, this.searchedRepos.values(), this.knownRepos)) {
        continue;
      }
      const key = repoKey(resolved);
      if (!seen.has(key)) {
        seen.add(key);
        repos.push(resolved);
      }
      if (this.knownRepos.isAmbiguous(resolved.bare)) {
        ambiguous.add(resolved.bare);
      }
    }
    return { repos, ambiguousBare: [...ambiguous] };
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
        this.bumpGeneration();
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
    const projected = this.projectedUnsearchedRepos();
    return {
      callsSinceSearch: this.callsSinceSearch,
      calls: this.calls,
      steps: this.steps,
      hunting: this.hunting,
      ...(this.used !== undefined ? { used: this.used } : {}),
      ...(this.size !== undefined ? { size: this.size } : {}),
      generation: this.generation,
      ...(this.searchedInGeneration ? { searchedInGeneration: true } : {}),
      ...(projected.repos.length > 0 ? { unsearchedRepos: projected.repos } : {}),
      ...(projected.ambiguousBare.length > 0 ? { ambiguousBareRepos: projected.ambiguousBare } : {}),
    };
  }
}
