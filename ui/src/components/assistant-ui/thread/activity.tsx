// Rich assistant content: reasoning, tool calls, the collapsible activity
// group that bundles them, the carbon-style claw/cli_mirror console, and the
// user_prompt tool-call wrapper.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  FileWarning,
  Loader2,
  Terminal,
  Wrench,
} from "lucide-react";
import type {
  ReasoningGroupComponent,
  ReasoningMessagePartComponent,
  ToolCallMessagePartComponent,
} from "@assistant-ui/react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { useSubagentInline } from "@/contexts/SubagentInlineContext";
import { SubagentInlineTranscript } from "@/components/chat/SubagentInline";
import {
  ToolsLoadedCard,
  parseToolsLoadResult,
  type ParsedToolsLoaded,
} from "@/components/chat/ToolsLoadedCard";
import {
  UserPromptCard,
  type UserPromptArgs,
  type UserPromptResult,
} from "@/components/chat/UserPromptCard";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { formatBytes } from "@/lib/bytes";
import { isToolResultOmission, type ToolResultOmission } from "@/lib/tool-result-omission";
import { CopyablePre, expandedStore } from "./disclosure";
import { formatModelLabel, formatTokenCount, maskSecrets } from "./utils";

/** Derive a stable key for an ActivityGroup from its parts. */
function activityGroupStableKey(parts: ActivityPart[]): string | null {
  for (const p of parts) {
    if (p.type === "tool-call" && p.toolCallId) return p.toolCallId;
  }
  return null;
}

/** Map raw gateway tool names to human-friendly labels. */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  // EasyClaw core -- filesystem
  read: "Read file",
  write: "Write file",
  edit: "Edit file",
  apply_patch: "Apply patch",
  // EasyClaw core -- runtime
  exec: "Run command",
  bash: "Run command",
  process: "Manage process",
  // EasyClaw core -- sessions (G1 fork prefixes most core tools with oc_)
  oc_sessions_list: "List sessions",
  oc_sessions_history: "Session history",
  oc_sessions_send: "Send to session",
  oc_sessions_spawn: "Spawn session",
  oc_sessions_yield: "Yield session",
  oc_session_status: "Session status",
  oc_agents_list: "List agents",
  oc_subagents: "Subagents",
  // EasyClaw core -- web (not prefixed in G1 fork)
  web_search: "Search the web",
  web_fetch: "Fetch webpage",
  // EasyClaw core -- browser
  browser: "Browser",
  // EasyClaw core -- canvas & nodes
  oc_canvas: "Canvas",
  oc_nodes: "Nodes",
  // EasyClaw core -- other
  oc_image: "Analyse image",
  oc_pdf: "Read PDF",
  oc_message: "Send message",
  oc_cron: "Manage cron",
  oc_tts: "Text to speech",
  gateway: "Gateway",
  image_generate: "Generate image",
  memory_search: "Search memory",
  memory_get: "Get memory",
  // Plugin -- job management
  job_create: "Create job",
  job_list: "List jobs",
  job_status: "Job status",
  job_run: "Run job",
  job_workspace_repair: "Repair workspace",
  // Plugin -- run management
  run_create: "Create run",
  run_start: "Start run",
  run_complete: "Complete run",
  // Plugin -- task management
  task_add: "Add task",
  task_claim: "Claim task",
  task_complete: "Complete task",
  task_fail: "Fail task",
  task_attach: "Attach to task",
  task_log: "Log to task",
  task_retry: "Retry task",
  task_link_session: "Link session to task",
  task_submit_plan: "Submit plan",
  task_approve_plan: "Approve plan",
  task_reject_plan: "Reject plan",
  // Plugin -- team communication
  teammate_message: "Message teammate",
  teammate_broadcast: "Broadcast to team",
  teammate_inbox: "Check inbox",
  user_prompt: "Ask user",
  // Plugin -- agent management
  agent_create: "Create agent",
  // Plugin -- discovery + tier management
  context_search: "Context Search",
  skills_search: "Skill Search",
  skills_load: "Load Skill",
  skills_refresh: "Refresh Skills",
  tools_search: "Tool Search",
  tools_load: "Load Tools",
  tools_list: "List Tools",
  tools_manage: "Manage Tools",
  save_memory: "Save Memory",
  // Plugin -- workspace management
  workspace_create: "Create workspace",
  workspace_list: "List workspaces",
  workspace_get: "Get workspace",
  workspace_delete: "Delete workspace",
  workspace_list_files: "List workspace files",
  workspace_read_file: "Read workspace file",
  workspace_write_file: "Write workspace file",
  workspace_search: "Search workspace",
  workspace_show: "Show workspace",
};

function friendlyToolName(raw: string): string {
  // The oc_ namespace prefix is plumbing, not meaning: "oc_agent_chat"
  // reads as "Agent Chat", not "Oc Agent Chat". Dictionary entries are
  // keyed on the full raw name, so strip only on the fallback path.
  const display = TOOL_DISPLAY_NAMES[raw] ?? raw.replace(/^oc_/, "").replace(/_/g, " ");
  // Title Case every word so dictionary entries and unknown-tool fallbacks
  // render uniformly (e.g. "flow runs get" -> "Flow Runs Get",
  // "Complete run" -> "Complete Run"). Only touches the first letter of each
  // word, so existing acronyms like "PDF" stay uppercase.
  return display.replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Carbon-style console panel for claw-code (clawcode) runs. Rendered in place
 * of the generic tool result when an `exec` call runs `claw-stream` / `claw`
 * via the proxy model. Shows the milestone lines the wrapper emits
 * (`claw → <tool>`, `claw ✓ <tool>`, `claw: ...`) and the final envelope,
 * colour-coded, in a scrolling console that sticks to the bottom (smart-scroll)
 * unless the operator scrolls up. Populates as the tool result arrives.
 */
// Carbon charcoal — matches the operator's requested console colour. Single
// source of truth so it's a one-line change to retint.
const CLAW_CONSOLE_BG = "#22272e";
const CLAW_CONSOLE_HEADER_BG = "#2d333b";

function extractClawPrompt(command: string): string {
  const m = command.match(/prompt\s+(['"])([\s\S]*?)\1/);
  return m ? m[2] : "";
}

/** Heuristic: is this exec call running the claw CLI? */
function isClawExec(toolName: string, command: string): boolean {
  if (!command) return false;
  const isExec = toolName === "exec" || toolName === "oc_exec" || toolName.endsWith("exec");
  if (!isExec) return false;
  return command.includes("claw-stream") || /\bclaw\b[^\n|&;]*--model/.test(command);
}

function clawLineClass(line: string): string {
  if (line.startsWith("claw →")) return "text-cyan-300";
  if (line.startsWith("claw ✓")) return "text-emerald-400";
  if (line.startsWith("claw ✗")) return "text-red-400";
  if (line.startsWith("=== claw exited")) return "text-amber-300";
  if (line.startsWith("claw:")) return "text-gray-100";
  if (line.startsWith("===")) return "text-gray-500";
  return "text-gray-400";
}

const ClawConsole = ({
  command,
  result,
  isRunning,
}: {
  command: string;
  result?: unknown;
  isRunning?: boolean;
}) => {
  const prompt = extractClawPrompt(command);
  // claw runs read as "clawcode on <prompt>"; any other cli_mirror command
  // reads as "cli_mirror · <command head>".
  const isClaw = /\bclaw(-stream)?\b/.test(command);
  const label = isClaw ? "clawcode" : "cli_mirror";
  const detail = prompt || (command ? command.replace(/\s+/g, " ").slice(0, 80) : "");
  const text =
    result == null ? "" : typeof result === "string" ? result : JSON.stringify(result, null, 2);
  const lines = useMemo(() => maskSecrets(text).split(/\r?\n/), [text]);

  // Smart scroll: stick to the bottom unless the operator has scrolled up.
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  }, []);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [lines.length, isRunning]);

  return (
    <div
      className="my-2 rounded-lg overflow-hidden border border-black/40 shadow-sm"
      style={{ background: CLAW_CONSOLE_BG }}
    >
      <div
        className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium border-b border-white/10"
        style={{ background: CLAW_CONSOLE_HEADER_BG }}
      >
        <Terminal className="w-3.5 h-3.5 text-gray-300 shrink-0" />
        <span className="text-gray-100">{label}</span>
        {detail && (
          <>
            <span className="text-gray-500 shrink-0">{isClaw ? "on" : "·"}</span>
            <span className="text-gray-300 truncate" title={detail}>
              {detail}
            </span>
          </>
        )}
        {isRunning && <Loader2 className="w-3 h-3 animate-spin text-gray-400 ml-auto shrink-0" />}
      </div>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="px-3 py-2 font-mono text-[12px] leading-relaxed overflow-y-auto overflow-x-auto"
        style={{ maxHeight: 400 }}
      >
        {lines.map((line, i) => (
          <div key={i} className={`whitespace-pre-wrap break-words ${clawLineClass(line)}`}>
            {line || " "}
          </div>
        ))}
        {isRunning && lines.length === 0 && <div className="text-gray-500">claw starting…</div>}
      </div>
    </div>
  );
};

/** Successful tools_load results are platform plumbing, not diagnostic JSON. */
const ToolsLoadDetail = ({
  loaded,
  className = "",
}: {
  loaded: ParsedToolsLoaded;
  className?: string;
}) => (
  <details className={`group/tool ${className}`}>
    <summary className="flex cursor-pointer select-none items-center gap-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground list-none [&::-webkit-details-marker]:hidden">
      <ChevronRight className="h-3 w-3 transition-transform group-open/tool:rotate-90" />
      <Wrench className="h-3 w-3" />
      <span>Load Tools</span>
      <Check className="h-3 w-3 text-muted-foreground/50" />
    </summary>
    <div className="ml-5 pb-1 pt-1">
      <ToolsLoadedCard
        toolsets={loaded.toolsets}
        tools={loaded.tools}
        bumpsRemaining={loaded.bumpsRemaining}
        align="start"
      />
    </div>
  </details>
);

const ToolResultOmissionNotice = ({ omission }: { omission: ToolResultOmission }) => {
  const size = omission.bytes === undefined ? "" : formatBytes(omission.bytes);
  return (
    <div
      role="note"
      className="mt-1 flex items-start gap-2 rounded-md border border-border bg-muted/50 px-2.5 py-2 text-muted-foreground"
    >
      <FileWarning aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
      <div className="min-w-0">
        <p className="text-xs font-medium text-foreground">Large result not displayed</p>
        <p className="mt-0.5 text-[11px] leading-relaxed">
          {size
            ? `The complete ${size} result is still stored in the session transcript. It was not loaded here to keep this chat responsive.`
            : "The complete result is still stored in the session transcript. It was not loaded here to keep this chat responsive."}
        </p>
      </div>
    </div>
  );
};

/** Inline tool call detail (shown inside the expanded activity group). */
const ToolCallDetail = ({
  toolName,
  args,
  result,
  isRunning,
  isError,
}: {
  toolName: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isRunning?: boolean;
  isError?: boolean;
}) => {
  const omission = isToolResultOmission(result) ? result : null;
  const loadedTools =
    toolName === "tools_load" && !isError && !omission ? parseToolsLoadResult(result) : null;
  if (loadedTools) return <ToolsLoadDetail loaded={loadedTools} />;

  // cli_mirror runs (and claw via exec) get the carbon console panel instead
  // of the generic args/result disclosure.
  const command = typeof args?.command === "string" ? args.command : "";
  const tailFile = typeof args?.tailFile === "string" ? args.tailFile : "";
  const isCliMirror = toolName === "cli_mirror" || toolName.endsWith("cli_mirror");
  if (!omission && (isCliMirror || isClawExec(toolName, command))) {
    return <ClawConsole command={command || tailFile} result={result} isRunning={isRunning} />;
  }

  const argsText =
    args && Object.keys(args).length > 0 ? maskSecrets(JSON.stringify(args, null, 2)) : "";
  const resultText =
    result != null
      ? maskSecrets(typeof result === "string" ? result : JSON.stringify(result, null, 2))
      : "";

  return (
    <details className="group/tool">
      <summary className="flex items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground transition-colors list-none [&::-webkit-details-marker]:hidden py-0.5">
        <ChevronRight className="w-3 h-3 transition-transform group-open/tool:rotate-90" />
        <Wrench className="w-3 h-3" />
        <span>{friendlyToolName(toolName)}</span>
        {isRunning && <Loader2 className="w-3 h-3 animate-spin" />}
        {isError && <span className="text-destructive text-[11px]">failed</span>}
        {omission && (
          <span className="flex items-center gap-1 text-[11px]">
            <FileWarning aria-hidden="true" className="h-3 w-3" />
            result not displayed
          </span>
        )}
        {!isRunning && !isError && !omission && (
          <Check className="w-3 h-3 text-muted-foreground/50" />
        )}
      </summary>
      <div className="ml-5 space-y-1 text-xs pb-1">
        {argsText && (
          <details className="group/args" open>
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground list-none [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1">
                <ChevronRight className="w-2.5 h-2.5 transition-transform group-open/args:rotate-90" />
                args
              </span>
            </summary>
            <CopyablePre
              text={argsText}
              className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px]"
            />
          </details>
        )}
        {(omission || resultText) && (
          <details className="group/result" open>
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground list-none [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1">
                <ChevronRight className="w-2.5 h-2.5 transition-transform group-open/result:rotate-90" />
                result
              </span>
            </summary>
            {omission ? (
              <ToolResultOmissionNotice omission={omission} />
            ) : (
              <CopyablePre
                text={resultText}
                className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px] max-h-[200px] overflow-y-auto"
              />
            )}
          </details>
        )}
      </div>
    </details>
  );
};

/** Inline reasoning detail (shown inside the expanded activity group). */
const ReasoningDetail = ({ text }: { text: string }) => (
  <details className="group/reason">
    <summary className="flex items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground transition-colors list-none [&::-webkit-details-marker]:hidden py-0.5">
      <ChevronRight className="w-3 h-3 transition-transform group-open/reason:rotate-90" />
      <Brain className="w-3 h-3" />
      <span>Reasoning</span>
    </summary>
    <div className="ml-5 border-l-2 border-muted pl-3 pb-1">
      <div className="prose prose-sm dark:prose-invert max-w-none text-muted-foreground prose-p:my-0.5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
        <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>{maskSecrets(text)}</ReactMarkdown>
      </div>
    </div>
  </details>
);

export interface ActivityPart {
  type: "tool-call" | "reasoning";
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  text?: string;
  isRunning?: boolean;
}

/**
 * Scan an activity group for an `oc_sessions_spawn` call and return the
 * spawned subagent's `sessionKey` + `agentId` so the parent chat can render
 * its transcript inline. Looks first at the args (the canonical key passed in
 * by the parent), and falls back to parsing `childSessionKey` out of the JSON
 * result if the args version is missing.
 */
function findSpawnedSubagent(
  parts: ActivityPart[],
): { sessionKey: string; agentId?: string; isRunning?: boolean } | null {
  for (const p of parts) {
    if (p.type !== "tool-call") continue;
    if (p.toolName !== "oc_sessions_spawn") continue;
    const args = (p.args ?? {}) as { sessionKey?: string; agentId?: string; label?: string };
    let sessionKey = typeof args.sessionKey === "string" ? args.sessionKey : undefined;
    const agentId = typeof args.agentId === "string" ? args.agentId : undefined;
    if (!sessionKey && p.result) {
      try {
        const parsed =
          typeof p.result === "string"
            ? JSON.parse(p.result)
            : (p.result as { childSessionKey?: string });
        if (parsed && typeof parsed.childSessionKey === "string")
          sessionKey = parsed.childSessionKey;
      } catch {
        /* ignore */
      }
    }
    if (sessionKey) return { sessionKey, agentId, isRunning: p.isRunning };
  }
  return null;
}

export const ActivityGroup = ({
  parts,
  isActive,
  model,
  usage,
}: {
  parts: ActivityPart[];
  isActive: boolean;
  model?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}) => {
  const { showInline } = useSubagentInline();
  const spawned = findSpawnedSubagent(parts);
  const stableKey = activityGroupStableKey(parts);
  const [expanded, setExpandedRaw] = useState(() =>
    stableKey ? (expandedStore.get(stableKey) ?? false) : false,
  );
  const setExpanded = useCallback(
    (next: boolean) => {
      setExpandedRaw(next);
      if (stableKey) expandedStore.set(stableKey, next);
    },
    [stableKey],
  );

  // Sync from store when stableKey appears or changes (e.g. first tool call
  // ID arrives after an initial mount with no key).
  useEffect(() => {
    if (stableKey && expandedStore.has(stableKey)) {
      setExpandedRaw(expandedStore.get(stableKey)!);
    }
  }, [stableKey]);

  // cli_mirror (and claw-via-exec) runs are lifted OUT of the collapsible
  // activity panel and rendered as standalone, always-open carbon consoles
  // (below) so the operator sees them immediately — not buried inside the
  // tools disclosure. Everything else stays in the activity box.
  const isCliMirrorPart = (p: ActivityPart): boolean => {
    if (p.type !== "tool-call") return false;
    const cmd = typeof p.args?.command === "string" ? p.args.command : "";
    const tn = p.toolName ?? "";
    return tn === "cli_mirror" || tn.endsWith("cli_mirror") || isClawExec(tn, cmd);
  };
  const cliMirrorParts = parts.filter(isCliMirrorPart);
  const boxParts = parts.filter((p) => !isCliMirrorPart(p));

  const tools = boxParts.filter((p) => p.type === "tool-call");
  const reasoning = boxParts.filter((p) => p.type === "reasoning");
  const runningTools = tools.filter((t) => t.isRunning);
  const failedTools = tools.filter((t) => t.isError);
  const doneTools = tools.filter((t) => !t.isRunning && !t.isError);
  const omittedResults = tools.filter((t) => isToolResultOmission(t.result));
  // If the group held only cli_mirror runs, drop the activity box entirely.
  const showBox = boxParts.some(
    (p) => p.type === "tool-call" || (p.type === "reasoning" && p.text),
  );

  // Build summary line -- collapse all tools into one deduped list
  const summaryParts: string[] = [];
  if (tools.length > 0) {
    const counts = new Map<string, number>();
    for (const t of tools) {
      const name = friendlyToolName(t.toolName ?? "tool");
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    summaryParts.push(
      [...counts.entries()].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(" · "),
    );
  }
  if (failedTools.length > 0) {
    summaryParts.push(`${failedTools.length} failed`);
  }
  if (omittedResults.length > 0) {
    summaryParts.push(
      `${omittedResults.length} result${omittedResults.length === 1 ? "" : "s"} not displayed`,
    );
  }
  if (reasoning.length > 0) {
    summaryParts.push(isActive ? "Reasoning..." : "Reasoned");
  }
  const summary = summaryParts.join(" · ") || (isActive ? "Working..." : "Activity");

  return (
    <div className="contents">
      {/* Standalone, always-open carbon consoles for cli_mirror / claw runs --
        outside the collapsible tools panel so they're immediately visible. */}
      {cliMirrorParts.map((part, i) => (
        <ClawConsole
          key={part.toolCallId ?? `cli-${i}`}
          command={
            (typeof part.args?.command === "string" ? part.args.command : "") ||
            (typeof part.args?.tailFile === "string" ? part.args.tailFile : "")
          }
          result={part.result}
          isRunning={part.isRunning}
        />
      ))}
      {showBox && (
        <div
          className={`my-2 rounded-lg overflow-hidden ${isActive ? "border-pulse" : "border-2 border-border"}`}
        >
          <button
            type="button"
            onClick={() => setExpanded(!expanded)}
            className="relative z-[1] w-full flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
          >
            {isActive ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            ) : (
              <Check className="w-3.5 h-3.5 shrink-0 text-muted-foreground/50" />
            )}
            <span className="truncate flex-1 text-left">{summary}</span>
            {tools.length > 0 && (
              <span className="shrink-0 flex items-center gap-1">
                <Wrench className="w-3 h-3" />
                <span className="tabular-nums">{tools.length}</span>
              </span>
            )}
            {expanded ? (
              <ChevronDown className="w-3.5 h-3.5 shrink-0" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 shrink-0" />
            )}
          </button>
          {expanded && (
            <div className="relative z-[1] px-3 pb-2 space-y-0.5">
              {boxParts.map((part, i) => {
                if (part.type === "tool-call") {
                  return (
                    <ToolCallDetail
                      key={part.toolCallId ?? i}
                      toolName={part.toolName ?? "unknown"}
                      args={part.args}
                      result={part.result}
                      isRunning={part.isRunning}
                      isError={part.isError}
                    />
                  );
                }
                if (part.type === "reasoning" && part.text) {
                  return <ReasoningDetail key={`r-${i}`} text={part.text} />;
                }
                return null;
              })}
              {(model || usage) && (
                <div className="flex items-center gap-2 pt-1.5 mt-1 border-t border-border text-[11px] text-muted-foreground/70">
                  {model && <span>{formatModelLabel(model, true)}</span>}
                  {usage &&
                    (() => {
                      const parts: string[] = [];
                      if (usage.input) parts.push(`${formatTokenCount(usage.input)} in`);
                      if (usage.output) parts.push(`${formatTokenCount(usage.output)} out`);
                      if (usage.cacheRead) parts.push(`${formatTokenCount(usage.cacheRead)} cache`);
                      return parts.length > 0 ? <span>{parts.join(" · ")}</span> : null;
                    })()}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {showInline && spawned && (
        <SubagentInlineTranscript
          sessionKey={spawned.sessionKey}
          agentId={spawned.agentId}
          isRunning={spawned.isRunning || isActive}
        />
      )}
    </div>
  );
};

/* Wrapper that connects UserPromptCard to the chat sendMessage. */
export const UserPromptCardWrapper = ({
  args,
  toolCallId,
  result,
  isRunning,
  agentId,
}: {
  args: Record<string, unknown>;
  /** Stable tool-call id, used as the dedup key for submitted state (#33). */
  toolCallId?: string;
  result: unknown;
  isRunning: boolean;
  /** Passed through to the vault so owner agents get the 15-min TTL. */
  agentId?: string;
}) => {
  const { sendMessage } = useChatComposer();
  const gateway = useGateway();
  const { enabled: projectsEnabled, selectedProjectId } = useProject();

  // Parse the tool result if it's a JSON string
  const parsedResult = useMemo(() => {
    if (!result) return undefined;
    if (typeof result === "object") return result as Record<string, unknown>;
    if (typeof result === "string") {
      try {
        return JSON.parse(result) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }, [result]);

  const handleSubmit = useCallback(
    (text: string, displayText: string) => {
      void sendMessage(text, undefined, undefined, displayText);
    },
    [sendMessage],
  );

  return (
    <UserPromptCard
      args={args as unknown as UserPromptArgs}
      toolCallId={toolCallId}
      result={parsedResult as UserPromptResult | undefined}
      isRunning={isRunning}
      onSubmit={handleSubmit}
      gatewayHttpBaseUrl={gateway.httpBaseUrl}
      gatewayHttpToken={gateway.token /* secret-scan-ok */}
      agentId={agentId}
      projectId={projectsEnabled ? selectedProjectId : undefined}
    />
  );
};

// Keep these for assistant-ui's component system (used as fallback)
const ReasoningPart: ReasoningMessagePartComponent = ({ text, status }) => {
  const isThinking = status?.type === "running";
  return (
    <details className="my-2 group">
      <summary className="flex items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground transition-colors list-none [&::-webkit-details-marker]:hidden">
        <ChevronRight className="w-3 h-3 transition-transform group-open:rotate-90" />
        <Brain className="w-3.5 h-3.5" />
        <span>{isThinking ? "Reasoning..." : "Reasoning"}</span>
        {isThinking && <Loader2 className="w-3 h-3 animate-spin" />}
      </summary>
      <div className="mt-1 border-l-2 border-muted pl-3">
        <div className="prose prose-base dark:prose-invert max-w-none text-muted-foreground prose-p:my-1 prose-p:leading-relaxed [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
          <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>{text}</ReactMarkdown>
        </div>
      </div>
    </details>
  );
};

const ReasoningGroup: ReasoningGroupComponent = ({ children }) => (
  <div className="my-1">{children}</div>
);

const ToolCallPart: ToolCallMessagePartComponent = ({ toolName, args, result, status }) => {
  const isRunning = status?.type === "running";
  const isError = status?.type === "incomplete" && status.reason === "error";
  const omission = isToolResultOmission(result) ? result : null;
  const loadedTools =
    toolName === "tools_load" && !isError && !omission ? parseToolsLoadResult(result) : null;
  if (loadedTools) {
    return <ToolsLoadDetail loaded={loadedTools} className="my-2" />;
  }
  return (
    <details className="my-2 group">
      <summary className="flex items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground transition-colors list-none [&::-webkit-details-marker]:hidden">
        <ChevronRight className="w-3 h-3 transition-transform group-open:rotate-90" />
        <Wrench className="w-3.5 h-3.5" />
        <span>{friendlyToolName(toolName)}</span>
        {isRunning && <Loader2 className="w-3 h-3 animate-spin" />}
        {isError && <span className="text-destructive text-[11px]">failed</span>}
        {omission && <span className="text-[11px]">result not displayed</span>}
      </summary>
      <div className="mt-1 ml-5 space-y-1 text-xs">
        {args && Object.keys(args).length > 0 && (
          <details className="group/args" open>
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground list-none [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1">
                <ChevronRight className="w-2.5 h-2.5 transition-transform group-open/args:rotate-90" />
                args
              </span>
            </summary>
            <CopyablePre
              text={JSON.stringify(args, null, 2)}
              className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px]"
            />
          </details>
        )}
        {result != null && (
          <details className="group/result" open>
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground list-none [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1">
                <ChevronRight className="w-2.5 h-2.5 transition-transform group-open/result:rotate-90" />
                result
              </span>
            </summary>
            {omission ? (
              <ToolResultOmissionNotice omission={omission} />
            ) : (
              <CopyablePre
                text={typeof result === "string" ? result : JSON.stringify(result, null, 2)}
                className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px] max-h-[200px] overflow-y-auto"
              />
            )}
          </details>
        )}
      </div>
    </details>
  );
};

// Retained fallbacks for assistant-ui's component system. Referenced by name
// here so they survive tree-shaking and "unused" lint passes even though the
// thread renders activity groups directly.
export const _fallbackParts = { ReasoningPart, ReasoningGroup, ToolCallPart };
