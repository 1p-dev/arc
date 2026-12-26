import { Fragment, useContext, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, ChevronDown, ChevronRight, Loader2, Wrench } from "lucide-react";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { avatarPopClass } from "@/lib/avatarPop";
import { GatewayContext } from "@/gateway/store";
import { contextSearchHint } from "@/lib/progress-entries";
import { extractStoppedCommand, withoutConfirmToken } from "@/lib/tool-refusal-reason";
import { unwrapToolsLoadCall } from "@/lib/tools-loaded";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { StatusMark } from "@/components/assistant-ui/thread/ProgressLog";
import { maskSecrets } from "@/components/assistant-ui/thread/utils";
import { Notice, NoticeText } from "@/components/ui/notice";
import { Collapsible, CollapsibleContent } from "@/components/ui/collapsible";

/**
 * Shape returned by `debug.session.read`. The runtime flattens content into an
 * array of `{ type: "text" | "toolCall" | ..., text?, name?, arguments? }` parts
 * (or sometimes a raw string for older transcripts).
 */
type TranscriptMessage = {
  role?: string;
  content?: unknown;
  name?: string;
  timestamp?: string;
};

type TranscriptPart =
  | { type: "text"; text: string }
  | { type: "toolCall"; name: string; arguments?: Record<string, unknown>; id?: string }
  | { type: string; [k: string]: unknown };

/**
 * Streamable segment derived from one assistant transcript message — either a
 * text bubble or a tool-step pill (which may itself open a nested subagent).
 */
type SubagentSegment =
  | { kind: "text"; text: string }
  | { kind: "tool"; toolName: string; args?: Record<string, unknown> };

/** Human-friendly labels for the subset of tools that subagents call most. */
const SUBAGENT_TOOL_NAMES: Record<string, string> = {
  exec: "Run command",
  bash: "Run command",
  read: "Read file",
  write: "Write file",
  edit: "Edit file",
  apply_patch: "Apply patch",
  oc_sessions_spawn: "Spawn agent",
  oc_sessions_yield: "Yield",
  oc_sessions_send: "Send to agent",
  oc_sessions_list: "List conversations",
  oc_sessions_history: "Conversation history",
  oc_agents_list: "List agents",
  oc_subagents: "Subagents",
  oc_message: "Send message",
  oc_canvas: "Canvas",
  job_create: "Create job",
  job_status: "Job status",
  job_run: "Run job",
  run_create: "Create run",
  run_complete: "Complete run",
  task_add: "Add task",
  task_claim: "Claim task",
  task_complete: "Complete task",
  task_fail: "Fail task",
  task_log: "Log to task",
  task_submit_plan: "Submit plan",
  task_approve_plan: "Approve plan",
  context_search: "Context search",
  skills_load: "Load skill",
  skills_search: "Skills search",
  skills_refresh: "Refresh skills",
  tools_search: "Tool search",
  tools_load: "Load tools",
  workspace_read_file: "Read file",
  workspace_write_file: "Write file",
  workspace_list_files: "List files",
  workspace_search: "Search workspace",
  web_search: "Search web",
  web_fetch: "Fetch URL",
  teammate_message: "Message teammate",
  teammate_broadcast: "Broadcast",
};

function prettyToolName(name: string): string {
  return SUBAGENT_TOOL_NAMES[name] ?? name.replace(/^oc_/, "").replace(/_/g, " ");
}

/**
 * Walk an assistant message's content array and group adjacent text parts into
 * one segment, leaving tool-call parts as standalone pills. Mixed-content
 * messages stream as bubble → pill → bubble → pill in document order.
 */
function segmentMessage(message: TranscriptMessage): SubagentSegment[] {
  const content = message.content;
  const out: SubagentSegment[] = [];
  if (typeof content === "string") {
    if (content.trim()) out.push({ kind: "text", text: content.trim() });
    return out;
  }
  if (!Array.isArray(content)) return out;
  for (const raw of content as TranscriptPart[]) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.type === "text" && typeof (raw as { text?: unknown }).text === "string") {
      const text = (raw as { text: string }).text;
      const last = out[out.length - 1];
      if (last?.kind === "text") {
        last.text += text;
      } else {
        out.push({ kind: "text", text });
      }
    } else if (raw.type === "toolCall") {
      const name = typeof (raw as { name?: unknown }).name === "string" ? (raw as { name: string }).name : "tool";
      const args = (raw as { arguments?: Record<string, unknown> }).arguments;
      out.push({ kind: "tool", toolName: name, args });
    }
  }
  for (const seg of out) {
    if (seg.kind === "text") seg.text = seg.text.trim();
  }
  return out.filter((seg) => seg.kind !== "text" || seg.text.length > 0);
}

/**
 * Scan every toolResult message in document order and produce one string per
 * toolCall (in the same left-to-right order as the toolCalls themselves). The
 * renderer consumes this positionally because the runtime's transcript format
 * doesn't carry a callId on toolResult parts to link them back. So a result
 * is one string however many text blocks it has, none included: anything else
 * would give every later step another step's result.
 *
 * Used for two things at the render site:
 * 1. Extracting `childSessionKey` from spawn results so we can recurse into
 *    the spawned subagent's transcript.
 * 2. Showing the raw result text under any expanded tool pill (so the
 *    operator can see what `edit_file`, `read_file`, `bash`, etc. produced).
 */
function collectToolResults(messages: TranscriptMessage[]): string[] {
  const results: string[] = [];
  for (const m of messages) {
    if (m.role !== "toolResult") continue;
    const content = m.content;
    const parts: unknown[] = Array.isArray(content) ? content : [content];
    const texts = parts.map((raw) => (raw && typeof raw === "object" ? (raw as { text?: unknown }).text : raw));
    results.push(texts.filter((text): text is string => typeof text === "string").join("\n"));
  }
  return results;
}

/**
 * Pull a one-line summary out of a tool call's args for the pill — e.g. the
 * filename for `write`/`edit`, the command for `bash`, the URL for `web_fetch`.
 * Returns null when nothing useful is present so the renderer can fall back
 * to just the tool name. Keys are masked before anything is cut: a key cut
 * short no longer looks like one.
 */
function describeToolArgs(toolName: string, args: Record<string, unknown> | undefined): string | null {
  if (!args || typeof args !== "object") return null;
  const pickString = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = args[k];
      if (typeof v === "string" && v.length > 0) return maskSecrets(v);
    }
    return null;
  };
  switch (toolName) {
    case "read":
    case "write":
    case "edit":
    case "apply_patch":
    case "workspace_read_file":
    case "workspace_write_file":
      return pickString("file_path", "path", "filePath", "file", "filename", "target_file");
    case "exec":
    case "bash": {
      const cmd = pickString("command", "cmd");
      return cmd ? cmd.split("\n")[0]!.slice(0, 80) : null;
    }
    case "web_fetch":
      return pickString("url", "uri");
    case "web_search":
      return pickString("query", "q");
    case "context_search":
      return contextSearchHint(args) || null;
    case "skills_search":
    case "tools_search":
      return pickString("query", "q");
    case "skills_load":
    case "tools_load":
      return pickString("skill", "tool", "name");
    case "task_add":
    case "task_complete":
    case "task_claim":
    case "task_log":
      return pickString("title", "task", "message");
    case "job_create":
      return pickString("title");
    case "oc_sessions_spawn":
      return pickString("agentId");
    case "todo":
      // What it did, never the list's name: the call may not say that the list is hidden.
      return pickString("action");
    case "workspace_search":
      return pickString("query", "pattern");
    case "workspace_list_files":
      return pickString("path") ?? "/";
    default:
      // Generic fallback: first short string arg
      for (const v of Object.values(args)) {
        if (typeof v === "string" && v.length > 0 && v.length < 100) return maskSecrets(v);
      }
      return null;
  }
}

/**
 * Hard cap on transcript recursion depth. A subagent may spawn another
 * subagent which may spawn another, etc. We render up to MAX_DEPTH layers
 * inline; deeper-than-cap branches render a collapsed "view nested chain"
 * link so the page doesn't fan out to dozens of simultaneous fetches.
 */
const MAX_SUBAGENT_DEPTH = 6;

/**
 * Compact pill for one tool call inside an inline subagent transcript. Shows
 * the tool name + a short arg summary (filename, command, etc.) and reveals
 * the full args + result on click — so the operator can drill into what
 * `Edit file`, `Run command`, etc. actually did without leaving the parent
 * chat. A command held for confirmation says so, with the reason, as the
 * chat's own log does, and opens to the command alone.
 */
function ToolStepPill({
  toolName: calledName,
  args: calledArgs,
  resultText,
  isRunning,
}: {
  toolName: string;
  args?: Record<string, unknown>;
  resultText?: string;
  isRunning: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  // A tools_load that carries a call is that call, as in the chat itself.
  const call = unwrapToolsLoadCall(calledName, calledArgs);
  const toolName = call.toolName;
  const args = withoutConfirmToken(call.args);
  const held = extractStoppedCommand(resultText, args?.command);
  const summary = describeToolArgs(toolName, args);
  const argsJson = args ? maskSecrets(JSON.stringify(args, null, 2)) : "";
  const shownResult = held ? "" : maskSecrets(resultText ?? "");
  const trimmedResult = shownResult.slice(0, 4000);

  return (
    <div className="ml-11 my-1">
      <button
        type="button"
        onClick={() => setExpanded((p) => !p)}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-muted/60 border border-border text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer max-w-full"
        aria-expanded={expanded}
      >
        {held ? null : isRunning ? (
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
        ) : (
          <Check className="w-3 h-3 text-muted-foreground/60 shrink-0" />
        )}
        <Wrench className="w-3 h-3 shrink-0" />
        <span className="font-semibold shrink-0">{prettyToolName(toolName)}</span>
        {summary && (
          <span className="truncate text-muted-foreground/80 font-mono text-[10.5px]">· {summary}</span>
        )}
        {held && <StatusMark status="failed" refusal={held} />}
        {(argsJson.length > 0 || trimmedResult.length > 0) && (
          expanded ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />
        )}
      </button>
      {held && (
        <p data-tool-refusal-reason className="mt-0.5 px-2.5 text-xs leading-snug text-muted-foreground break-words">
          {maskSecrets(held.reason)}
        </p>
      )}
      {/* Opens and closes as a whole, kept drawn while it closes (the operator's principles of 25 Nov 2026, "expand and
          collapse never jump"). */}
      <Collapsible open={expanded && Boolean(argsJson || trimmedResult)}>
        <CollapsibleContent className="pt-1">
          <div className="rounded-md border border-border bg-card/50 p-2 max-w-[680px] space-y-2">
            {argsJson && (
              <div>
                <div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground/70 mb-1">Arguments</div>
                <pre className="text-[11px] font-mono whitespace-pre-wrap break-words text-foreground max-h-[260px] overflow-auto">{argsJson}</pre>
              </div>
            )}
            {trimmedResult && (
              <div>
                <div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground/70 mb-1">Result</div>
                <pre className="text-[11px] font-mono whitespace-pre-wrap break-words text-foreground max-h-[260px] overflow-auto">{trimmedResult}{shownResult.length > trimmedResult.length ? "\n…" : ""}</pre>
              </div>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

/**
 * Renders a subagent's transcript inline beneath the parent message that
 * spawned it. Each assistant turn streams in document order — text segments
 * appear as Slack-style bubbles, tool calls appear as compact pills, and any
 * nested `oc_sessions_spawn` call recursively renders the spawned child's
 * transcript right where it happens.
 *
 * Realtime path: subscribes to runtime `agent` events filtered by sessionKey
 * and renders deltas into a local overlay (liveText + liveTools) so tokens
 * appear the instant the runtime emits them. The initial `debug.session.read`
 * is just for catch-up if the operator mounts after the subagent started; the
 * final consolidating fetch fires only once on `lifecycle:end`.
 */
export function SubagentInlineTranscript({
  sessionKey,
  agentId,
  isRunning,
  initialLabel,
  depth = 0,
}: {
  sessionKey: string;
  agentId?: string;
  isRunning?: boolean;
  initialLabel?: string;
  /** Recursion depth used to cap nesting; pass 0 from the parent chat. */
  depth?: number;
}) {
  const agents = useAgentList();
  const gateway = useContext(GatewayContext);
  const resolvedAgentId = agentId ?? sessionKey.split(":")[1] ?? "";
  const agent = agents.find((a) => a.id === resolvedAgentId);
  const displayName = agent?.name || initialLabel || resolvedAgentId || "subagent";
  const avatarUrl = getAgentAvatarUrl(agent ?? { id: resolvedAgentId });
  const navigate = useNavigate();

  // One avatar for all three bubble shapes below; clicking it opens the
  // agent's page (team-chat cards carry their own avatar actions instead).
  const avatarButton = (popClass: string) => {
    const img = (
      <img
        src={avatarUrl}
        alt={displayName}
        onError={handleAvatarError(agent ?? { name: displayName })}
        className={`w-8 h-8 rounded-full object-cover ring-2 ring-card group-hover:ring-primary/40 shadow-sm transition ${popClass}`}
        draggable={false}
      />
    );
    if (!resolvedAgentId) return <span className="shrink-0 mt-3">{img}</span>;
    return (
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); navigate(`/agents/${resolvedAgentId}`); }}
        className="group shrink-0 mt-3 rounded-full cursor-pointer"
        title={`Open ${displayName}'s page`}
        aria-label={`Open ${displayName}'s page`}
      >
        {img}
      </button>
    );
  };

  // The name next to the avatar links to the same page.
  const nameLink = resolvedAgentId ? (
    <button
      type="button"
      onClick={(e) => { e.stopPropagation(); navigate(`/agents/${resolvedAgentId}`); }}
      className="text-[11px] font-bold text-foreground leading-tight cursor-pointer hover:underline"
      title={`Open ${displayName}'s page`}
    >
      {displayName}
    </button>
  ) : (
    <span className="text-[11px] font-bold text-foreground leading-tight">{displayName}</span>
  );

  const [messages, setMessages] = useState<TranscriptMessage[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Live streaming overlay — last assistant text from in-flight events. Merged
  // into the rendered messages below so operators see deltas immediately
  // rather than waiting for the next debug.session.read fetch.
  const [liveText, setLiveText] = useState<string | null>(null);
  const [liveTools, setLiveTools] = useState<Array<{ toolCallId: string; toolName: string; args?: Record<string, unknown>; result?: unknown; done: boolean }>>([]);

  const fetchTranscript = async (options: { silent?: boolean; retriedNotFound?: boolean } = {}) => {
    if (!options.silent) setLoading(true);
    setError(null);
    try {
      const res = await gateway.request("debug.session.read", {
        sessionKey,
        limit: 200,
      });
      if (!res.ok) {
        const errCode = (res.payload as { error?: string })?.error;
        // A freshly-spawned subagent's transcript file may not exist for the
        // first ~100ms after spawn. Retry once after 200ms to bridge that
        // race -- the parent UI typically mounts faster than the child writes
        // its first .jsonl line. If still not found after the retry, fall
        // through to the empty-state placeholder and let live events fill in.
        if (errCode === "session_not_found") {
          if (!options.retriedNotFound) {
            setTimeout(() => {
              void fetchTranscript({ silent: true, retriedNotFound: true });
            }, 200);
            return;
          }
          setMessages([]);
          return;
        }
        setError((res.payload as { message?: string })?.message ?? res.error?.message ?? "Could not load subagent transcript.");
        return;
      }
      const payload = res.payload as { messages?: TranscriptMessage[] };
      setMessages(payload.messages ?? []);
      // The transcript fetch now contains whatever the live overlay was
      // mirroring, so clear the overlay to avoid double-rendering.
      setLiveText(null);
      setLiveTools([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!options.silent) setLoading(false);
    }
  };

  useEffect(() => {
    void fetchTranscript();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  // Live event subscription: piggyback on the runtime's "agent" event stream
  // and filter to this subagent's sessionKey. Each delta mutates a local
  // overlay so the operator sees token-by-token streaming + tool steps
  // appearing the instant the runtime emits them — no 3s polling lag.
  // On lifecycle:end (or any phase=="end"), do a final consolidating fetch
  // to swap the overlay for canonical messages.
  useEffect(() => {
    const unsub = gateway.on("agent", (raw: unknown) => {
      const p = raw as {
        sessionKey?: string;
        stream?: string;
        data?: { text?: string; delta?: string; phase?: string; toolCallId?: string; name?: string; args?: Record<string, unknown>; result?: unknown; partialResult?: unknown; error?: unknown };
      };
      if (p?.sessionKey !== sessionKey) return;

      if (p.stream === "assistant" && typeof p.data?.text === "string") {
        setLiveText(p.data.text);
      } else if (p.stream === "tool" && p.data?.toolCallId && p.data?.name) {
        const { toolCallId, name, args, result, partialResult } = p.data;
        const phase = p.data.phase;
        setLiveTools((prev) => {
          const existing = prev.find((t) => t.toolCallId === toolCallId);
          if (phase === "start") {
            if (existing) return prev;
            return [...prev, { toolCallId: toolCallId!, toolName: name!, args, done: false }];
          }
          if (phase === "update" && existing) {
            return prev.map((t) => t.toolCallId === toolCallId ? { ...t, result: partialResult ?? t.result } : t);
          }
          if ((phase === "end" || phase === "result") && existing) {
            return prev.map((t) => t.toolCallId === toolCallId ? { ...t, done: true, result: result ?? t.result } : t);
          }
          if (!existing) {
            return [...prev, { toolCallId: toolCallId!, toolName: name!, args, result: result ?? partialResult, done: phase !== "start" }];
          }
          return prev;
        });
      } else if (p.stream === "lifecycle" && p.data?.phase === "end") {
        // Run finished — pull canonical transcript so the overlay is replaced
        // with the persisted messages.
        void fetchTranscript({ silent: true });
      }
    });
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  // Walk every assistant turn in transcript order. Each turn may contain a
  // mix of text segments, tool calls, and spawns — render them inline so the
  // operator sees the full step-by-step waterfall, not just the prose turns.
  const allMessages = messages ?? [];
  const toolResults = collectToolResults(allMessages);
  let toolCursor = 0;
  const assistantTurns = allMessages.filter((m) => m.role === "assistant");
  // Synthesize an in-flight assistant turn from the live overlay so streaming
  // tokens + tool calls appear instantly. Only include if there's actually
  // anything live (otherwise it'd render an empty trailing bubble).
  const liveContent: TranscriptPart[] = [];
  if (liveText && liveText.length > 0) {
    liveContent.push({ type: "text", text: liveText });
  }
  for (const t of liveTools) {
    liveContent.push({ type: "toolCall", name: t.toolName, arguments: t.args, id: t.toolCallId });
  }
  const renderedTurns: TranscriptMessage[] = liveContent.length > 0
    ? [...assistantTurns, { role: "assistant", content: liveContent }]
    : assistantTurns;
  // Live tool results piggyback on the same positional queue used for fetched
  // results, so the ToolStepPill render path stays uniform.
  const liveResultsByCallId = new Map(liveTools.map((t) => [t.toolCallId, typeof t.result === "string" ? t.result : t.result ? JSON.stringify(t.result) : ""]));
  const totalSegments = renderedTurns.reduce((acc, m) => acc + segmentMessage(m).length, 0);

  if (loading && messages === null) {
    return (
      <div className="my-2 flex items-center gap-2 text-[12px] text-muted-foreground">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        Loading {displayName}'s messages…
      </div>
    );
  }

  // Hide red errors while the subagent is actively running OR while live
  // events are still flowing in. Errors during a run are almost always
  // transient races (e.g. fetch fires before the transcript file is
  // materialized on disk) — the live event subscription resolves them within
  // milliseconds, so render the friendly placeholder instead of a scary box.
  const hasLiveOverlay = (liveText && liveText.length > 0) || liveTools.length > 0;
  if (error && !isRunning && !hasLiveOverlay && totalSegments === 0) {
    return (
      <SubagentErrorNotice error={error} />
    );
  }

  if (totalSegments === 0) {
    // No segments at all — same Slack-bubble shape as a real turn so the
    // operator can still identify the agent by avatar + name. The body just
    // shows a thinking indicator or "no message" depending on run state.
    return (
      <div className="flex items-start gap-3 mt-2">
        {/* Pop only while live (a spawn warming up); re-expanding a finished
            subagent's empty transcript stays still. */}
        {avatarButton(isRunning ? "animate-avatar-pop" : "")}
        <div className="flex-1 min-w-0 pt-3">
          <div className="flex items-center gap-2">
            {nameLink}
            {isRunning && (
              <span className="inline-flex w-1.5 h-1.5 rounded-full bg-brand-icon animate-pulse [corner-shape:round]" aria-label="working" />
            )}
          </div>
          <p className="text-[13px] text-muted-foreground italic pb-3 mt-0.5">
            {isRunning ? "warming up…" : "no message produced."}
          </p>
        </div>
      </div>
    );
  }

  // Render each segment in transcript order. Text → Slack bubble; toolCall →
  // compact pill; `oc_sessions_spawn` → pill + recursive transcript for the
  // newly spawned child agent, capped at MAX_SUBAGENT_DEPTH.
  let nextSegmentSeq = 0;
  return (
    <div className="relative space-y-2 mt-2 -ml-1 pl-5 before:content-[''] before:absolute before:left-2 before:top-7 before:bottom-7 before:w-px before:bg-border">
      {renderedTurns.map((message, msgIdx) => {
        const segments = segmentMessage(message);
        const isLiveTurn = msgIdx === assistantTurns.length;
        let liveToolIdx = 0;
        // Every assistant turn MUST visibly identify which agent spoke, even
        // if their output was tool-calls only (no text). Without this, mass
        // spawns of 12 agents where some only emit tool steps would render
        // as nameless pill stacks. So when a turn has no text segments at
        // all, we synthesize a minimal header bubble (avatar + name) before
        // its tool pills.
        const hasTextSegment = segments.some((s) => s.kind === "text");
        const turnHeader = !hasTextSegment ? (
          <div key={`m${msgIdx}-header`} className="relative flex items-start gap-3 before:content-[''] before:absolute before:-left-4 before:top-6 before:w-2 before:h-2 before:rounded-full before:bg-muted-foreground/40 before:ring-[9px] before:ring-background">
            {avatarButton(avatarPopClass(message.timestamp))}
            <div className="flex-1 min-w-0 pt-3">
              <div className="flex items-center gap-2">
                {nameLink}
                {isRunning && isLiveTurn && (
                  <span className="inline-flex w-1.5 h-1.5 rounded-full bg-brand-icon animate-pulse [corner-shape:round]" aria-label="working" />
                )}
                <span className="text-[11px] text-muted-foreground italic">no message — see steps below</span>
              </div>
            </div>
          </div>
        ) : null;
        const segmentNodes = segments.map((seg, segIdx) => {
          const isLastOverall = ++nextSegmentSeq === totalSegments;
          if (seg.kind === "text") {
            return (
              <div key={`m${msgIdx}-s${segIdx}`} className="relative flex items-start gap-3 before:content-[''] before:absolute before:-left-4 before:top-6 before:w-2 before:h-2 before:rounded-full before:bg-muted-foreground/40 before:ring-[9px] before:ring-background">
                {avatarButton(avatarPopClass(message.timestamp))}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 pt-3 mb-1.5">
                    {nameLink}
                    {isRunning && isLastOverall && (
                      <span className="inline-flex w-1.5 h-1.5 rounded-full bg-brand-icon animate-pulse [corner-shape:round]" aria-label="working" />
                    )}
                  </div>
                  <div className="pb-3"><MarkdownText text={seg.text} /></div>
                </div>
              </div>
            );
          }
          // tool-call segment — consume the next positional toolResult for
          // fetched messages, or pull from the live overlay for the synthetic
          // in-flight assistant turn (always the last entry in renderedTurns).
          let resultText: string | undefined;
          if (isLiveTurn) {
            const liveTool = liveTools[liveToolIdx++];
            if (liveTool) {
              resultText = liveResultsByCallId.get(liveTool.toolCallId) || undefined;
            }
          } else {
            resultText = toolResults[toolCursor++];
          }
          const isSpawn = seg.toolName === "oc_sessions_spawn";
          let childKey: string | undefined;
          if (isSpawn) {
            const inline = seg.args && typeof seg.args.sessionKey === "string" ? (seg.args.sessionKey as string) : undefined;
            if (inline) {
              childKey = inline;
            } else if (resultText) {
              try {
                const parsed = JSON.parse(resultText);
                const key = parsed?.childSessionKey ?? parsed?.coordinationSessionKey;
                if (typeof key === "string") childKey = key;
              } catch { /* ignore */ }
            }
          }
          const childAgentId = isSpawn && seg.args && typeof seg.args.agentId === "string" ? (seg.args.agentId as string) : undefined;
          const canRecurse = isSpawn && childKey && depth < MAX_SUBAGENT_DEPTH;
          return (
            <Fragment key={`m${msgIdx}-s${segIdx}`}>
              <ToolStepPill
                toolName={seg.toolName}
                args={seg.args}
                resultText={resultText}
                isRunning={Boolean(isRunning && isLastOverall)}
              />
              {canRecurse && (
                <SubagentInlineTranscript
                  sessionKey={childKey}
                  agentId={childAgentId}
                  isRunning={isRunning}
                  depth={depth + 1}
                />
              )}
              {isSpawn && childKey && !canRecurse && (
                <div className="ml-11 text-[11px] text-muted-foreground italic">
                  Nested spawn capped at depth {MAX_SUBAGENT_DEPTH}.
                </div>
              )}
            </Fragment>
          );
        });
        return (
          <Fragment key={`m${msgIdx}`}>
            {turnHeader}
            {segmentNodes}
          </Fragment>
        );
      })}
      {/* Transparent hit-area over the rail gutter (the line + dots are CSS
          pseudo-elements and can't carry a title) so hovering the rail tells
          the operator what it is. */}
      <span
        aria-hidden
        title="subagent chat"
        className="absolute left-0 top-0 bottom-0 w-5"
      />
    </div>
  );
}

/** A settled sub-agent run whose transcript could not be read: the error on the notice surface. */
export function SubagentErrorNotice({ error }: { error: string }) {
  return (
    <Notice thread tone="danger" accent className="max-w-[680px]">
      <NoticeText>{error}</NoticeText>
    </Notice>
  );
}
