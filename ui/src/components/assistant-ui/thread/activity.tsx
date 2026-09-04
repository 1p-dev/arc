// Rich assistant content: the tool and reasoning detail panels the progress
// log opens to, the carbon-style claw/cli_mirror console, and the user_prompt
// tool-call wrapper. Which step is on now, and the order they happened in,
// live in ProgressLine and ProgressLog; this module renders one step's detail.

import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  Brain,
  Check,
  ChevronRight,
  FileWarning,
  Loader2,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import type {
  ReasoningGroupComponent,
  ReasoningMessagePartComponent,
  ToolCallMessagePartComponent,
} from "@assistant-ui/react";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { ToolsLoadedCard, parseToolsLoadResult } from "@/components/chat/ToolsLoadedCard";
import {
  UserPromptCard,
  type UserPromptArgs,
  type UserPromptResult,
} from "@/components/chat/UserPromptCard";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { isToolResultOmission } from "@/lib/tool-result-omission";
import { friendlyToolName } from "@/lib/tool-names";
import { isClawExec } from "@/lib/progress-entries";
import { ChatHistoryOmissionNotice } from "@/components/chat/ChatHistoryOmissionNotice";
import { CopyablePre } from "./disclosure";
import { ActivityDetail } from "./ActivityDetail";
import { maskSecrets } from "./utils";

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

function clawLineClass(line: string): string {
  if (line.startsWith("claw →")) return "text-cyan-300";
  if (line.startsWith("claw ✓")) return "text-emerald-400";
  if (line.startsWith("claw ✗")) return "text-red-400";
  if (line.startsWith("=== claw exited")) return "text-amber-300";
  if (line.startsWith("claw:")) return "text-gray-100";
  if (line.startsWith("===")) return "text-gray-500";
  return "text-gray-400";
}

export const ClawConsole = ({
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

/** One tool call's detail (a row of the progress log). */
export const ToolCallDetail = ({
  toolName,
  label,
  args,
  result,
  isRunning,
  isError,
}: {
  toolName: string;
  /** The row's words; defaults to the tool's friendly name. */
  label?: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isRunning?: boolean;
  isError?: boolean;
}) => {
  const omission = isToolResultOmission(result) ? result : null;
  const loadedTools =
    toolName === "tools_load" && !isError && !omission ? parseToolsLoadResult(result) : null;
  if (loadedTools) return <ToolsLoadedCard {...loadedTools} />;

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
        <span className="min-w-0 truncate">{label ?? friendlyToolName(toolName)}</span>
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
              <ChatHistoryOmissionNotice
                subject="result"
                bytes={omission.bytes}
                className="mt-1"
              />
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

/** One reasoning block's detail (a row of the progress log). */
export const ReasoningDetail = ({
  text,
  icon = Brain,
  label = "Reasoning",
}: {
  text: string;
  icon?: LucideIcon;
  label?: string;
}) => (
  <ActivityDetail icon={icon} label={label}>
    <div className="prose prose-sm dark:prose-invert max-w-none text-muted-foreground prose-p:my-0.5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>{maskSecrets(text)}</ReactMarkdown>
    </div>
  </ActivityDetail>
);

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
  // A read, so the scope: under All projects it is undefined and the card
  // takes no project, which is what the vault import expects there. Reading
  // selectedProjectId here logged a warning on every card rendered under All
  // projects.
  const { enabled: projectsEnabled, scopeProjectId } = useProject();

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
      projectId={projectsEnabled ? scopeProjectId : undefined}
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
    return <ToolsLoadedCard {...loadedTools} className="my-2" />;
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
              <ChatHistoryOmissionNotice
                subject="result"
                bytes={omission.bytes}
                className="mt-1"
              />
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
