// Rich assistant content: the tool and reasoning detail panels the progress
// log opens to, the carbon-style cli_mirror console, and the wrapper that
// draws an old user_prompt call from history. Which step is on now, and the order they happened in,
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
import { isToolResultOmission } from "@/lib/tool-result-omission";
import { friendlyToolName } from "@/lib/tool-names";
import { isConsoleTool } from "@/lib/progress-entries";
import { ChatHistoryOmissionNotice } from "@/components/chat/ChatHistoryOmissionNotice";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";
import { CopyablePre } from "./disclosure";
// Collapsibles rather than <details>: a body opens and closes as a whole, never appearing at once (the operator's
// principles of 25 Nov 2026, "expand and collapse never jump").
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ActivityDetail } from "./ActivityDetail";
import { maskSecrets } from "./utils";

/**
 * Carbon-style console panel for cli_mirror runs. Rendered in place of the
 * generic tool result, it shows the mirrored output in a scrolling console
 * that sticks to the bottom (smart-scroll) unless the operator scrolls up.
 * Populates as the tool result arrives.
 */
import { CONSOLE_BG, CONSOLE_HEADER_BG } from "./console-theme";

export const CliConsole = ({
  command,
  result,
  isRunning,
}: {
  command: string;
  result?: unknown;
  isRunning?: boolean;
}) => {
  // Reads as "cli_mirror · <command head>".
  const detail = command ? maskSecrets(command).replace(/\s+/g, " ").slice(0, 80) : "";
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
      style={{ background: CONSOLE_BG }}
    >
      <div
        className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium border-b border-white/10"
        style={{ background: CONSOLE_HEADER_BG }}
      >
        <Terminal className="w-3.5 h-3.5 text-gray-300 shrink-0" />
        <span className="text-gray-100">cli_mirror</span>
        {detail && (
          <>
            <span className="text-gray-500 shrink-0">·</span>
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
          <div key={i} className="whitespace-pre-wrap break-words text-gray-400">
            {line || " "}
          </div>
        ))}
        {isRunning && lines.length === 0 && <div className="text-gray-500">starting…</div>}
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

  // cli_mirror runs get the carbon console panel instead of the generic
  // args/result disclosure.
  if (!omission && isConsoleTool(toolName)) {
    const command = typeof args?.command === "string" ? args.command : "";
    const tailFile = typeof args?.tailFile === "string" ? args.tailFile : "";
    return <CliConsole command={command || tailFile} result={result} isRunning={isRunning} />;
  }

  const argsText =
    args && Object.keys(args).length > 0 ? maskSecrets(JSON.stringify(args, null, 2)) : "";
  const resultText =
    result != null
      ? maskSecrets(typeof result === "string" ? result : JSON.stringify(result, null, 2))
      : "";

  return (
    <Collapsible className="group/tool">
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground transition-colors py-0.5 text-left">
        <ChevronRight className="w-3 h-3 transition-transform group-data-[state=open]/tool:rotate-90" />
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
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="ml-5 space-y-1 text-xs pb-1">
          {argsText && (
            <Collapsible className="group/args" defaultOpen>
              <CollapsibleTrigger className="block cursor-pointer text-muted-foreground hover:text-foreground text-left">
                <span className="flex items-center gap-1">
                  <ChevronRight className="w-2.5 h-2.5 transition-transform group-data-[state=open]/args:rotate-90" />
                  args
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <CopyablePre
                  text={argsText}
                  className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px]"
                />
              </CollapsibleContent>
            </Collapsible>
          )}
          {(omission || resultText) && (
            <Collapsible className="group/result" defaultOpen>
              <CollapsibleTrigger className="block cursor-pointer text-muted-foreground hover:text-foreground text-left">
                <span className="flex items-center gap-1">
                  <ChevronRight className="w-2.5 h-2.5 transition-transform group-data-[state=open]/result:rotate-90" />
                  result
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent>
                {omission ? (
                  <ChatHistoryOmissionNotice
                    subject="result"
                    bytes={omission.bytes}
                    className="mt-1"
                  />
                ) : (
                  <CopyablePre
                    text={resultText}
                    sizeBadge
                    className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px] max-h-[200px] overflow-y-auto"
                  />
                )}
              </CollapsibleContent>
            </Collapsible>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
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
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={OUTSIDE_LINK_COMPONENTS}>{maskSecrets(text)}</ReactMarkdown>
    </div>
  </ActivityDetail>
);

/* Wrapper that draws an old user_prompt call from history, read-only. */
export const UserPromptCardWrapper = ({ args, result }: { args: Record<string, unknown>; result: unknown }) => {
  // The tool result as persisted: an object, or a JSON string.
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

  return <UserPromptCard args={args as UserPromptArgs} result={parsedResult as UserPromptResult | undefined} />;
};

// Keep these for assistant-ui's component system (used as fallback)
const ReasoningPart: ReasoningMessagePartComponent = ({ text, status }) => {
  const isThinking = status?.type === "running";
  return (
    <Collapsible className="my-2 group">
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground transition-colors text-left">
        <ChevronRight className="w-3 h-3 transition-transform group-data-[state=open]:rotate-90" />
        <Brain className="w-3.5 h-3.5" />
        <span>{isThinking ? "Reasoning..." : "Reasoning"}</span>
        {isThinking && <Loader2 className="w-3 h-3 animate-spin" />}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-1 border-l-2 border-muted pl-3">
          <div className="prose prose-base dark:prose-invert max-w-none text-muted-foreground prose-p:my-1 prose-p:leading-relaxed [&>*:first-child]:mt-0 [&>*:last-child]:mb-0">
            <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={OUTSIDE_LINK_COMPONENTS}>{text}</ReactMarkdown>
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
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
    <Collapsible className="my-2 group">
      <CollapsibleTrigger className="flex w-full items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground transition-colors text-left">
        <ChevronRight className="w-3 h-3 transition-transform group-data-[state=open]:rotate-90" />
        <Wrench className="w-3.5 h-3.5" />
        <span>{friendlyToolName(toolName)}</span>
        {isRunning && <Loader2 className="w-3 h-3 animate-spin" />}
        {isError && <span className="text-destructive text-[11px]">failed</span>}
        {omission && <span className="text-[11px]">result not displayed</span>}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-1 ml-5 space-y-1 text-xs">
          {args && Object.keys(args).length > 0 && (
            <Collapsible className="group/args" defaultOpen>
              <CollapsibleTrigger className="block cursor-pointer text-muted-foreground hover:text-foreground text-left">
                <span className="flex items-center gap-1">
                  <ChevronRight className="w-2.5 h-2.5 transition-transform group-data-[state=open]/args:rotate-90" />
                  args
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent>
                <CopyablePre
                  text={JSON.stringify(args, null, 2)}
                  className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px]"
                />
              </CollapsibleContent>
            </Collapsible>
          )}
          {result != null && (
            <Collapsible className="group/result" defaultOpen>
              <CollapsibleTrigger className="block cursor-pointer text-muted-foreground hover:text-foreground text-left">
                <span className="flex items-center gap-1">
                  <ChevronRight className="w-2.5 h-2.5 transition-transform group-data-[state=open]/result:rotate-90" />
                  result
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent>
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
              </CollapsibleContent>
            </Collapsible>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
};

// Retained fallbacks for assistant-ui's component system. Referenced by name
// here so they survive tree-shaking and "unused" lint passes even though the
// thread renders activity groups directly.
export const _fallbackParts = { ReasoningPart, ReasoningGroup, ToolCallPart };
