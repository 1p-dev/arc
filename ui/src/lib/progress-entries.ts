// The progress line and the progress log are two views of one list. This
// module derives that list from an assistant message's content parts, so the
// live overlay while a run streams and the durable transcript afterwards
// produce the same steps in the same order: what the line showed is what the
// log opens to. Nothing here keeps its own event history.

// Relative, not `@/`: the runtime's progress-notes.ui-parity test loads this module, and its vitest has no such alias.
import { maskSecrets } from "../components/assistant-ui/thread/utils";
import { readTodoCallList, type ConversationTodoItem } from "../components/chat/todo-state";
import { PROGRESS_HINT_SEPARATOR, type ProgressHint } from "./progress-hints";
import {
  TOOL_LIST_EXPANSIONS,
  actionProgressLabel,
  humaniseName,
  toolHintKind,
  toolProgressLabel,
} from "./tool-names";
import { isToolsLoadErrorResult } from "./tools-loaded";
import { extractStoppedCommand, extractToolRefusal, withoutConfirmToken, type ToolRefusalInfo } from "./tool-refusal-reason";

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
  /** The tool renders its own panel in the message body (a CLI console), so
   *  the log shows the row without a second copy of the detail. */
  inlineDetail?: boolean;
  /** A hidden to-do list as the call left it: the step opens to its rows, not to the raw arguments and result. */
  ownTodos?: readonly ConversationTodoItem[];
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
  /** Listed in the log and never shown on the running line. */
  logOnly?: boolean;
  tool?: ProgressToolRef;
  /**
   * One of several steps expanded from a single tool call (each skill of a
   * `skills_load`). Only the last of them opens to the call's detail in the
   * log; the others are the names, one at a time, as the line showed them.
   */
  expandedFrom?: string;
  /** Reasoning text behind a thinking entry. */
  text?: string;
  /** The label's verb, when the label is a verb and a thing it names. */
  verb?: string;
  /** The thing the step names, typed, so the line and the log can colour it. */
  hint?: ProgressHint;
  /** Plain-word reason when a tool call came back refused or confirm-required. */
  refusal?: ToolRefusalInfo;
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

/** Whether the call renders as the console panel in the message body. */
export function isConsoleTool(toolName: string): boolean {
  return toolName === "cli_mirror" || toolName.endsWith("cli_mirror");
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

/** Masked texts by their original: a running reply builds its steps again on every frame. */
const maskedTexts = new Map<string, string>();
const MASKED_TEXTS_MAX = 500;

/** An argument's text with its keys masked. Done on the whole text, before a hint shortens or rewords it. */
function maskedText(text: string): string {
  const known = maskedTexts.get(text);
  if (known !== undefined) return known;
  const masked = maskSecrets(text);
  if (maskedTexts.size >= MASKED_TEXTS_MAX) maskedTexts.clear();
  maskedTexts.set(text, masked);
  return masked;
}

/** The first of these arguments that says something, as text to show: its keys are masked. */
function firstString(args: Record<string, unknown> | undefined, keys: string[]): string {
  for (const key of keys) {
    const value = args?.[key];
    if (typeof value === "string" && value.trim()) return maskedText(value.trim());
    if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === "string" && item.trim() !== "");
      if (items.length > 0) return maskedText(items.join(", "));
    }
  }
  return "";
}

const HINT_MAX = 80;

function clip(text: string, max: number = HINT_MAX): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * A command as a person reads it on the progress line: the escape sequences a
 * shell string carries (\n, \r, \t inside printf or echo -e) read as a space,
 * not as a backslash and a letter (operator, 2026-10-13: "shouldnt see \n in
 * the thinking"). Display only: the command itself is untouched.
 */
export function readableCommand(command: string): string {
  return command.replace(/\\[nrt]/g, " ");
}

const RAW_SEARCH_MARK = " (raw)";

/**
 * What a context_search call looks for: the brief a ranked search is ranked
 * against, clipped, else its query or keywords. A `raw: true` call, the
 * unranked list, says so.
 */
export function contextSearchHint(args: Record<string, unknown> | undefined): string {
  const text = firstString(args, ["brief", "query", "keywords", "q"]);
  if (!text) return "";
  return args?.raw === true ? `${clip(text, HINT_MAX - RAW_SEARCH_MARK.length)}${RAW_SEARCH_MARK}` : clip(text);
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
  if (toolName === "models") {
    // The model a change names, or the effort level a thinking-only switch sets.
    const model = firstString(args, ["model"]);
    const level = firstString(args, ["thinkingLevel"]);
    const action = firstString(args, ["action"]) || "list";
    if (!["switch", "set", "ignore", "unignore", "set_effort_default", "levels"].includes(action)) return "";
    return clip(model ? (level ? `${model} (${level})` : model) : level ? `effort ${level}` : "");
  }
  switch (toolHintKind(toolName)) {
    case "file":
      return clip(
        fileName(
          toolName === "workspace_move_file"
            ? firstString(args, ["from", "source", "path"])
            : firstString(args, ["path", "file_path", "filePath", "filename", "file", "directory", "dir"]),
        ),
      );
    case "command":
      return clip(readableCommand(firstString(args, ["command", "cmd"]).split("\n")[0] ?? ""));
    case "query":
      return toolName === "context_search"
        ? contextSearchHint(args)
        : clip(firstString(args, ["query", "q", "search"]));
    case "url":
      return clip(shortUrl(firstString(args, ["url"])));
    case "skill":
      return clip(humaniseName(firstString(args, ["names", "name", "skill", "skills"])));
    case "tool":
      return clip(firstList(args, ["tools", "toolsets", "names"]).map(loadedToolLabel).join(", "));
    case "name":
      return clip(firstString(args, ["label", "title", "agentId", "task", "name"]));
    case "action": {
      // Action-taking tools (nodes, the vault): the subject, the command a
      // node ran or the item the vault was asked about (operator, 2026-09-06:
      // "show the command value of action for the nodes tool, like we do for
      // skills / tools", "and do something for the vault command too"). An
      // action with its own verb is already said by the verb; any other
      // reads as words ("access mode") before the subject.
      const subject =
        maskedText(firstList(args, ["command"]).join(" ")) || firstString(args, ["path", "name", "query", "ref", "item", "label"]);
      if (actionProgressLabel(toolName, args)) return clip(subject);
      const action = firstString(args, ["action"]).replace(/_/g, " ");
      return clip(subject ? `${action}: ${subject}` : action);
    }
    default:
      return "";
  }
}

/** The thing a tool call names, typed, or undefined when it names nothing. */
export function toolEntryHint(
  toolName: string,
  args: Record<string, unknown> | undefined,
): ProgressHint | undefined {
  const kind = toolHintKind(toolName);
  const text = toolHint(toolName, args);
  return kind && text ? { text, kind } : undefined;
}

export function toolEntryLabel(toolName: string, args: Record<string, unknown> | undefined): string {
  const verb = toolProgressLabel(toolName, args);
  const hint = toolHint(toolName, args);
  return hint ? `${verb}${PROGRESS_HINT_SEPARATOR}${hint}` : verb;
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
  return expandToolListSteps(toolName, args).map((step) => step.label);
}

/** A step of a list-taking tool: its label, and the verb and typed thing behind it. */
export type ProgressListStep = { label: string; verb: string; hint: ProgressHint };

export function expandToolListSteps(
  toolName: string,
  args: Record<string, unknown> | undefined,
): ProgressListStep[] {
  const expansion = TOOL_LIST_EXPANSIONS[toolName];
  if (!expansion || !args) return [];
  return firstList(args, expansion.keys).map((item) => {
    const hint: ProgressHint = { text: clip(expansion.item(item)), kind: expansion.kind };
    return { label: `${expansion.label}${PROGRESS_HINT_SEPARATOR}${hint.text}`, verb: expansion.label, hint };
  });
}

const MARKDOWN_NOISE_RE = /[*_`#>]+/g;
const SENTENCE_MAX = 140;
/** What `maskSecrets` puts in a key's place. */
const KEY_MASK = "******";

/** Masked text without its markdown marks. A key's mask is made of such marks, and stays. */
function withoutMarkdownMarks(masked: string): string {
  return masked
    .split(KEY_MASK)
    .map((words) => words.replace(MARKDOWN_NOISE_RE, ""))
    .join(KEY_MASK);
}

/**
 * The most recent sentence of a reasoning stream, as one plain line. Reasoning
 * arrives as paragraphs of markdown; the line wants the thought it is on now.
 * Its keys are masked first, in the whole text: a key can span lines, and can
 * hold a character that reads as a markdown mark.
 */
export function latestReasoningLine(text: string, mask: (text: string) => string = maskSecrets): string {
  const plain = withoutMarkdownMarks(mask(text)).trim();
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
 * The step for a call on a to-do list the agent keeps for itself. The list is never drawn in the reply, so its log is
 * where the person can look at it. Null for a list the reply draws, and until the result says which it is.
 */
function ownTodoListEntry(part: ProgressSourcePart, partIndex: number): ProgressEntry | null {
  const list = readTodoCallList(part.args, part.result);
  if (list.kind !== "hidden") return null;
  const verb = "Updating its own to-do list";
  const hint: ProgressHint = { text: clip(list.name), kind: "name" };
  return {
    id: `tool:${part.toolCallId ?? partIndex}`,
    kind: "tool",
    label: `${verb}${PROGRESS_HINT_SEPARATOR}${hint.text}`,
    verb,
    hint,
    status: "done",
    logOnly: true,
    tool: { toolName: "todo", toolCallId: part.toolCallId, ownTodos: list.state.items },
  };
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
    /**
     * The words for the tail while the reply has not started and has nothing else to show: an Inbox entry's reply
     * waiting behind the agent's other work. Absent in a chat, whose tail is unchanged.
     */
    waitingLabel?: string | null;
  },
): ProgressEntry[] {
  const { isRunning, interrupted = false, answerComplete = false, waitingLabel = null } = options;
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
        entries.push({ id: `note:${noteIndex}`, kind: "note", label: maskedText(note), status: "done" });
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
            label: maskSecrets(split.trailingNote),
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
        const ownList = toolName === "todo" ? ownTodoListEntry(part, partIndex) : null;
        if (ownList) entries.push(ownList);
        lastKind = "other";
        continue;
      }
      const args = argsRecord(part.args);
      const done = part.result !== undefined || Boolean(part.isError);
      const stopped = part.isError ? null : extractStoppedCommand(part.result, args?.command);
      const failed =
        Boolean(part.isError) ||
        stopped !== null ||
        (toolName === "tools_load" && isToolsLoadErrorResult(part.result));
      const refusal = stopped ?? (failed ? extractToolRefusal(part.result) ?? undefined : undefined);
      const status: ProgressEntryStatus = failed
        ? "failed"
        : done || !isRunning
          ? "done"
          : "running";
      const toolId = `tool:${part.toolCallId ?? partIndex}`;
      const tool: ProgressToolRef = {
        toolName,
        toolCallId: part.toolCallId,
        // A stopped command's result is the agent's own checklist and one-time
        // token: the row says why it stopped, and its detail carries neither.
        // Nor does the call that sends the token back.
        args: withoutConfirmToken(args),
        result: stopped ? undefined : part.result,
        isError: part.isError,
        inlineDetail: isConsoleTool(toolName),
      };
      const steps = expandToolListSteps(toolName, args);
      if (steps.length > 1) {
        steps.forEach((step, itemIndex) => {
          const last = itemIndex === steps.length - 1;
          entries.push({
            id: `${toolId}:${itemIndex}`,
            kind: "tool",
            label: step.label,
            verb: step.verb,
            hint: step.hint,
            // The call is one unit of work: every name is "running" until the
            // call returns, and the failure or the tick lands on each of them.
            status,
            expandedFrom: toolId,
            ...(last ? { tool, ...(refusal ? { refusal } : {}) } : {}),
          });
        });
      } else {
        const step = steps[0];
        const hint = step?.hint ?? toolEntryHint(toolName, args);
        entries.push({
          id: toolId,
          kind: "tool",
          label: step?.label ?? toolEntryLabel(toolName, args),
          ...(hint ? { verb: step?.verb ?? toolProgressLabel(toolName, args), hint } : {}),
          status,
          ...(refusal ? { refusal } : {}),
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
        // A thought still arriving is a new text on every frame, so only a finished one is remembered.
        label: latestReasoningLine(part.text, running ? maskSecrets : maskedText) || "Thinking",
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
      if (waitingLabel && !writing && entries.length === 0) {
        entries.push({ id: PROGRESS_WAITING_ID, kind: "thinking", label: waitingLabel, status: "running", transient: true });
        return entries;
      }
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
/** The transient tail shown while the reply waits for the agent to take it (`waitingLabel`). */
export const PROGRESS_WAITING_ID = "tail:waiting";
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

/** The entries the running line shows: every one but those kept to the log. */
export function progressLineEntries(entries: readonly ProgressEntry[]): ProgressEntry[] {
  return entries.filter((entry) => !entry.logOnly);
}

/** The entries the log shows once a message has settled. */
export function progressLogEntries(entries: readonly ProgressEntry[]): ProgressEntry[] {
  return entries.filter((entry) => !entry.transient);
}
