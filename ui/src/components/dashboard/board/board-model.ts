import { agentDisplayName, agentIdFromSessionKey, isDashboardAgentSession, type FinishedRun } from "@/components/dashboard/run-rows";
import { inboxPathFor } from "@/components/inbox-unified/inbox-entry-seam";
import type { ActiveAgentConversation, TurnQueueInfo } from "@/hooks/useActiveAgentConversations";
import { getAgentAvatarFallback, getAgentAvatarUrl } from "@/lib/agentAvatar";
import { looksLikeRawUuid, type AutomationCard } from "@/lib/automations";
import { chatPreviewText } from "@/lib/chat-preview-text";
import { chatPathForSessionKey } from "@/lib/chat-routes";
import type { WaitingRow } from "@/lib/inbox/inbox-model";
import { lastPlainLine } from "@/lib/plain-line";
import type { AgentEntry } from "@/monitors/agents";
import type { JournalBoardCard, JournalBoardResponse, SessionTodoSummary } from "./board-api";

export type BoardColumnId = "next" | "working" | "checking" | "done";
export type BoardCardSteps = { done: number; total: number; failed: number; currentText?: string };
export type BoardAttentionItem = { id: string; tone: "danger" | "warning"; what: string; where: string; href?: string };
export type BoardDayBarModel = { key: string; label: string; moves: number | null; completed: number | null; partial: boolean; isToday: boolean };

export type BoardCardModel = {
  id: string;
  column: BoardColumnId;
  nextBand?: 0 | 1 | 2 | 3;
  title: string;
  summary?: string;
  waitLabel?: string;
  footLabel: string;
  steps?: BoardCardSteps;
  isReview?: boolean;
  agentId?: string;
  agentName: string;
  avatarUrl?: string;
  avatarFallbackUrl?: string;
  sessionKey?: string;
  href?: string;
  atMs: number;
  isLiveRunning: boolean;
  waitsOnOperator: boolean;
};

export type BoardAgentChip = {
  agentId: string;
  name: string;
  avatarUrl?: string;
  avatarFallbackUrl?: string;
  status: "running" | "waiting";
  sessionCount: number;
  sessionKeys: string[];
  cardIds: string[];
  href?: string;
  detail: string;
};

export type BoardViewModel = {
  hero: { runningAgents: number; waitingAgents: number; doneToday: number };
  attention: BoardAttentionItem[];
  agents: BoardAgentChip[];
  columns: Record<BoardColumnId, BoardCardModel[]>;
  counts: Record<BoardColumnId, number>;
  openTruncated: boolean;
  openTotal: number;
  openShown: number;
  sevenDays: BoardDayBarModel[];
};

export type BuildBoardModelInput = {
  board: JournalBoardResponse | null;
  todoSummaries: Readonly<Record<string, SessionTodoSummary | undefined>>;
  conversations: readonly ActiveAgentConversation[];
  queue: TurnQueueInfo | null;
  queuedTitles?: Readonly<Record<string, string | undefined>>;
  automations: readonly AutomationCard[];
  recentRuns?: readonly FinishedRun[];
  inboxWaiting?: readonly WaitingRow[];
  agentsById: ReadonlyMap<string, AgentEntry>;
  systemAlerts: readonly BoardAttentionItem[];
  nowMs: number;
};

const isCronSession = (sk: string | undefined) => Boolean(sk && /^agent:[^:]+:cron:/i.test(sk.trim()));
const jobIdFromSessionKey = (sk: string | undefined) => (sk ? /:subagent:job-([^:]+)/.exec(sk)?.[1] : undefined);
const cleanSessionKey = (sk: string | null | undefined) => (typeof sk === "string" && sk.trim() ? sk.trim() : undefined);
const readableTitle = (v: string | null | undefined) => { const t = v?.trim(); return t && !looksLikeRawUuid(t) ? t : undefined; };

function cleanLine(text: string | null | undefined, max = 120): string | undefined {
  if (!text) return undefined;
  const line = lastPlainLine(text) ?? text.replace(/\s+/g, " ").trim();
  return line ? (line.length > max ? `${line.slice(0, max - 1)}…` : line) : undefined;
}

function titleFromTaskId(taskId: string): string {
  const c = taskId.replace(/^[A-Z]+-\d+-/i, "").replace(/[-_]+/g, " ").trim();
  return c ? c.charAt(0).toUpperCase() + c.slice(1) : taskId;
}

export function formatClockShort(atMs: number): string {
  return new Date(atMs).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function formatDurationWords(ms: number): string {
  const mins = Math.floor(Math.max(0, ms) / 60_000);
  if (mins < 1) return "<1 min";
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h < 24 ? (m > 0 ? `${h}h ${m}m` : `${h}h`) : `${Math.floor(h / 24)}d`;
}

function footLabelFor(o: { column: BoardColumnId; steps?: BoardCardSteps; isReview?: boolean; isLiveRunning?: boolean; isPaused?: boolean; isQueued?: boolean; atMs: number; nowMs: number }): string {
  if (o.column === "done") return formatClockShort(o.atMs);
  if (o.steps && o.steps.total > 0) {
    if (o.column === "checking" && o.isReview) return `${o.steps.done} of ${o.steps.total} · Review`;
    if (o.column === "next" && o.isPaused) return `Paused · ${o.steps.done} of ${o.steps.total} steps`;
    if (o.column === "next" && o.isQueued && o.steps.done === 0) return `Ready · ${o.steps.total} steps`;
    return `${o.steps.done} of ${o.steps.total} steps`;
  }
  const elapsed = Math.max(0, o.nowMs - o.atMs);
  if (o.column === "checking") return `Checking for ${formatDurationWords(elapsed)}`;
  if (o.isPaused) return `Paused ${formatDurationWords(elapsed)}`;
  if (o.isQueued) return `Queued ${formatDurationWords(elapsed)}`;
  if (o.isLiveRunning) return `Working for ${formatDurationWords(elapsed)}`;
  return elapsed < 60_000 ? "Updated just now" : `Updated ${formatDurationWords(elapsed)} ago`;
}

export function formatWaitPhrase(card: Pick<JournalBoardCard, "status" | "waitsOn">, agentsById: ReadonlyMap<string, AgentEntry>, nowMs: number): string | undefined {
  if (card.status !== "waiting" && card.status !== "blocked") return undefined;
  const w = card.waitsOn;
  if (!w) return card.status === "blocked" ? "Blocked" : "Waiting";
  const whoOf = (ref: string) => { const id = agentIdFromSessionKey(ref); return id ? agentDisplayName(agentsById.get(id), id) : undefined; };
  switch (w.kind) {
    case "question": return "Waiting for you";
    case "run": return "Waiting on check run";
    case "report": return "Waiting on report";
    case "review": { const who = whoOf(w.ref); return who ? `Review by ${who}` : "In review"; }
    case "session": { const who = whoOf(w.ref); return who ? `Waiting for ${who}` : "Waiting for another chat"; }
    case "task": return "Waiting for another task";
    case "lock": return "Waiting for its turn";
    case "time": {
      const due = Date.parse(w.ref);
      if (!Number.isFinite(due)) return "Waiting for timer";
      const sameDay = new Date(due).toDateString() === new Date(nowMs).toDateString();
      return sameDay
        ? `Waiting until ${formatClockShort(due)}`
        : `Waiting until ${new Date(due).toLocaleDateString([], { weekday: "short" })} ${formatClockShort(due)}`;
    }
    default: return "Waiting";
  }
}

function stepsFromSummary(s: SessionTodoSummary | undefined): BoardCardSteps | undefined {
  if (!s || s.total <= 0) return undefined;
  return { done: Math.max(0, Math.min(s.done, s.total)), total: s.total, failed: Math.max(0, s.failed), ...(s.hidden || !s.currentText ? {} : { currentText: s.currentText }) };
}

function stepsFromJobProgress(p: AutomationCard["progress"]): BoardCardSteps | undefined {
  if (typeof p?.total !== "number" || p.total <= 0) return undefined;
  return { done: Math.max(0, Math.min(p.done ?? 0, p.total)), total: p.total, failed: Math.max(0, p.failed ?? 0), ...(p.current ? { currentText: p.current } : {}) };
}

function dayLabelOf(key: string, isToday: boolean): string {
  if (isToday) return "Today";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString([], { weekday: "short" }) : key;
}

function resolveAgent(agentId: string | undefined, fallbackWho: string | undefined, agentsById: ReadonlyMap<string, AgentEntry>) {
  const agentName = (agentId ? agentDisplayName(agentsById.get(agentId), agentId) : undefined) || fallbackWho?.trim() || "Agent";
  if (!agentId) return { agentName };
  const like = agentsById.get(agentId) ?? { id: agentId, name: agentName };
  return { agentName, avatarUrl: getAgentAvatarUrl(like), avatarFallbackUrl: getAgentAvatarFallback(like) };
}

export function buildBoardViewModel(input: BuildBoardModelInput): BoardViewModel {
  const { board, todoSummaries, conversations, queue, queuedTitles = {}, automations, recentRuns = [], inboxWaiting = [], agentsById, systemAlerts, nowMs } = input;
  const liveConversations = conversations.filter((c) => isDashboardAgentSession(c.sessionKey));
  const liveBySession = new Map(liveConversations.map((c) => [c.sessionKey.trim().toLowerCase(), c]));
  const todoBySession = new Map(Object.entries(todoSummaries).map(([k, v]) => [k.trim().toLowerCase(), v]));
  const activeJobsById = new Map<string, AutomationCard>();
  for (const card of automations) if (card.kind === "job" && card.bucket === "active" && card.sourceId) activeJobsById.set(card.sourceId, card);

  // One primary open card per sessionKey (newest runnable active, else newest open) receives steps & live-running state.
  const openRows = (board?.open ?? []).filter((r) => !isCronSession(cleanSessionKey(r.sessionKey)));
  const jobIdOf = (row: JournalBoardCard, sk: string | undefined) => (activeJobsById.has(row.taskId) ? row.taskId : jobIdFromSessionKey(sk));
  const runnableRank = (row: JournalBoardCard, sk: string) => {
    if (row.status !== "active") return 0;
    const j = activeJobsById.get(jobIdOf(row, sk) ?? "");
    return !j || (!j.pendingReview && j.stateKey !== "paused" && j.stateKey !== "needs_input" && j.stateKey !== "attention") ? 1 : 0;
  };
  const better = (a: JournalBoardCard, b: JournalBoardCard | undefined, ra: number, pb: number) =>
    !b || ra > pb || (ra === pb && (a.at > b.at || (a.at === b.at && a.id > b.id)));
  const primaryRowBySession = new Map<string, JournalBoardCard>();
  const primaryRowByJob = new Map<string, JournalBoardCard>();
  for (const row of openRows) {
    const sk = cleanSessionKey(row.sessionKey);
    const jid = jobIdOf(row, sk);
    if (jid && activeJobsById.has(jid)) {
      const pj = primaryRowByJob.get(jid);
      if (better(row, pj, row.status === "active" ? 1 : 0, pj ? (pj.status === "active" ? 1 : 0) : -1)) primaryRowByJob.set(jid, row);
    }
    if (!sk) continue;
    const skNorm = sk.toLowerCase();
    const prev = primaryRowBySession.get(skNorm);
    if (better(row, prev, runnableRank(row, sk), prev ? runnableRank(prev, sk) : -1)) primaryRowBySession.set(skNorm, row);
  }

  const nextCards: BoardCardModel[] = [];
  const workingCards: BoardCardModel[] = [];
  const checkingCards: BoardCardModel[] = [];
  const doneCards: BoardCardModel[] = [];
  const attention: BoardAttentionItem[] = [...systemAlerts];

  const inboxQuestionIds = new Set<string>();
  for (const row of inboxWaiting) {
    if (row.isInfo) continue;
    inboxQuestionIds.add(row.id);
    attention.push({
      id: `attn:inbox:${row.id}`,
      tone: row.urgency === "urgent" || row.dueSoon ? "danger" : "warning",
      what: row.subject,
      where: [row.project, row.agent.name].filter(Boolean).join(" · ") || "Inbox",
      href: inboxPathFor({ entryId: row.id }),
    });
  }

  const coveredSessions = new Set<string>();
  const workingSessions = new Set<string>();
  const coveredJobIds = new Set<string>();
  let sentGatewayChecking = 0;

  for (const row of openRows) {
    const sessionKey = cleanSessionKey(row.sessionKey);
    const skNorm = sessionKey?.toLowerCase();
    const isPrimary = !skNorm || primaryRowBySession.get(skNorm)?.id === row.id;
    if (skNorm) coveredSessions.add(skNorm);
    const rawJobId = jobIdOf(row, sessionKey);
    const jobId = rawJobId && primaryRowByJob.get(rawJobId)?.id === row.id ? rawJobId : undefined;
    const joinedJob = jobId ? activeJobsById.get(jobId) : undefined;

    const agentId = sessionKey ? agentIdFromSessionKey(sessionKey) : undefined;
    const agent = resolveAgent(agentId, row.who, agentsById);
    const liveConv = skNorm ? liveBySession.get(skNorm) : undefined;
    const jobPaused = joinedJob?.stateKey === "paused";
    const jobAttention = !joinedJob?.pendingReview && (joinedJob?.stateKey === "needs_input" || joinedJob?.stateKey === "attention");
    const isReview = row.waitsOn?.kind === "review" || joinedJob?.pendingReview === true;
    const isGwCheck = row.status === "waiting" && (row.waitsOn?.kind === "run" || row.waitsOn?.kind === "report" || row.waitsOn?.kind === "review");
    if (isGwCheck) sentGatewayChecking += 1;
    const checking = !jobPaused && !jobAttention && (isGwCheck || joinedJob?.pendingReview === true);
    const waitsOnOperator = !checking && !jobPaused && (row.waitsOn?.kind === "question" || jobAttention);
    const isLiveWorking = Boolean(liveConv && isPrimary && row.status === "active" && !jobPaused && !checking && !waitsOnOperator);
    const isRunningJob = Boolean(joinedJob && !jobPaused && !checking && !jobAttention && row.status === "active");
    const column: BoardColumnId = jobPaused || waitsOnOperator ? "next" : checking ? "checking" : isLiveWorking || isRunningJob ? "working" : "next";
    if (column === "working" && skNorm && isLiveWorking) workingSessions.add(skNorm);
    const coversJob = Boolean(jobId && (column !== "next" || jobPaused || jobAttention));
    if (coversJob) coveredJobIds.add(jobId!);

    const chatSteps = isPrimary && skNorm && (!liveConv || column === "working") ? stepsFromSummary(todoBySession.get(skNorm)) : undefined;
    const steps = chatSteps ?? (coversJob ? stepsFromJobProgress(joinedJob?.progress) : undefined);
    const waitLabel = jobAttention ? "Waiting for you" : (formatWaitPhrase(row, agentsById, nowMs) ?? (column === "next" && !jobPaused && row.status === "active" ? "Not running right now" : undefined));

    const title = row.headline?.trim() || joinedJob?.title || titleFromTaskId(row.taskId);
    const cardSummary = steps?.currentText ?? cleanLine(row.note);
    const href = sessionKey ? chatPathForSessionKey(sessionKey) : joinedJob?.href;
    const atMs = column === "working" && isLiveWorking && liveConv ? liveConv.startedAt : row.at;
    const nextBand: 0 | 1 | 2 | 3 | undefined =
      column !== "next" ? undefined : waitsOnOperator ? 0 : jobPaused ? 1 : row.status === "active" ? 2 : 3;
    const summary = jobPaused ? (joinedJob?.progress?.current ?? "Paused") : column === "next" ? (waitLabel ?? cardSummary) : cardSummary;

    (column === "next" ? nextCards : column === "checking" ? checkingCards : workingCards).push({
      id: `task:${row.project ?? ""}:${row.taskId}`, column, nextBand, title, summary, waitLabel,
      footLabel: footLabelFor({ column, steps, isReview, isLiveRunning: column === "working", isPaused: jobPaused, atMs, nowMs }),
      steps, isReview, agentId, ...agent, sessionKey, href, atMs,
      isLiveRunning: column === "working", waitsOnOperator,
    });
    const hasOwnQuestion = row.waitsOn?.kind === "question" && !(row.waitsOn.ref && inboxQuestionIds.has(row.waitsOn.ref));
    if (waitsOnOperator && (hasOwnQuestion || jobAttention)) {
      attention.push({ id: `attn:question:${row.id}`, tone: joinedJob?.stateKey === "attention" ? "danger" : "warning", what: title, where: `${agent.agentName} · ${joinedJob?.stateKey === "attention" ? "Needs attention" : "Waiting for you"}`, href: joinedJob?.href ?? href });
    }
  }

  for (const conv of liveConversations) {
    const ck = conv.sessionKey.trim().toLowerCase();
    if (workingSessions.has(ck)) continue;
    coveredSessions.add(ck);
    const agentId = conv.agentId || agentIdFromSessionKey(conv.sessionKey);
    const agent = resolveAgent(agentId, undefined, agentsById);
    const steps = stepsFromSummary(todoBySession.get(ck));
    const title =
      readableTitle(conv.session?.title) ||
      readableTitle(conv.session?.pinLabel) ||
      cleanLine(conv.session?.firstText, 80) ||
      agent.agentName;
    const liveLine = cleanLine(chatPreviewText(conv.liveText ?? "") || (conv.latestLine ? chatPreviewText(conv.latestLine.text) : undefined));
    const href = chatPathForSessionKey(conv.sessionKey);
    workingCards.push({
      id: `session:${conv.sessionKey}`,
      column: "working",
      title,
      summary: steps?.currentText ?? liveLine,
      footLabel: footLabelFor({ column: "working", steps, isLiveRunning: true, atMs: conv.startedAt, nowMs }),
      steps,
      agentId,
      ...agent,
      sessionKey: conv.sessionKey,
      href,
      atMs: conv.startedAt,
      isLiveRunning: true,
      waitsOnOperator: false,
    });
  }

  for (const card of automations) {
    if (card.kind === "cron" || card.bucket !== "active") continue;
    if (card.kind === "job" && card.sourceId && coveredJobIds.has(card.sourceId)) continue;
    const agentId = card.agentIds[0];
    const agent = resolveAgent(agentId, card.kind === "job" ? "Job" : "Flow", agentsById);
    const steps = stepsFromJobProgress(card.progress);
    const atMs = card.startedAtMs ?? card.createdAtMs;
    const isPaused = card.stateKey === "paused";
    const isReview = card.kind === "job" && card.pendingReview === true;
    const waitsOnOperator = !isReview && (card.stateKey === "needs_input" || card.stateKey === "attention");
    const column: BoardColumnId = isPaused || waitsOnOperator ? "next" : isReview ? "checking" : "working";
    const nextBand: 0 | 1 | 2 | 3 | undefined = column !== "next" ? undefined : waitsOnOperator ? 0 : 1;
    const isLiveRunning = column === "working";
    (column === "next" ? nextCards : column === "checking" ? checkingCards : workingCards).push({
      id: `auto:${card.id}`,
      column,
      nextBand,
      title: card.title,
      summary: waitsOnOperator ? "Waiting for you" : (steps?.currentText ?? card.progress?.current ?? (isPaused ? "Paused" : card.description)),
      waitLabel: waitsOnOperator ? "Waiting for you" : isReview ? card.statusLabel : undefined,
      footLabel: footLabelFor({ column, steps, isReview, isLiveRunning, isPaused, atMs, nowMs }),
      steps,
      isReview,
      agentId,
      ...agent,
      href: card.href,
      atMs,
      isLiveRunning,
      waitsOnOperator,
    });
    if (waitsOnOperator) {
      attention.push({
        id: `attn:auto:${card.id}`,
        tone: card.stateKey === "attention" ? "danger" : "warning",
        what: card.title,
        where: `${agent.agentName} · ${card.stateKey === "needs_input" ? "Waiting for you" : "Needs attention"}`,
        href: card.href,
      });
    }
  }

  for (const waiter of queue?.waiting ?? []) {
    const qk = cleanSessionKey(waiter.sessionKey);
    if (!qk || !isDashboardAgentSession(qk) || coveredSessions.has(qk.toLowerCase())) continue;
    coveredSessions.add(qk.toLowerCase());
    const agentId = agentIdFromSessionKey(qk);
    const agent = resolveAgent(agentId, undefined, agentsById);
    const steps = stepsFromSummary(todoBySession.get(qk.toLowerCase()));
    nextCards.push({
      id: `queue:${waiter.sessionKey}:${waiter.runId ?? waiter.position}`,
      column: "next",
      nextBand: 1,
      title: readableTitle(queuedTitles[waiter.sessionKey]) || "Waiting to start",
      summary: steps?.currentText ?? (waiter.position === 1 ? "Next in line" : `Number ${waiter.position} in line`),
      footLabel: footLabelFor({ column: "next", steps, isQueued: true, atMs: waiter.enqueuedAtMs, nowMs }),
      steps,
      agentId,
      ...agent,
      sessionKey: waiter.sessionKey,
      href: chatPathForSessionKey(waiter.sessionKey),
      atMs: waiter.enqueuedAtMs,
      isLiveRunning: false,
      waitsOnOperator: false,
    });
  }

  const doneTaskIds = new Set<string>();
  const doneJobIds = new Set<string>();
  for (const row of board?.doneToday ?? []) {
    const sessionKey = cleanSessionKey(row.sessionKey);
    if (sessionKey && isCronSession(sessionKey)) continue;
    doneTaskIds.add(row.taskId);
    const jid = jobIdFromSessionKey(sessionKey);
    if (jid) doneJobIds.add(jid);
    const agentId = sessionKey ? agentIdFromSessionKey(sessionKey) : undefined;
    const agent = resolveAgent(agentId, row.who, agentsById);
    doneCards.push({
      id: `task:${row.project ?? ""}:${row.taskId}`,
      column: "done",
      title: row.headline?.trim() || titleFromTaskId(row.taskId),
      footLabel: formatClockShort(row.at),
      agentId,
      ...agent,
      sessionKey,
      href: sessionKey ? chatPathForSessionKey(sessionKey) : undefined,
      atMs: row.at,
      isLiveRunning: false,
      waitsOnOperator: false,
    });
  }

  const d = new Date(nowMs);
  const todayStartMs = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  let extraDoneToday = 0;
  for (const run of recentRuns) {
    if (run.kind !== "job" && run.kind !== "flow") continue;
    if (run.outcome === "failed") {
      attention.push({ id: `attn:failed:${run.id}`, tone: "danger", what: run.title, where: `${run.kind === "job" ? "Job" : "Flow"} · Failed`, href: run.href });
      continue;
    }
    if (run.outcome === "done" && run.endedAtMs >= todayStartMs) {
      const runJobId = run.kind === "job" && run.id.startsWith("job:") ? run.id.slice(4) : undefined;
      if (runJobId && (doneTaskIds.has(runJobId) || doneJobIds.has(runJobId))) continue;
      extraDoneToday += 1;
      const agent = resolveAgent(run.agentId, run.kind === "job" ? "Job" : "Flow", agentsById);
      doneCards.push({
        id: `run:${run.id}`,
        column: "done",
        title: run.title,
        footLabel: formatClockShort(run.endedAtMs),
        agentId: run.agentId,
        ...agent,
        href: run.href,
        atMs: run.endedAtMs,
        isLiveRunning: false,
        waitsOnOperator: false,
      });
    }
  }

  workingCards.sort((a, b) => b.atMs - a.atMs);
  checkingCards.sort((a, b) => b.atMs - a.atMs);
  nextCards.sort((a, b) => (a.nextBand ?? 3) - (b.nextBand ?? 3) || b.atMs - a.atMs);
  doneCards.sort((a, b) => b.atMs - a.atMs);
  attention.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === "danger" ? -1 : 1));

  const agentMap = new Map<string, BoardAgentChip>();
  const ensureAgent = (agentId: string, name: string, status: "running" | "waiting", detail: string, href?: string) => {
    const existing = agentMap.get(agentId);
    if (!existing) {
      const r = resolveAgent(agentId, name, agentsById);
      agentMap.set(agentId, { agentId, name: r.agentName, avatarUrl: r.avatarUrl, avatarFallbackUrl: r.avatarFallbackUrl, status, sessionCount: 0, sessionKeys: [], cardIds: [], href, detail });
      return agentMap.get(agentId)!;
    }
    if (status === "running" && existing.status !== "running") { existing.status = "running"; existing.detail = detail; }
    if (!existing.href && href) existing.href = href;
    return existing;
  };
  for (const conv of liveConversations) {
    const agentId = conv.agentId || agentIdFromSessionKey(conv.sessionKey) || conv.sessionKey;
    const chip = ensureAgent(agentId, agentId, "running", "Working now", chatPathForSessionKey(conv.sessionKey));
    if (!chip.sessionKeys.includes(conv.sessionKey)) { chip.sessionKeys.push(conv.sessionKey); chip.sessionCount = chip.sessionKeys.length; }
  }
  for (const card of [...workingCards, ...checkingCards, ...nextCards]) {
    if (!card.agentId) continue;
    const chip = agentMap.get(card.agentId);
    if (chip) {
      if (!chip.cardIds.includes(card.id)) chip.cardIds.push(card.id);
      if (card.sessionKey && !chip.sessionKeys.includes(card.sessionKey)) { chip.sessionKeys.push(card.sessionKey); chip.sessionCount = chip.sessionKeys.length; }
      if (chip.detail === "Working now") chip.detail = card.title;
    } else {
      const created = ensureAgent(card.agentId, card.agentName, "waiting", card.waitLabel ?? card.title, card.href);
      created.cardIds.push(card.id);
      if (card.sessionKey) { created.sessionKeys.push(card.sessionKey); created.sessionCount = 1; }
    }
  }

  const agents = [...agentMap.values()].sort((a, b) => (a.status === b.status ? 0 : a.status === "running" ? -1 : 1) || b.sessionCount - a.sessionCount || a.name.localeCompare(b.name));
  const runningAgents = agents.filter((a) => a.status === "running").length;
  const waitingAgents = agents.filter((a) => a.status === "waiting").length;
  const doneToday = (board ? board.doneTodayTotal : 0) + extraDoneToday;
  const rawBars = board?.sevenDays ?? [];
  const sevenDays: BoardDayBarModel[] = rawBars.map((bar, idx) => {
    const isToday = idx === rawBars.length - 1;
    return { key: bar.key, label: dayLabelOf(bar.key, isToday), moves: bar.moves, completed: isToday ? doneToday : bar.completed, partial: bar.partial, isToday };
  });

  const unreturnedChecking = typeof board?.checkingTotal === "number" ? Math.max(0, board.checkingTotal - sentGatewayChecking) : 0;
  const checkingTotal = checkingCards.length + unreturnedChecking;
  const unreturnedOpen = board !== null ? Math.max(0, board.openTotal - (board.open?.length ?? 0)) : 0;
  const nextTotal = nextCards.length + Math.max(0, unreturnedOpen - unreturnedChecking);

  return {
    hero: { runningAgents, waitingAgents, doneToday },
    attention,
    agents,
    columns: { next: nextCards, working: workingCards, checking: checkingCards, done: doneCards },
    counts: { next: nextTotal, working: workingCards.length, checking: checkingTotal, done: doneToday },
    openTruncated: board?.openTruncated === true,
    openTotal: board?.openTotal ?? 0,
    openShown: openRows.length,
    sevenDays,
  };
}
