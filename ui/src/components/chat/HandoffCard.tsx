import { Fragment, useContext, useEffect, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronRight, ExternalLink, Loader2, Wrench } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useAgentList } from "@/monitors/hooks";
import { getAgentAvatarUrl, handleAvatarError } from "@/lib/agentAvatar";
import { GatewayContext } from "@/gateway/store";
import { useSubagentInline } from "@/contexts/SubagentInlineContext";
import { EasyLoader } from "@/components/EasyLoader";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

interface HandoffCardProps {
  targetAgentId: string;
  url: string;
  briefSummary: string | null;
  reason: string | null;
  isRunning: boolean;
  /**
   * The subagent's session key (e.g. `agent:jude:aa:abc-123`) — when present,
   * the card grows an inline expander that fetches the subagent's transcript
   * so the operator can read what the subagent did without leaving the parent
   * chat. Parsed upstream from `parsed.url` in thread.tsx.
   */
  subagentSessionKey?: string;
}

/**
 * Shape returned by `debug.session.read`. The gateway flattens content into an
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
  oc_sessions_list: "List sessions",
  oc_sessions_history: "Session history",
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
 * renderer consumes this positionally because the gateway's transcript format
 * doesn't carry a callId on toolResult parts to link them back.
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
    for (const raw of parts) {
      if (!raw || typeof raw !== "object") continue;
      const text = (raw as { text?: unknown }).text;
      if (typeof text !== "string") continue;
      results.push(text);
    }
  }
  return results;
}

/**
 * Pull a one-line summary out of a tool call's args for the pill — e.g. the
 * filename for `write`/`edit`, the command for `bash`, the URL for `web_fetch`.
 * Returns null when nothing useful is present so the renderer can fall back
 * to just the tool name.
 */
function describeToolArgs(toolName: string, args: Record<string, unknown> | undefined): string | null {
  if (!args || typeof args !== "object") return null;
  const pickString = (...keys: string[]): string | null => {
    for (const k of keys) {
      const v = args[k];
      if (typeof v === "string" && v.length > 0) return v;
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
    case "workspace_search":
      return pickString("query", "pattern");
    case "workspace_list_files":
      return pickString("path") ?? "/";
    default:
      // Generic fallback: first short string arg
      for (const v of Object.values(args)) {
        if (typeof v === "string" && v.length > 0 && v.length < 100) return v;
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
 * chat.
 */
function ToolStepPill({
  toolName,
  args,
  resultText,
  isRunning,
}: {
  toolName: string;
  args?: Record<string, unknown>;
  resultText?: string;
  isRunning: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = describeToolArgs(toolName, args);
  const argsJson = args ? JSON.stringify(args, null, 2) : "";
  const trimmedResult = (resultText ?? "").slice(0, 4000);

  return (
    <div className="ml-11 my-1">
      <button
        type="button"
        onClick={() => setExpanded((p) => !p)}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-muted/60 border border-border text-[11px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors cursor-pointer max-w-full"
        aria-expanded={expanded}
      >
        {isRunning ? (
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
        ) : (
          <Check className="w-3 h-3 text-muted-foreground/60 shrink-0" />
        )}
        <Wrench className="w-3 h-3 shrink-0" />
        <span className="font-semibold shrink-0">{prettyToolName(toolName)}</span>
        {summary && (
          <span className="truncate text-muted-foreground/80 font-mono text-[10.5px]">· {summary}</span>
        )}
        {(argsJson.length > 0 || trimmedResult.length > 0) && (
          expanded ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />
        )}
      </button>
      {expanded && (argsJson || trimmedResult) && (
        <div className="mt-1 rounded-md border border-border bg-card/50 p-2 max-w-[680px] space-y-2">
          {argsJson && (
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground/70 mb-1">Arguments</div>
              <pre className="text-[11px] font-mono whitespace-pre-wrap break-words text-foreground max-h-[260px] overflow-auto">{argsJson}</pre>
            </div>
          )}
          {trimmedResult && (
            <div>
              <div className="text-[10px] font-bold uppercase tracking-wide text-muted-foreground/70 mb-1">Result</div>
              <pre className="text-[11px] font-mono whitespace-pre-wrap break-words text-foreground max-h-[260px] overflow-auto">{trimmedResult}{resultText && resultText.length > trimmedResult.length ? "\n…" : ""}</pre>
            </div>
          )}
        </div>
      )}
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
 * Realtime path: subscribes to gateway `agent` events filtered by sessionKey
 * and renders deltas into a local overlay (liveText + liveTools) so tokens
 * appear the instant the gateway emits them. The initial `debug.session.read`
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
  const displayName = agent?.identity?.name || agent?.name || initialLabel || resolvedAgentId || "subagent";
  const avatarUrl = getAgentAvatarUrl(agent ?? { id: resolvedAgentId });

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

  // Live event subscription: piggyback on the gateway's "agent" event stream
  // and filter to this subagent's sessionKey. Each delta mutates a local
  // overlay so the operator sees token-by-token streaming + tool steps
  // appearing the instant the gateway emits them — no 3s polling lag.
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
      <div className="my-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-[12px] text-destructive max-w-[680px]">
        {error}
      </div>
    );
  }

  if (totalSegments === 0) {
    // No segments at all — same Slack-bubble shape as a real turn so the
    // operator can still identify the agent by avatar + name. The body just
    // shows a thinking indicator or "no message" depending on run state.
    return (
      <div className="flex items-start gap-3 mt-2">
        <img
          src={avatarUrl}
          alt={displayName}
          onError={handleAvatarError(agent ?? { name: displayName })}
          className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm"
          draggable={false}
        />
        <div className="flex-1 min-w-0 pt-3">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold text-foreground leading-tight">{displayName}</span>
            {isRunning && (
              <span className="inline-flex w-1.5 h-1.5 rounded-full bg-brand-icon animate-pulse" aria-label="working" />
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
            <img
              src={avatarUrl}
              alt={displayName}
              onError={handleAvatarError(agent ?? { name: displayName })}
              className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm"
              draggable={false}
            />
            <div className="flex-1 min-w-0 pt-3">
              <div className="flex items-center gap-2">
                <span className="text-[11px] font-bold text-foreground leading-tight">{displayName}</span>
                {isRunning && isLiveTurn && (
                  <span className="inline-flex w-1.5 h-1.5 rounded-full bg-brand-icon animate-pulse" aria-label="working" />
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
                <img
                  src={avatarUrl}
                  alt={displayName}
                  onError={handleAvatarError(agent ?? { name: displayName })}
                  className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm"
                  draggable={false}
                />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 pt-3">
                    <span className="text-[11px] font-bold text-foreground leading-tight">{displayName}</span>
                    {isRunning && isLastOverall && (
                      <span className="inline-flex w-1.5 h-1.5 rounded-full bg-brand-icon animate-pulse" aria-label="working" />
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

export function HandoffCard({ targetAgentId, url, briefSummary, reason, isRunning, subagentSessionKey }: HandoffCardProps) {
  const navigate = useNavigate();
  const agents = useAgentList();
  const gateway = useContext(GatewayContext);
  const agent = agents.find((a) => a.id === targetAgentId);

  const displayName = agent?.identity?.name || agent?.name || targetAgentId;
  const avatarUrl = getAgentAvatarUrl(agent ?? { id: targetAgentId });

  const { showInline } = useSubagentInline();
  // When inline mode is on, default the subagent transcript open so the parent
  // chat shows everything in one place. Operator can still collapse per-card.
  const [expanded, setExpanded] = useState<boolean>(() => Boolean(subagentSessionKey) && showInline);
  const [userOverride, setUserOverride] = useState(false);

  useEffect(() => {
    if (!subagentSessionKey) return;
    if (userOverride) return;
    setExpanded(showInline);
  }, [showInline, subagentSessionKey, userOverride]);

  const toggleExpanded = () => {
    setUserOverride(true);
    setExpanded((prev) => !prev);
  };

  return (
    <div className="space-y-2 max-w-full">
      <div className="inline-flex flex-wrap items-center gap-2 max-w-full">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-muted-foreground">
          <ArrowRight className="w-3.5 h-3.5 text-brand-icon" strokeWidth={2.5} />
          Delegating to
        </span>
        <span className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full bg-brand-icon/10 border border-brand-icon/30">
          <img
            src={avatarUrl}
            alt={displayName}
            onError={handleAvatarError(agent ?? { name: displayName })}
            className="w-5 h-5 rounded-full object-cover shrink-0"
            draggable={false}
          />
          <span className="text-[13px] font-bold text-foreground truncate max-w-[140px]">{displayName}</span>
          {isRunning && (
            <span className="inline-flex w-1.5 h-1.5 rounded-full bg-brand-icon animate-pulse" aria-label="working" />
          )}
        </span>
        {reason && (
          <span className="text-[12px] text-muted-foreground truncate max-w-[280px]">— {reason}</span>
        )}
        {briefSummary && (
          <span className="text-[12px] text-muted-foreground line-clamp-1 max-w-full">{briefSummary}</span>
        )}
        {subagentSessionKey && (
          <button
            type="button"
            onClick={toggleExpanded}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-brand-icon/10 text-brand-icon text-[11px] font-semibold hover:bg-brand-icon/20 transition-colors cursor-pointer"
            aria-expanded={expanded}
          >
            {expanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            {expanded ? "Hide conversation" : `Show ${displayName}'s conversation`}
          </button>
        )}
        {url && !isRunning && (
          <button
            type="button"
            onClick={() => navigate(url)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-brand-icon/10 text-brand-icon text-[11px] font-semibold hover:bg-brand-icon/20 transition-colors cursor-pointer"
            title={`Open ${displayName}'s session`}
          >
            Open
            <ExternalLink className="w-3 h-3" />
          </button>
        )}
      </div>

      {expanded && subagentSessionKey && (
        <SubagentInlineTranscript
          sessionKey={subagentSessionKey}
          agentId={targetAgentId}
          isRunning={isRunning}
        />
      )}
    </div>
  );
}

/**
 * Small chip shown above the thread that lets the operator switch between
 * "Inline subagents" (subagent transcripts auto-expanded inline in the parent
 * chat, the default) and "Parent only" (subagent activity collapsed behind a
 * pill — the original split-chat experience).
 */
export function SubagentInlineToggle() {
  const { showInline, toggle } = useSubagentInline();
  return (
    <button
      type="button"
      onClick={toggle}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors cursor-pointer border ${
        showInline
          ? "bg-brand-icon/10 text-brand-icon border-brand-icon/30 hover:bg-brand-icon/20"
          : "bg-muted text-muted-foreground border-border hover:bg-muted/70"
      }`}
      title={
        showInline
          ? "Subagent chats are expanded inline in this thread. Click to collapse them — each subagent will be replaced by a small pill that opens its own chat when tapped."
          : "Subagent chats are hidden behind pills. Click to expand them inline so you can read the back-and-forth without opening each subagent separately."
      }
    >
      <span className={`inline-flex w-1.5 h-1.5 rounded-full ${showInline ? "bg-brand-icon" : "bg-muted-foreground/50"}`} />
      {showInline ? "Subagent chats: shown" : "Subagent chats: hidden"}
    </button>
  );
}

interface HandoffArrivalCardProps {
  fromAgentId: string;
  briefText?: string | null;
}

export function HandoffArrivalCard({ fromAgentId, briefText }: HandoffArrivalCardProps) {
  const agents = useAgentList();
  const agent = agents.find((a) => a.id === fromAgentId);

  const displayName = agent?.identity?.name || agent?.name || fromAgentId;
  const avatarUrl = getAgentAvatarUrl(agent ?? { id: fromAgentId });

  return (
    <div className="flex items-start gap-3 max-w-[680px]">
      <img
        src={avatarUrl}
        alt={displayName}
        onError={handleAvatarError(agent ?? { name: displayName })}
        className="w-6 h-6 rounded-full object-cover shrink-0 mt-0.5"
        draggable={false}
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 text-[12px] leading-tight">
          <span className="font-bold text-foreground">{displayName}</span>
          <span className="text-muted-foreground">handed back</span>
        </div>
        {briefText && (
          <p className="text-[13px] text-foreground line-clamp-4 leading-snug mt-1">{briefText}</p>
        )}
      </div>
    </div>
  );
}

interface SubagentWorkingPillProps {
  agentId: string;
  label?: string;
}

export function SubagentWorkingPill({ agentId, label }: SubagentWorkingPillProps) {
  const agents = useAgentList();
  const agent = agents.find((a) => a.id === agentId);
  const displayName = agent?.identity?.name || agent?.name || agentId;
  const avatarUrl = getAgentAvatarUrl(agent ?? { id: agentId });

  return (
    <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-brand-icon/10 border border-brand-icon/30">
      <img
        src={avatarUrl}
        alt={displayName}
        onError={handleAvatarError(agent ?? { name: displayName })}
        className="w-5 h-5 rounded-full object-cover shrink-0"
        draggable={false}
      />
      <span className="text-[12px] font-semibold text-foreground">
        <span className="text-brand-icon">{displayName}</span> {label ?? "is working…"}
      </span>
      <EasyLoader size={14} className="ml-1" label={`${displayName} is working`} />
    </div>
  );
}
