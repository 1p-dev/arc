import type { GatewayClient } from "@/gateway/client";

export type JournalWaitKind = "session" | "review" | "task" | "run" | "question" | "lock" | "time" | "report";
export type JournalUrgency = "routine" | "notable" | "major" | "emergency";
export type JournalBoardDayWindow = { key: string; startMs: number; endMs: number };
export type JournalBoardDayBar = { key: string; moves: number | null; completed: number | null; partial: boolean };

export type JournalBoardCard = {
  id: number; at: number; taskId: string; project: string | null; sessionKey: string | null; who: string;
  status: "active" | "waiting" | "blocked" | "completed"; headline?: string; note: string;
  urgency: JournalUrgency; waitsOn?: { kind: JournalWaitKind; ref: string };
};

export type JournalBoardResponse = {
  ok: true; open: JournalBoardCard[]; openTotal: number; openTruncated: boolean;
  nextTotal?: number; checkingTotal?: number;
  doneTodayTotal: number; doneToday: JournalBoardCard[]; sevenDays: JournalBoardDayBar[];
  journalOldestAtMs: number | null; cacheHit: boolean;
};

export type SessionTodoSummary = {
  done: number; total: number; failed: number; currentText?: string;
  currentStatus?: "in_progress" | "pending"; hidden: boolean; updatedAt: number | null;
};

export const JOURNAL_BOARD_METHOD = "journal.board";
export const TODO_SUMMARY_METHOD = "todo.summary";
export const MAX_TODO_SUMMARY_KEYS = 100;
export const DEFAULT_BOARD_OPEN_LIMIT = 200;

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 7 contiguous local-midnight day windows ending with today (oldest first; DST days span 23 or 25 h). */
export function buildLocalSevenDayWindows(nowMs: number = Date.now()): JournalBoardDayWindow[] {
  const now = new Date(nowMs);
  const [y, m, d] = [now.getFullYear(), now.getMonth(), now.getDate()];
  const windows: JournalBoardDayWindow[] = [];
  for (let offset = -6; offset <= 0; offset += 1) {
    const start = new Date(y, m, d + offset, 0, 0, 0, 0);
    const end = new Date(y, m, d + offset + 1, 0, 0, 0, 0);
    windows.push({ key: `${start.getFullYear()}-${pad2(start.getMonth() + 1)}-${pad2(start.getDate())}`, startMs: start.getTime(), endMs: end.getTime() });
  }
  return windows;
}

export async function fetchJournalBoard(
  gateway: Pick<GatewayClient, "request">,
  params: { project?: string | null; days: JournalBoardDayWindow[]; openLimit?: number; doneLimit?: number; openMaxAgeHours?: number },
): Promise<JournalBoardResponse> {
  const res = await gateway.request(JOURNAL_BOARD_METHOD, {
    project: params.project ?? "all", days: params.days,
    openLimit: params.openLimit ?? DEFAULT_BOARD_OPEN_LIMIT, doneLimit: params.doneLimit ?? 20, openMaxAgeHours: params.openMaxAgeHours ?? 24,
  });
  if (!res.ok || !res.payload || typeof res.payload !== "object") throw new Error(res.error?.message || "Couldn't load the board.");
  return res.payload as JournalBoardResponse;
}

export async function fetchTodoSummaries(
  gateway: Pick<GatewayClient, "request">,
  sessionKeys: readonly string[],
): Promise<Record<string, SessionTodoSummary>> {
  const unique = [...new Set(sessionKeys.map((k) => k.trim()).filter(Boolean))];
  if (unique.length === 0) return {};
  const merged: Record<string, SessionTodoSummary> = {};
  for (let offset = 0; offset < unique.length; offset += MAX_TODO_SUMMARY_KEYS) {
    const res = await gateway.request(TODO_SUMMARY_METHOD, { sessionKeys: unique.slice(offset, offset + MAX_TODO_SUMMARY_KEYS) });
    if (!res.ok || !res.payload || typeof res.payload !== "object") throw new Error(res.error?.message || "Couldn't load step progress.");
    const summaries = (res.payload as { summaries?: Record<string, SessionTodoSummary> }).summaries;
    if (summaries && typeof summaries === "object") Object.assign(merged, summaries);
  }
  return merged;
}
