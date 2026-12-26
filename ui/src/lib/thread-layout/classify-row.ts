/**
 * What a thread row is to a turn. The team-chat classes (`classifyTeamChatRow`) say what is between agents; this adds
 * what the layout needs beyond them: who wrote a reply, and whether it has anything to read.
 */
import { classifyTeamChatRow } from "@/lib/team-chat-display";
import { agentTimerLabel, drawsNothingForOperator, isAgentTimerCallback } from "@/lib/system-entry-visibility";
import type { LayoutRow, TurnReminder } from "./types";

export type RowClass =
  /** The operator's own words (or any user row that is not between agents): ends a turn. */
  | { kind: "user" }
  /** Anything else the thread draws on its own: ends a turn. */
  | { kind: "other" }
  /** A message between agents; `outgoing` is one the chat's own agent sent. */
  | { kind: "team"; agentIds: string[]; names: string[]; outgoing: boolean }
  /** A row the thread draws as nothing. It sits inside a turn and never starts one. */
  | { kind: "quiet" }
  /** A reply of an agent. `teammateStep`: it only messaged a teammate, so its agent takes part in the exchange. */
  | { kind: "reply"; authorKey: string; hasBody: boolean; teammateStep: boolean };

function custom(row: LayoutRow): Record<string, unknown> {
  return row.metadata?.custom ?? {};
}

export function textOf(part: unknown): string {
  const p = part as { type?: unknown; text?: unknown };
  return p?.type === "text" && typeof p.text === "string" ? p.text : "";
}

/** For a row the caller said nothing about: words or media on screen. The real thread says (`hasBody`). */
function hasWordsOrMedia(content: unknown): boolean {
  if (typeof content === "string") return content.trim().length > 0;
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    const type = (part as { type?: unknown })?.type;
    return textOf(part).trim().length > 0 || type === "image" || type === "file" || type === "audio";
  });
}

/**
 * Who a reply belongs to, so two replies of different authors never share a turn. Everything the reply merge keeps
 * apart (`mergeConsecutiveAssistant`) gets a key of its own: a failed attempt, a voice line, a scheduled task's post.
 * Two replies imported from one source stay one reply, as they were in the source.
 */
function authorKeyOf(row: LayoutRow, ownAgentId: string | null | undefined): string {
  const meta = custom(row);
  if (meta.failedAttempt) return `failed:${row.id}`;
  if (meta.remoteLiveVoice) return `voice:${row.id}`;
  if (meta.scheduledTask) return `scheduled:${row.id}`;
  const imported = meta.importedFrom as { source?: unknown } | undefined;
  if (imported) return `imported:${typeof imported.source === "string" ? imported.source : ""}`;
  const agentId = typeof meta.agentId === "string" && meta.agentId ? meta.agentId : ownAgentId;
  return `agent:${agentId ?? ""}`;
}

export function classifyRow(row: LayoutRow, ownAgentId: string | null | undefined): RowClass {
  const team = classifyTeamChatRow(row);
  if (team.kind === "card") {
    const record = custom(row).teamChat as { direction?: unknown } | undefined;
    // A row with no record of both its ends (a harness's report, a helper's finished task) speaks to the chat's own agent.
    const agentIds = record || !ownAgentId ? team.agentIds : [...team.agentIds, ownAgentId];
    return { kind: "team", agentIds, names: team.names ?? [], outgoing: record?.direction === "outgoing" };
  }
  if (team.kind === "quiet") return { kind: "quiet" };
  if (row.role === "user") return { kind: "user" };
  if (row.role !== "assistant") {
    const system = custom(row).system as { type?: unknown; data?: Record<string, unknown> } | undefined;
    if (system && typeof system.type === "string" && drawsNothingForOperator({ type: system.type, data: system.data })) {
      return { kind: "quiet" };
    }
    return { kind: "other" };
  }
  return {
    kind: "reply",
    authorKey: authorKeyOf(row, ownAgentId),
    hasBody: row.hasBody ?? hasWordsOrMedia(row.content),
    teammateStep: team.kind === "step",
  };
}

/**
 * Whether the chat draws this notice the converter folded onto a row. An entry the chat draws nothing for (a team chat's
 * guidance line to the agent, a surface's presence, the types with no card: `drawsNothingForOperator`) stands between
 * nothing, so it never parts what is on either side of it (Frank, 25 Nov 2026 11:28: two empty replies with a folded
 * message and its unseen guidance line between them drew two footers). An entry with no `system` facts is a divider (a
 * model or effort switch, a compaction, an omission) and is drawn.
 */
export function drawsNotice(entry: unknown): boolean {
  const system = (entry as { custom?: { system?: unknown } } | null)?.custom?.system as { type?: unknown; data?: Record<string, unknown> } | undefined;
  if (!system || typeof system.type !== "string") return true;
  return !drawsNothingForOperator({ type: system.type, data: system.data });
}

/** Extracts an agent-set timer reminder from a folded timeline entry, if it is one. */
export function agentTimerFromEntry(entry: unknown, fallbackId: string): TurnReminder | null {
  const obj = entry as { id?: unknown; createdAt?: LayoutRow["createdAt"]; custom?: { system?: unknown } } | null;
  const system = obj?.custom?.system as { type?: unknown; data?: Record<string, unknown> } | undefined;
  if (!system || typeof system.type !== "string") return null;
  const facts = { type: system.type, data: system.data };
  if (!isAgentTimerCallback(facts)) return null;
  const id = typeof obj?.id === "string" && obj.id ? obj.id : fallbackId;
  return {
    id,
    label: agentTimerLabel(facts),
    ...(obj?.createdAt != null ? { at: obj.createdAt } : {}),
  };
}

/** Extracts an agent-set timer reminder from a standalone `role: "system"` row, if it is one. */
export function agentTimerOfRow(row: LayoutRow): TurnReminder | null {
  if (row.role !== "system") return null;
  const system = custom(row).system as { type?: unknown; data?: Record<string, unknown> } | undefined;
  if (!system || typeof system.type !== "string") return null;
  const facts = { type: system.type, data: system.data };
  if (!isAgentTimerCallback(facts)) return null;
  return {
    id: row.id,
    label: agentTimerLabel(facts),
    ...(row.createdAt != null ? { at: row.createdAt } : {}),
  };
}

/** The folded timeline entries attached before (user rows only) or after a row, in order. */
export function timelineEntriesOf(row: LayoutRow, placement: "before" | "after"): unknown[] {
  if (placement === "before" && row.role !== "user") return [];
  const entries = placement === "before" ? custom(row).timelineBefore : custom(row).timelineAfter;
  return Array.isArray(entries) ? entries : [];
}

/**
 * Whether the thread draws something right after the row that is not a row of its own: a notice the converter folded
 * onto it (`timelineAfter`: a timer's wake, a restart) that the chat shows. It stands between the row and whatever
 * follows, so what the row's footer says does not carry across it.
 */
export function hasNoticeAfter(row: LayoutRow): boolean {
  const notices = custom(row).timelineAfter;
  return Array.isArray(notices) && notices.some(drawsNotice);
}

/**
 * Whether the thread draws a notice right before the row: the converter folds the notices that come before an
 * operator's row onto it (`timelineBefore`), only a user row draws them, and only one the chat shows counts.
 */
export function hasNoticeBefore(row: LayoutRow): boolean {
  if (row.role !== "user") return false;
  const notices = custom(row).timelineBefore;
  return Array.isArray(notices) && notices.some(drawsNotice);
}

/** The turns the transcript stamped on a row (`entryLocators[].turnNo`); none where it did not. */
export function turnNumbersOf(row: LayoutRow): number[] {
  const locators = custom(row).entryLocators;
  if (!Array.isArray(locators)) return [];
  const numbers: number[] = [];
  for (const locator of locators) {
    const turnNo = (locator as { turnNo?: unknown })?.turnNo;
    if (typeof turnNo === "number" && Number.isFinite(turnNo)) numbers.push(turnNo);
  }
  return numbers;
}
