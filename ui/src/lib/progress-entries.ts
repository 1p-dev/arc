// The progress line and the progress log are two views of one list. This
// module derives that list from an assistant message's content parts, so the
// live overlay while a run streams and the durable transcript afterwards
// produce the same steps in the same order: what the line showed is what the
// log opens to. Nothing here keeps its own event history.

import { TOOL_LIST_EXPANSIONS, humaniseName, toolProgressLabel } from "./tool-names";
import { parseToolsLoadResult } from "./tools-loaded";

function loadedToolLabel(name: string): string {
  return TOOL_LIST_EXPANSIONS.tools_load.item(name);
}

/**
 * A line the model starts with this marker is a progress note: a few words
 * about what it is doing, shown on the progress line and kept out of the
 * answer text. The webchat skill teaches the marker.
 */
export const PROGRESS_NOTE_MARKER = "[*]";

const NOTE_LINE_RE = /^\s*\[\*\]\s?(.*)$/;
/** A marker still arriving: "[" or "[*" alone on the last line. */
const NOTE_MARKER_PREFIX_RE = /^\s*\[\*?$/;

export type ProgressNoteSplit = {
  /** The prose with every note line removed. */
  text: string;
  /** Complete notes, in order. */
  notes: string[];
  /**
   * A note on the last line with no newline after it. While the text is still
   * streaming this may be half a sentence; once the run is over it is complete.
   */
  trailingNote: string | null;
};

/** Split progress notes out of assistant text. */
export function splitProgressNotes(raw: string): ProgressNoteSplit {
  const lines = raw.split("\n");
  const kept: string[] = [];
  const notes: string[] = [];
  let trailingNote: string | null = null;
  lines.forEach((line, index) => {
    const isLast = index === lines.length - 1;
    if (isLast && NOTE_MARKER_PREFIX_RE.test(line)) {
      // The marker's first characters, still streaming: a note about to
      // start, never prose.
      trailingNote = "";
      return;
    }
    const match = NOTE_LINE_RE.exec(line);
    if (!match) {
      kept.push(line);
      return;
    }
    const note = match[1].trim();
    if (isLast) {
      trailingNote = note;
      return;
    }
    if (note) notes.push(note);
  });
  const text = kept
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");
  return { text, notes, trailingNote };
}

export type ProgressEntryKind = "note" | "tool" | "thinking";
export type ProgressEntryStatus = "running" | "done" | "failed";

export type ProgressToolRef = {
  toolName: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  /** The tool renders its own panel in the message body (a claw console), so
   *  the log shows the row without a second copy of the detail. */
  inlineDetail?: boolean;
};

export interface ProgressEntry {
  /** Stable across re-derivations while the message streams. */
  id: string;
  kind: ProgressEntryKind;
  /** One line. The progress line truncates it; the log wraps it. */
  label: string;
  status: ProgressEntryStatus;
  /** A note whose line is still arriving. */
  partial?: boolean;
  /**
   * Shown on the line while the run has nothing more specific to say
   * ("Thinking", "Writing"); never part of the log.
   */
  transient?: boolean;
  tool?: ProgressToolRef;
  /**
   * One of several steps expanded from a single tool call (each skill of a
   * `skills_load`). Only the last of them opens to the call's detail in the
   * log; the others are the names, one at a time, as the line showed them.
   */
  expandedFrom?: string;
  /** Reasoning text behind a thinking entry. */
  text?: string;
}

/** The subset of an assistant-ui content part the derivation reads. */
export type ProgressSourcePart = {
  type: string;
  text?: string;
  toolName?: string;
  toolCallId?: string;
  args?: unknown;
  result?: unknown;
  isError?: boolean;
};

/** Tools that render as their own card in the message body, not as a step. */
const INLINE_CARD_TOOLS = new Set(["user_prompt", "todo"]);

/** Heuristic shared with the claw console: is this exec call running claw? */
export function isClawExec(toolName: string, command: string): boolean {
  if (!command) return false;
  const isExec = toolName === "exec" || toolName === "oc_exec" || toolName.endsWith("exec");
  if (!isExec) return false;
  return command.includes("claw-stream") || /\bclaw\b[^\n|&;]*--model/.test(command);
}

export function isConsoleTool(toolName: string, args: Record<string, unknown> | undefined): boolean {
  const command = typeof args?.command === "string" ? args.command : "";
  return toolName === "cli_mirror" || toolName.endsWith("cli_mirror") || isClawExec(toolName, command);
}

function firstList(args: Record<string, unknown> | undefined, keys: string[]): string[] {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return [value.trim()];
    if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
      if (items.length > 0) return items.map((item) => item.trim());
    }
  }
  return [];
}

function firstString(args: Record<string, unknown> | undefined, keys: string[]): string {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
      if (items.length > 0) return items.join(", ");
    }
  }
  return "";
}

const HINT_MAX = 80;

function clip(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > HINT_MAX ? `${oneLine.slice(0, HINT_MAX - 1)}…` : oneLine;
}

/** The file's own name; the log's detail keeps the whole path. */
function fileName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const name = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return name || path;
}

/** A URL without its scheme and www, which say nothing about where it goes. */
function shortUrl(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
}

/** The one argument worth putting beside the verb: a file, a query, a name. */
export function toolHint(toolName: string, args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  switch (toolName) {
    case "read":
    case "write":
    case "edit":
    case "apply_patch":
    case "read_file":
    case "summarise_file":
    case "serve_file":
    case "workspace_read_file":
    case "workspace_write_file":
    case "workspace_edit_file":
    case "workspace_delete_file":
    case "workspace_preview":
      return clip(fileName(firstString(args, ["path", "file_path", "filePath", "filename", "file"])));
    case "workspace_move_file":
      return clip(fileName(firstString(args, ["from", "source", "path"])));
    case "workspace_create_directory":
    case "workspace_delete_directory":
      return clip(fileName(firstString(args, ["path", "directory", "dir"])));
    case "exec":
    case "bash":
    case "oc_exec":
    case "cli_mirror":
      return clip(firstString(args, ["command", "cmd"]).split("\n")[0] ?? "");
    case "web_search":
    case "memory_search":
    case "context_search":
    case "workspace_search":
    case "skills_search":
    case "tools_search":
    case "search":
    case "search_query":
    case "sandbox_search":
    case "sandbox_memory_search":
      return clip(firstString(args, ["query", "q", "search"]));
    case "web_fetch":
    case "preview_url":
    case "browser":
    case "oc_browser":
      return clip(shortUrl(firstString(args, ["url"])));
    case "skills_load":
      return clip(humaniseName(firstString(args, ["names", "name", "skill", "skills"])));
    case "tools_load":
      return clip(firstList(args, ["tools", "toolsets", "names"]).map(loadedToolLabel).join(", "));
    case "oc_sessions_spawn":
    case "sessions_spawn":
    case "task_spawn_worker":
      return clip(firstString(args, ["label", "agentId", "task"]));
    case "job_create":
    case "task_add":
      return clip(firstString(args, ["title", "name", "label"]));
    default:
      return "";
  }
}

export function toolEntryLabel(toolName: string, args: Record<string, unknown> | undefined): string {
  const verb = toolProgressLabel(toolName);
  const hint = toolHint(toolName, args);
  return hint ? `${verb} · ${hint}` : verb;
}

/**
 * The items a list-taking tool was called with, one label each: a
 * `skills_load` of three skills is three "Using skill" steps. Empty when the
 * tool takes no list or the call named nothing.
 */
export function expandToolListItems(
  toolName: string,
  args: Record<string, unknown> | undefined,
): string[] {
  const expansion = TOOL_LIST_EXPANSIONS[toolName];
  if (!expansion || !args) return [];
  return firstList(args, expansion.keys).map(
    (item) => `${expansion.label} · ${clip(expansion.item(item))}`,
  );
}

const MARKDOWN_NOISE_RE = /[*_`#>]+/g;
const SENTENCE_MAX = 140;

/**
 * The most recent sentence of a reasoning stream, as one plain line. Reasoning
 * arrives as paragraphs of markdown; the line wants the thought it is on now.
 */
export function latestReasoningLine(text: string): string {
  const plain = text.replace(MARKDOWN_NOISE_RE, "").trim();
  if (!plain) return "";
  const lines = plain.split("\n").map((line) => line.trim()).filter(Boolean);
  const lastLine = lines[lines.length - 1] ?? "";
  const sentences = lastLine.split(/(?<=[.!?])\s+/).filter(Boolean);
  const latest = (sentences[sentences.length - 1] ?? lastLine).trim();
  return latest.length > SENTENCE_MAX ? `${latest.slice(0, SENTENCE_MAX - 1)}…` : latest;
}

function argsRecord(args: unknown): Record<string, unknown> | undefined {
  return args && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : undefined;
}

/**
 * Derive the ordered progress entries of one assistant message.
 *
 * `isRunning` is the message's live status: only a running message can hold a
 * running step, and only a running message gets a transient tail entry so the
 * line always has something to say.
 */
export function buildProgressEntries(
  parts: readonly ProgressSourcePart[],
  options: {
    isRunning: boolean;
    interrupted?: boolean;
    /**
     * The message's text is all durable, none of it still arriving: prose at
     * the tail is then a finished answer, and a run that goes on past it
     * (yielded commands, a wait the parts cannot show) reads "In progress"
     * rather than closing the line as if the answer were still being written.
     */
    answerComplete?: boolean;
  },
): ProgressEntry[] {
  const { isRunning, interrupted = false, answerComplete = false } = options;
  const entries: ProgressEntry[] = [];
  let noteIndex = 0;
  let thinkingIndex = 0;
  let lastKind: "text" | "tool" | "reasoning" | "other" = "other";
  let lastProse = "";

  for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
    const part = parts[partIndex];
    const isLastPart = partIndex === parts.length - 1;
    if (part.type === "text") {
      const split = splitProgressNotes(part.text ?? "");
      for (const note of split.notes) {
        entries.push({ id: `note:${noteIndex}`, kind: "note", label: note, status: "done" });
        noteIndex += 1;
      }
      if (split.trailingNote !== null) {
        const partial = isRunning && isLastPart;
        // A note with words is a step, even mid-arrival. A marker with no
        // words yet is not one: the line says "Thinking" until the words
        // start; once the run is over an empty marker is nothing at all.
        if (split.trailingNote) {
          entries.push({
            id: `note:${noteIndex}`,
            kind: "note",
            label: split.trailingNote,
            status: partial ? "running" : "done",
            partial,
          });
          noteIndex += 1;
        }
      }
      lastKind = "text";
      lastProse = split.text;
      continue;
    }
    if (part.type === "tool-call") {
      const toolName = part.toolName ?? "unknown";
      if (INLINE_CARD_TOOLS.has(toolName)) {
        lastKind = "other";
        continue;
      }
      const args = argsRecord(part.args);
      const done = part.result !== undefined || Boolean(part.isError);
      const status: ProgressEntryStatus = part.isError
        ? "failed"
        : done || !isRunning
          ? "done"
          : "running";
      const toolId = `tool:${part.toolCallId ?? partIndex}`;
      const tool: ProgressToolRef = {
        toolName,
        toolCallId: part.toolCallId,
        args,
        result: part.result,
        isError: part.isError,
        inlineDetail: isConsoleTool(toolName, args),
      };
      const items = expandToolListItems(toolName, args);
      // What the call actually attached, once it has returned: a toolset
      // named in the args becomes the real tools it brought in.
      const loaded = toolName === "tools_load" && done && !part.isError
        ? (parseToolsLoadResult(part.result)?.tools ?? []).map(
            (name) => `Loaded tool · ${loadedToolLabel(name)}`,
          )
        : [];
      const steps = [...items, ...loaded];
      if (steps.length > 1) {
        steps.forEach((label, itemIndex) => {
          const last = itemIndex === steps.length - 1;
          entries.push({
            id: `${toolId}:${itemIndex}`,
            kind: "tool",
            label,
            // The call is one unit of work: every name is "running" until the
            // call returns, and the failure or the tick lands on each of them.
            status,
            expandedFrom: toolId,
            ...(last ? { tool } : {}),
          });
        });
      } else {
        entries.push({
          id: toolId,
          kind: "tool",
          label: steps[0] ?? toolEntryLabel(toolName, args),
          status,
          tool,
        });
      }
      lastKind = "tool";
      continue;
    }
    if (part.type === "reasoning" && part.text) {
      const running = isRunning && isLastPart;
      entries.push({
        id: `thinking:${thinkingIndex}`,
        kind: "thinking",
        label: latestReasoningLine(part.text) || "Thinking",
        status: running ? "running" : "done",
        text: part.text,
      });
      thinkingIndex += 1;
      lastKind = "reasoning";
      continue;
    }
    lastKind = "other";
  }

  numberRepeats(entries);

  if (isRunning && interrupted) {
    // The socket to the gateway is down mid-run: the line says so over
    // whatever the run was showing, and goes back to the run's own steps
    // when the connection returns (the chat repairs itself on reconnect).
    entries.push({
      id: PROGRESS_INTERRUPTED_ID,
      kind: "thinking",
      label: PROGRESS_INTERRUPTED_LABEL,
      status: "failed",
      transient: true,
    });
  } else if (isRunning) {
    const last = entries[entries.length - 1];
    if (!last || last.status !== "running") {
      // Any prose after the steps is the answer: a sentence of narration
      // without the marker is text, and the model is taught the marker
      // (operator ruling, 2026-09-05: no guessing in the UI).
      const writing = lastKind === "text" && lastProse.trim().length > 0;
      const inProgress = writing && answerComplete;
      entries.push({
        id: inProgress ? PROGRESS_IN_PROGRESS_ID : writing ? PROGRESS_WRITING_ID : PROGRESS_THINKING_ID,
        kind: "thinking",
        label: inProgress ? PROGRESS_IN_PROGRESS_LABEL : writing ? "Writing" : "Thinking",
        status: "running",
        transient: true,
      });
    }
  }

  return entries;
}

/**
 * A step that reads the same as an earlier one gets its number: "Generating
 * image", then "Generating image (#2)", "(#3)". The line and the log both
 * show it, since both read these entries (operator ruling, 2026-09-05).
 */
function numberRepeats(entries: ProgressEntry[]): void {
  const seen = new Map<string, number>();
  for (const entry of entries) {
    const count = (seen.get(entry.label) ?? 0) + 1;
    seen.set(entry.label, count);
    if (count > 1) entry.label = `${entry.label} (#${count})`;
  }
}

/** The transient tail that says the answer itself is now streaming. */
export const PROGRESS_WRITING_ID = "tail:writing";
/** The transient tail shown while the run has nothing more specific to say. */
export const PROGRESS_THINKING_ID = "tail:thinking";
/**
 * The transient tail shown while the run goes on past a finished answer with
 * nothing the parts can show (operator ruling, 2026-09-05).
 */
export const PROGRESS_IN_PROGRESS_ID = "tail:in-progress";
export const PROGRESS_IN_PROGRESS_LABEL = "In progress";
/** The transient tail shown while the gateway connection is down mid-run. */
export const PROGRESS_INTERRUPTED_ID = "tail:interrupted";
export const PROGRESS_INTERRUPTED_LABEL = "Gateway interrupted";

/**
 * True while the reply's own text is arriving after its steps: the moment
 * the line closes, whatever it had left to show (operator ruling).
 */
export function isAnswerStreaming(entries: readonly ProgressEntry[]): boolean {
  return entries[entries.length - 1]?.id === PROGRESS_WRITING_ID;
}

/** The entries the log shows once a message has settled. */
export function progressLogEntries(entries: readonly ProgressEntry[]): ProgressEntry[] {
  return entries.filter((entry) => !entry.transient);
}
