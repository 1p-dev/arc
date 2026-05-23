import { ThreadPrimitive, ComposerPrimitive, MessagePrimitive, AttachmentPrimitive, useMessage } from "@assistant-ui/react";
import type {
  ReasoningMessagePartComponent,
  ReasoningGroupComponent,
  ToolCallContentPartComponent,
} from "@assistant-ui/react";
import type { Element as HastElement } from "hast";
import { useAui, useAuiState } from "@assistant-ui/store";
import { Activity, ArrowUp, AudioLines, Bell, Brain, Check, CheckCircle, ChevronDown, ChevronRight, Clipboard, ClipboardList, Clock, Copy, Download, FileText, Folder, GitFork, GripVertical, Image, ImageOff, Loader2, Mic, MoreHorizontal, Paperclip, Pause, Pencil, Play, Plus, RefreshCw, RotateCcw, Square, Terminal, Trash2, Wrench, X } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { toast } from "sonner";
import { Link } from "react-router-dom";
import {
  Children,
  createContext,
  isValidElement,
  useContext,
  type ComponentPropsWithoutRef,
  type ChangeEvent,
  type CSSProperties,
  type FormEvent,
  type PointerEvent,
  type HTMLAttributes,
  type ReactNode,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ModelMenuPopover } from "@/components/chat/ModelMenuPopover";
import VoiceOrb from "@/components/voice/VoiceOrb";
import { useVoiceEnabled } from "@/gateway/voiceGatewayApi";
import FlowingRope from "@/components/FlowingRope";
import { SlashCommandPalette } from "@/components/chat/SlashCommandPalette";
import { AudioRecorder } from "@/components/chat/AudioRecorder";
import { AudioMessagePart } from "@/components/chat/AudioMessagePart";
import { Progress } from "@/components/ui/progress";
import { useAudioRecorder } from "@/hooks/useAudioRecorder";
import { useIsMobile } from "@/hooks/use-mobile";
import { useAudioRecording } from "@/contexts/AudioRecordingContext";
import { useVoiceSettings } from "@/contexts/VoiceSettingsContext";
import { cn } from "@/lib/utils";
import { describeChatAttachmentUploadError } from "@/lib/chat-attachment-store";
import { useChatComposer, useChatUploadProgress, useMessageWindow } from "@/components/assistant-ui/AgentRuntimeProvider";
import { UserPromptCard, type UserPromptArgs, type UserPromptResult } from "@/components/chat/UserPromptCard";
import { HandoffCard, HandoffArrivalCard, SubagentInlineToggle, SubagentInlineTranscript } from "@/components/chat/HandoffCard";
import { useSubagentInline } from "@/contexts/SubagentInlineContext";
import { ToolsLoadedCard, parseToolsLoadedMarker } from "@/components/chat/ToolsLoadedCard";
import { WorkerTaskInitCard, parseWorkerTaskInitMarker } from "@/components/chat/WorkerTaskInitCard";
import { TaskEventCard, parseTaskEventMarker } from "@/components/chat/TaskEventCard";
import { GatewayRestartCard, parseGatewayRestartMarker } from "@/components/chat/GatewayRestartCard";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import type { ChatContentBlock, RawChatMessage } from "@/lib/message-converter";
import ReactMarkdown from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import mime from "mime";
import { useGateway } from "@/gateway/hooks";
import FileViewer from "@/components/workspace/FileViewer";
import { useAgentList } from "@/monitors/hooks";
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";

const mediaSanitizeSchema = {
  ...defaultSchema,
  tagNames: [
    ...(defaultSchema.tagNames ?? []),
    "video",
    "audio",
    "source",
    "iframe",
    "figure",
    "figcaption",
  ],
  attributes: {
    ...defaultSchema.attributes,
    video: ["controls", "src", "width", "height", "style", "preload", "poster", "playsinline", "muted", "loop", "autoplay"],
    audio: ["controls", "src", "preload", "loop", "muted"],
    source: ["src", "type"],
    iframe: ["src", "width", "height", "style", "sandbox", "allow", "loading", "title"],
  },
  protocols: {
    ...defaultSchema.protocols,
    // Allow workspace:// and artifact:// alongside defaults for links and media
    href: [...(defaultSchema.protocols?.href ?? []), "workspace", "artifact"],
    src: ["http", "https", "workspace"],
  },
};

// Contexts for values that message components need -- avoids passing through
// Thread's `components` prop which would create new inline arrow functions on
// every render, causing assistant-ui to unmount/remount all messages.
const ArtifactStreamingContext = createContext(false);
const HandoffContext = createContext<{ fromAgentId: string | null }>({ fromAgentId: null });


interface MessageCallbacks {
  onArtifactOpen?: (artifactId: string) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  /** Fork the chat keeping all messages up to (and including) the given transcript seqs. */
  onForkAtMessage?: (transcriptSeqs: number[]) => void;
  /** Delete the message(s) identified by their transcript seq number(s). */
  onDeleteMessage?: (transcriptSeqs: number[]) => void;
  /** Rewind: remove all messages after the highest seq in the given array.
   *  Only offered on non-user messages -- user-role leaves trip pi-coding-agent
   *  heuristics on the next reply. Use Edit/Try-Again for user messages. */
  onRewindToMessage?: (transcriptSeqs: number[]) => void;
  /** Replay: rewind to before this message and resend it. */
  onReplayMessage?: (transcriptSeqs: number[], messageText: string) => void;
}
const MessageCallbacksContext = createContext<MessageCallbacks>({});

/** Click-to-copy inline `<code>` with a hover tooltip. */
const InlineCode = ({ children }: { children: ReactNode }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().length > 0) return;
    navigator.clipboard.writeText(textFromNode(children));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <span className="relative group/inline-code inline-block">
      <code
        role="button"
        tabIndex={0}
        aria-label="Copy code to clipboard"
        onClick={handleCopy}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            handleCopy();
          }
        }}
        className="cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {children}
      </code>
      <span
        role="tooltip"
        className="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 z-10 whitespace-nowrap rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm opacity-0 group-hover/inline-code:opacity-100 group-focus-within/inline-code:opacity-100 transition-opacity"
      >
        {copied ? "Copied!" : "Click to copy"}
      </span>
    </span>
  );
};

/** Click-to-copy code block with a hover tooltip. */
const CodeBlock = ({ children, className, ...rest }: HTMLAttributes<HTMLPreElement>) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    // Respect an active text selection inside the block so users can still
    // copy a sub-string by dragging without triggering a full-block copy.
    const selection = typeof window !== "undefined" ? window.getSelection() : null;
    if (selection && selection.toString().length > 0) return;
    navigator.clipboard.writeText(textFromNode(children));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const tooltip = copied ? "Copied!" : "Click to copy";

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label="Copy code to clipboard"
      onClick={handleCopy}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handleCopy();
        }
      }}
      className="relative group/code cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xl"
    >
      <pre className={`${className ?? ""} max-w-full overflow-x-auto`} {...rest}>{children}</pre>
      <span
        aria-hidden="true"
        className="pointer-events-none absolute top-2 right-2 p-1.5 rounded-xl bg-background/80 border border-border text-muted-foreground opacity-0 group-hover/code:opacity-100 group-focus-visible/code:opacity-100 transition-opacity"
      >
        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </span>
      <span
        role="tooltip"
        className="pointer-events-none absolute -top-7 left-1/2 -translate-x-1/2 whitespace-nowrap rounded-xl border border-border bg-popover px-2 py-0.5 text-xs text-popover-foreground shadow-sm opacity-0 group-hover/code:opacity-100 group-focus-visible/code:opacity-100 transition-opacity"
      >
        {tooltip}
      </span>
    </div>
  );
};
// Clipboard paste card — large text pastes become a synthetic .txt attachment

const CLIPBOARD_PASTE_CHAR_THRESHOLD = 1500;
const CLIPBOARD_PASTE_LINE_THRESHOLD = 10;
const CLIPBOARD_PASTE_FILENAME_PREFIX = "pasted-";

function makeClipboardPasteFileName(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${CLIPBOARD_PASTE_FILENAME_PREFIX}${stamp}.txt`;
}

function isClipboardPasteAttachment(filename: string | undefined, mimeType: string | undefined): boolean {
  if (!filename) return false;
  if (mimeType && !mimeType.startsWith("text/")) return false;
  return filename.startsWith(CLIPBOARD_PASTE_FILENAME_PREFIX) && filename.endsWith(".txt");
}

function summariseClipboardText(text: string): { lines: number; chars: number; preview: string } {
  const lines = text.split(/\r\n|\r|\n/).length;
  const chars = text.length;
  const firstNonEmpty = text.split(/\r\n|\r|\n/).find((l) => l.trim().length > 0) ?? "";
  const preview = firstNonEmpty.length > 80 ? `${firstNonEmpty.slice(0, 77)}…` : firstNonEmpty;
  return { lines, chars, preview };
}

/** Modal showing the full pasted text. Used by both composer and sent-message clipboard cards. */
const ClipboardPreviewDialog = ({
  open,
  onOpenChange,
  text,
  fileName,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  text: string | undefined;
  fileName?: string;
}) => {
  const [copied, setCopied] = useState(false);
  const summary = text ? summariseClipboardText(text) : undefined;
  const handleCopy = () => {
    if (!text) return;
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl w-[min(92vw,56rem)] max-h-[85vh] flex flex-col gap-3">
        <DialogHeader className="space-y-1">
          <DialogTitle className="flex items-center gap-2 text-sm">
            <ClipboardList className="h-4 w-4 text-muted-foreground" />
            {fileName || "Pasted text"}
          </DialogTitle>
          {summary && (
            <DialogDescription className="text-xs">
              {summary.lines} line{summary.lines === 1 ? "" : "s"} · {summary.chars.toLocaleString()} characters
            </DialogDescription>
          )}
        </DialogHeader>
        <div className="flex items-center justify-end">
          <button
            type="button"
            onClick={handleCopy}
            disabled={!text}
            className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-background px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <pre className="flex-1 min-h-0 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-muted/40 p-3 text-xs text-foreground font-mono">
          {text ?? "Loading…"}
        </pre>
      </DialogContent>
    </Dialog>
  );
};
// Subagent context message parsing & rendering

interface ParsedChildResult {
  label: string;
  status: string;
  result: string;
}

interface ParsedSubagentContext {
  taskLabel: string;
  children: ParsedChildResult[];
  /** Any remaining text after extracting the structured parts. */
  remainder: string;
}

const SUBAGENT_CONTEXT_MARKER = "[Subagent Context]";
const CHILD_RESULTS_HEADER = "Child completion results:";
const UNTRUSTED_BEGIN = "<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>";
const UNTRUSTED_END = "<<<END_UNTRUSTED_CHILD_RESULT>>>";

// Metadata keys to hide from the instruction text (shown in the card header)
const SUBAGENT_META_KEYS = new Set(["Job ID", "Run ID", "Strategy"]);

function breakSentences(text: string): string {
  return text.replace(/([.!?])\s+(?=[A-Z])/g, "$1\n\n");
}

function parseSubagentContext(text: string): ParsedSubagentContext | undefined {
  if (!text.includes(SUBAGENT_CONTEXT_MARKER)) return undefined;

  const lines = text.split("\n");

  // Extract task label -- three formats:
  //   "Task: X" (wake), "[Subagent Task]: X" (spawn),
  //   "resuming coordination of job: \"X\"" (coordinator resume)
  let taskLabel = "";
  for (const line of lines) {
    const spawnMatch = line.match(/^\[Subagent Task\]:\s*(.+)/);
    if (spawnMatch) { taskLabel = spawnMatch[1].trim(); continue; }
    if (line.startsWith("Task: ")) { taskLabel = line.slice(6).trim(); break; }
    const resumeMatch = line.match(/resuming coordination of job:\s*"(.+?)"/);
    if (resumeMatch) { taskLabel = `Resume: ${resumeMatch[1]}`; break; }
  }

  // Extract child completion results (wake messages only)
  const children: ParsedChildResult[] = [];
  const childResultsIdx = text.indexOf(CHILD_RESULTS_HEADER);
  if (childResultsIdx !== -1) {
    const childSection = text.slice(childResultsIdx + CHILD_RESULTS_HEADER.length);
    const entryPattern = /\d+\.\s+(.+?)\nstatus:\s*(.+?)\n/g;
    let match: RegExpExecArray | null;
    while ((match = entryPattern.exec(childSection)) !== null) {
      const label = match[1].trim();
      const status = match[2].trim();
      const afterMatch = childSection.slice(match.index + match[0].length);
      const beginIdx = afterMatch.indexOf(UNTRUSTED_BEGIN);
      const endIdx = afterMatch.indexOf(UNTRUSTED_END);
      let result = "(no output)";
      if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
        result = afterMatch.slice(beginIdx + UNTRUSTED_BEGIN.length, endIdx).trim();
      }
      children.push({ label, status, result });
    }
  }

  // Build remainder: the actual instruction/content text, stripping boilerplate.
  // Preserve empty lines so markdown paragraph breaks survive.
  const remainderLines: string[] = [];
  let inChildSection = false;
  let inUntrusted = false;
  let collecting = false; // true once we pass the boilerplate header
  for (const line of lines) {
    if (line.startsWith(SUBAGENT_CONTEXT_MARKER)) continue;
    if (line.match(/^\[Subagent Task\]:/)) continue;
    if (line.startsWith("Task: ") && line.slice(6).trim() === taskLabel) continue;
    if (line.includes(CHILD_RESULTS_HEADER)) { inChildSection = true; continue; }
    if (line.includes(UNTRUSTED_BEGIN)) { inUntrusted = true; continue; }
    if (line.includes(UNTRUSTED_END)) { inUntrusted = false; continue; }
    if (inUntrusted) continue;
    if (inChildSection && /^\d+\.\s/.test(line)) continue;
    if (inChildSection && /^status:\s/.test(line)) continue;
    if (inChildSection && line.startsWith("Child result (untrusted")) continue;
    // Strip metadata lines (Job ID, Run ID, Strategy)
    const metaMatch = line.match(/^(\w[\w\s]*?):\s/);
    if (metaMatch && SUBAGENT_META_KEYS.has(metaMatch[1])) continue;
    // "Instruction:" label -- keep the content after it
    if (line.startsWith("Instruction: ")) {
      collecting = true;
      remainderLines.push(line.slice("Instruction: ".length));
      continue;
    }
    // Once we start collecting, keep everything (including empty lines)
    if (collecting) {
      remainderLines.push(line);
    } else if (line.trim().length > 0) {
      collecting = true;
      remainderLines.push(line);
    }
  }

  if (!taskLabel && children.length === 0) return undefined;

  // Trim leading/trailing blank lines
  while (remainderLines.length > 0 && remainderLines[0].trim() === "") remainderLines.shift();
  while (remainderLines.length > 0 && remainderLines[remainderLines.length - 1].trim() === "") remainderLines.pop();

  return {
    taskLabel,
    children,
    remainder: remainderLines.join("\n"),
  };
}
// Internal task completion event parsing

const INTERNAL_CONTEXT_MARKER = "OpenClaw runtime context (internal):";
const INTERNAL_EVENT_MARKER = "[Internal task completion event]";

interface ParsedInternalEvent {
  task: string;
  status: string;
  result: string;
  statsLine?: string;
  /** Session key of the subagent that produced the event. Parsed from the
   *  `session_key:` line in the internal marker. */
  sessionKey?: string;
  /** Agent id parsed from the session key (e.g. `agent:jude:subagent:...` →
   *  `jude`), used to render the agent's avatar on the completion card. */
  agentId?: string;
}

interface ParsedInternalContext {
  events: ParsedInternalEvent[];
  /** Any remaining text (e.g. Action instructions -- hidden from the user). */
  remainder: string;
}

function parseInternalContext(text: string): ParsedInternalContext | undefined {
  if (!text.includes(INTERNAL_EVENT_MARKER)) return undefined;

  // Split on --- separators to handle multiple events
  const blocks = text.split(/\n---\n/);
  const events: ParsedInternalEvent[] = [];

  for (const block of blocks) {
    if (!block.includes(INTERNAL_EVENT_MARKER)) continue;

    const lines = block.split("\n");
    let task = "";
    let status = "";
    let statsLine = "";
    let sessionKey = "";

    for (const line of lines) {
      if (line.startsWith("task: ")) task = line.slice(6).trim();
      else if (line.startsWith("status: ")) status = line.slice(8).trim();
      else if (line.startsWith("Stats: ")) statsLine = line.trim();
      else if (line.startsWith("session_key: ")) sessionKey = line.slice(13).trim();
    }

    // Extract untrusted result
    let result = "(no output)";
    const beginIdx = block.indexOf(UNTRUSTED_BEGIN);
    const endIdx = block.indexOf(UNTRUSTED_END);
    if (beginIdx !== -1 && endIdx !== -1 && endIdx > beginIdx) {
      result = block.slice(beginIdx + UNTRUSTED_BEGIN.length, endIdx).trim();
    }

    if (task) {
      // session_key format: `agent:<id>:(aa|subagent|...):*` — the id sits at
      // index 1. We use it to look up the agent's avatar on the card so the
      // operator can identify which agent emitted the completion.
      const agentId = sessionKey.startsWith("agent:") ? sessionKey.split(":")[1] : undefined;
      events.push({ task, status, result, statsLine: statsLine || undefined, sessionKey: sessionKey || undefined, agentId });
    }
  }

  if (events.length === 0) return undefined;
  return { events, remainder: "" };
}

/** Map internal event status strings to our status style keys. */
function normaliseEventStatus(raw: string): string {
  const lower = raw.toLowerCase();
  if (lower.includes("success") || lower === "ok" || lower === "done") return "ok";
  if (lower.includes("error") || lower.includes("fail")) return "error";
  if (lower.includes("timeout")) return "timeout";
  return "unknown";
}

const STATUS_STYLES: Record<string, { bg: string; text: string; label: string }> = {
  ok: { bg: "bg-[hsl(var(--status-done)/0.12)]", text: "text-[hsl(var(--status-done))] dark:text-[hsl(var(--status-done))]", label: "Done" },
  error: { bg: "bg-destructive/12", text: "text-destructive dark:text-destructive", label: "Error" },
  timeout: { bg: "bg-[hsl(var(--status-warn)/0.12)]", text: "text-[hsl(var(--status-warn))] dark:text-[hsl(var(--status-warn))]", label: "Timeout" },
  unknown: { bg: "bg-zinc-500/15", text: "text-zinc-500", label: "Unknown" },
};

function statusStyle(status: string) {
  return STATUS_STYLES[status] ?? STATUS_STYLES.unknown;
}

/** Renders a parsed subagent-context message as a structured card. */
const SubagentContextCard = ({ data }: { data: ParsedSubagentContext }) => {
  const { onArtifactOpen, onWorkspaceOpen } = useContext(MessageCallbacksContext);
  const storeKey = `subagent-${data.taskLabel || "default"}`;
  const [expandedIdx, setExpandedIdx] = useCardExpanded(storeKey);
  const [instructionsOpen, toggleInstructions] = useStableToggle(`${storeKey}-instructions`);
  const hasChildren = data.children.length > 0;

  return (
    <div className="my-2 rounded-lg border border-border overflow-hidden">
      {/* Header */}
      <div className={`flex items-center gap-2 px-3 py-2 bg-muted/50 ${hasChildren || data.remainder ? "border-b border-border" : ""}`}>
        <div className="w-1.5 h-1.5 rounded-full bg-blue-500 shrink-0" />
        <span className="text-xs font-medium text-foreground">
          {data.taskLabel || "Subagent Results"}
        </span>
        {hasChildren && (
          <span className="ml-auto text-[11px] text-muted-foreground shrink-0">
            {data.children.length} result{data.children.length !== 1 ? "s" : ""}
          </span>
        )}
      </div>

      {/* Child results */}
      {hasChildren && (
        <div className={`divide-y divide-border ${data.remainder ? "border-b border-border" : ""}`}>
          {data.children.map((child, i) => {
            const style = statusStyle(child.status);
            const isExpanded = expandedIdx === i;
            const hasResult = child.result && child.result !== "(no output)";
            return (
              <div key={i}>
                <button
                  type="button"
                  onClick={() => hasResult && setExpandedIdx(isExpanded ? null : i)}
                  className={`w-full text-left px-3 py-2 transition-colors ${hasResult ? "cursor-pointer hover:bg-muted/30" : "cursor-default"}`}
                >
                  <div className="flex items-center gap-2">
                    {isExpanded ? (
                      <ChevronDown className="w-3 h-3 shrink-0 text-muted-foreground" />
                    ) : (
                      <ChevronRight className="w-3 h-3 shrink-0 text-muted-foreground" />
                    )}
                    <span className="flex-1 text-xs text-foreground">{child.label}</span>
                    <span className={`shrink-0 px-1.5 py-0.5 rounded text-[11px] font-medium ${style.bg} ${style.text}`}>
                      {style.label}
                    </span>
                  </div>
                </button>
                <AnimatedCollapse open={isExpanded && !!hasResult}>
                  <CopyablePre
                    text={child.result}
                    className="pl-8 pr-3 py-2 border-t border-border bg-muted text-muted-foreground overflow-x-auto text-[12px] max-h-[200px] overflow-y-auto whitespace-pre-wrap"
                  />
                </AnimatedCollapse>
              </div>
            );
          })}
        </div>
      )}

      {/* Instruction / remainder text inside the card */}
      {data.remainder && (
        <div className="px-3 py-2">
          <button
            type="button"
            onClick={toggleInstructions}
            className="text-xs font-medium text-muted-foreground cursor-pointer select-none flex items-center gap-1 hover:text-foreground transition-colors"
          >
            <ChevronRight className={`w-3 h-3 transition-transform ${instructionsOpen ? "rotate-90" : ""}`} />
            Instructions
          </button>
          <AnimatedCollapse open={instructionsOpen}>
            <div className="mt-1.5 pl-4 text-sm leading-relaxed text-foreground/90 [&_p]:my-1">
              <MarkdownText text={breakSentences(data.remainder)} onArtifactOpen={onArtifactOpen} onWorkspaceOpen={onWorkspaceOpen} />
            </div>
          </AnimatedCollapse>
        </div>
      )}
    </div>
  );
};

const ARTIFACT_LINK_PREFIX = "artifact://";
const WORKSPACE_LINK_PREFIX = "workspace://";
const SAFE_URL_PREFIXES = ["http://", "https://", "mailto:", "tel:", ARTIFACT_LINK_PREFIX, WORKSPACE_LINK_PREFIX];

function textFromNode(node: ReactNode): string {
  return Children.toArray(node)
    .map((child) => {
      if (typeof child === "string" || typeof child === "number") {
        return String(child);
      }
      if (isValidElement<{ children?: ReactNode }>(child)) {
        return textFromNode(child.props.children);
      }
      return "";
    })
    .join("");
}

function transformMarkdownUrl(url: string): string {
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();

  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return trimmed;
  if (SAFE_URL_PREFIXES.some((prefix) => lower.startsWith(prefix))) return trimmed;

  return "";
}

function parseArtifactHref(href: string): {
  id: string;
  title?: string;
  description?: string;
} {
  const raw = href.slice(ARTIFACT_LINK_PREFIX.length);
  const [encodedId, query = ""] = raw.split("?");
  const safeDecode = (value: string) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  };
  const id = safeDecode(encodedId || "");
  const params = new URLSearchParams(query);
  const titleRaw = params.get("title");
  const descriptionRaw = params.get("description");
  const title = titleRaw ? safeDecode(titleRaw) : undefined;
  const description = descriptionRaw ? safeDecode(descriptionRaw) : undefined;
  return { id, title, description };
}

export interface WorkspaceOpenTarget {
  workspaceId: string;
  path?: string;
  preview?: "standard" | "wide";
}

function parseWorkspaceHref(href: string): WorkspaceOpenTarget {
  const raw = href.slice(WORKSPACE_LINK_PREFIX.length);
  const [pathPart, queryPart = ""] = raw.split("?");
  const params = new URLSearchParams(queryPart);
  const previewRaw = params.get("preview");
  const preview = previewRaw === "wide" || previewRaw === "standard" ? previewRaw : undefined;

  const slashIdx = pathPart.indexOf("/");
  if (slashIdx === -1) {
    return { workspaceId: decodeURIComponent(pathPart), preview };
  }
  return {
    workspaceId: decodeURIComponent(pathPart.slice(0, slashIdx)),
    path: decodeURIComponent(pathPart.slice(slashIdx + 1)),
    preview,
  };
}

/** Resolves a workspace:// URL to a signed HTTP URL and renders via FileViewer. */
function InlineWorkspaceMedia({ src, mediaType }: { src: string; mediaType: "video" | "audio" }) {
  const gateway = useGateway();
  const [signedUrl, setSignedUrl] = useState<string | undefined>();

  const parsed = useMemo(() => {
    if (!src.startsWith(WORKSPACE_LINK_PREFIX)) return null;
    return parseWorkspaceHref(src);
  }, [src]);

  const fileName = parsed?.path?.split("/").pop() ?? "";
  const mimeType = useMemo(() => mime.getType(fileName) ?? (mediaType === "video" ? "video/webm" : "audio/mpeg"), [fileName, mediaType]);

  useEffect(() => {
    if (!parsed?.workspaceId || !parsed?.path) return;
    const base = gateway.httpBaseUrl;
    if (!base || !gateway.token) return;

    const u = new URL("/__jobs__/workspace-file", base);
    u.searchParams.set("workspaceId", parsed.workspaceId);
    u.searchParams.set("path", parsed.path);

    let cancelled = false;
    gateway.signedUrl(u.toString()).then((signed) => {
      if (!cancelled) setSignedUrl(signed);
    });
    return () => { cancelled = true; };
  }, [parsed, gateway]);

  if (!parsed) {
    // Not a workspace URL -- resolve relative gateway paths (/__files__/, /__jobs__/) against the gateway origin
    let resolvedSrc = src;
    if (src.startsWith("/") && gateway.httpBaseUrl) {
      resolvedSrc = new URL(src, gateway.httpBaseUrl).toString();
    }
    const inferredMime = mime.getType(resolvedSrc.split("?")[0]) ?? (mediaType === "video" ? "video/mp4" : "audio/mpeg");
    const inferredName = resolvedSrc.split("/").pop()?.split("?")[0] ?? "";
    return (
      <div className="not-prose my-2 rounded-lg border border-border overflow-hidden">
        <FileViewer content="" mimeType={inferredMime} directUrl={resolvedSrc} fileName={inferredName} />
      </div>
    );
  }

  if (!signedUrl) {
    return (
      <div className="not-prose my-2 flex items-center gap-2 text-sm text-muted-foreground">
        <span className="animate-spin h-4 w-4 border-2 border-current border-t-transparent rounded-full inline-block" />
        Loading {mediaType}...
      </div>
    );
  }

  return (
    <div className="my-2 [&_.plyr]:shadow-none">
      <FileViewer content="" mimeType={mimeType} directUrl={signedUrl} fileName={fileName} />
    </div>
  );
}

/** Resolves relative gateway paths (`/__files__/`, `/__jobs__/`) against the
 *  gateway origin so markdown images work outside same-origin deployments
 *  (e.g. local Vite at :3248 talking to a gateway on another port). Renders an
 *  inline expiry/error notice on load failure — serve-file URLs are
 *  short-lived, so a broken image otherwise becomes a permanent dead pixel in
 *  chat history. */
function InlineImage({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  const gateway = useGateway();
  const [errored, setErrored] = useState(false);

  const resolvedSrc = useMemo(() => {
    if (!src) return "";
    if (src.startsWith("/") && gateway.httpBaseUrl) {
      try {
        return new URL(src, gateway.httpBaseUrl).toString();
      } catch {
        return src;
      }
    }
    return src;
  }, [src, gateway.httpBaseUrl]);

  if (!resolvedSrc) return null;

  if (errored) {
    const isQr = (alt ?? "").toLowerCase().includes("qr") || (src ?? "").toLowerCase().includes("qr");
    return (
      <span className="not-prose my-2 inline-flex items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-1.5 text-sm text-muted-foreground">
        <ImageOff className="h-4 w-4 shrink-0" />
        <span>
          {isQr
            ? "QR code expired or failed to load — ask the agent to generate a fresh one."
            : "Image failed to load."}
        </span>
      </span>
    );
  }

  return <img src={resolvedSrc} alt={alt} title={title} onError={() => setErrored(true)} />;
}

interface MarkdownTextProps {
  text: string;
  onArtifactOpen?: (artifactId: string) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
}

/** HTML tags that ReactMarkdown swaps into a custom React component (audio
 *  player, video player, sandboxed iframe). While the tag is mid-stream the
 *  raw markup briefly shows as text before rehype-raw recognises the complete
 *  element — the visible "flash of HTML" during a streaming response. Other
 *  tags (`<a>`, `<code>`, etc) render acceptably as plain text in the
 *  meantime so we leave them alone. Frank's c71d91d1 generalised this from
 *  the earlier audio-only `hideIncompleteAudioTags`.
 */
const STREAMING_HIDE_TAGS = ["audio", "video", "iframe"] as const;

/** Strip any tag from `STREAMING_HIDE_TAGS` whose matching close hasn't
 *  arrived yet. Complete pairs are passed through untouched. */
function hideIncompleteHtml(text: string): string {
  let result = text;
  for (const tag of STREAMING_HIDE_TAGS) {
    if (result.indexOf(`<${tag}`) === -1) continue;
    let out = "";
    let pos = 0;
    const openNeedle = `<${tag}`;
    const closeNeedle = `</${tag}>`;
    while (pos < result.length) {
      const open = result.indexOf(openNeedle, pos);
      if (open === -1) {
        out += result.slice(pos);
        break;
      }
      // Tag-name boundary check: `<videofoo` shouldn't match `<video`.
      const afterName = result.charCodeAt(open + openNeedle.length);
      const isBoundary = afterName === 32 || afterName === 9 || afterName === 10
        || afterName === 13 || afterName === 47 || afterName === 62; // space, tab, \n, \r, /, >
      if (!isBoundary) {
        out += result.slice(pos, open + openNeedle.length);
        pos = open + openNeedle.length;
        continue;
      }
      out += result.slice(pos, open);
      const close = result.indexOf(closeNeedle, open);
      if (close === -1) break; // tail is mid-stream; hide from here on
      const endOfClose = close + closeNeedle.length;
      out += result.slice(open, endOfClose);
      pos = endOfClose;
    }
    result = out;
  }
  return result;
}

/** Renders text content as markdown and supports artifact and workspace link cards.
 *
 *  Memoised on `text` only (see exported `MarkdownText` below). Callback props
 *  are not part of the equality check on purpose — their behaviour is stable
 *  and including them would defeat memo, since most parents create fresh
 *  function references each render. The text content is the only thing
 *  that drives ReactMarkdown's expensive re-parse on each streaming chunk —
 *  Frank's perf fix from ce47a703.
 */
const MarkdownTextInner = ({ text, onArtifactOpen, onWorkspaceOpen }: MarkdownTextProps) => {
  const cleanText = hideIncompleteHtml(text);
  return (
  <div className="prose prose-base dark:prose-invert max-w-none text-foreground prose-p:my-1 prose-p:leading-relaxed prose-headings:my-2 prose-headings:text-foreground prose-h1:text-xl prose-h2:text-lg prose-h3:text-base prose-ul:my-1 prose-ol:my-1 prose-li:my-0 prose-li:text-foreground prose-strong:text-foreground prose-pre:my-2 prose-pre:bg-muted prose-pre:text-foreground prose-code:text-sm prose-code:bg-muted prose-code:rounded prose-code:px-1.5 prose-code:py-0.5 [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 leading-relaxed">
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkBreaks]}
      rehypePlugins={[rehypeRaw, [rehypeSanitize, mediaSanitizeSchema]]}
      urlTransform={transformMarkdownUrl}
      components={{
        pre: CodeBlock,
        code: ({ className, children, node: _node, ...props }: ComponentPropsWithoutRef<"code"> & { node?: unknown }) => {
          // Block code (inside <pre>) is handled by CodeBlock — pass through.
          // Detect block via `language-` className or multi-line content.
          const text = typeof children === "string" ? children : "";
          const isBlock = (className && className.startsWith("language-")) || text.includes("\n");
          if (isBlock) {
            return <code className={className} {...props}>{children}</code>;
          }
          return <InlineCode>{children}</InlineCode>;
        },
        a: ({ href, children, node: _node, ...props }: ComponentPropsWithoutRef<"a"> & { node?: unknown }) => {
          if (href?.startsWith(ARTIFACT_LINK_PREFIX)) {
            const parsed = parseArtifactHref(href);
            const artifactId = parsed.id;
            const rawLabel = textFromNode(children);
            const labelTitle = rawLabel.replace(/^artifact:\s*/i, "") || "Artifact";
            const title = parsed.title || labelTitle;
            const description = parsed.description || "Open in canvas";
            return (
              <button
                type="button"
                onClick={() => onArtifactOpen?.(artifactId)}
                className="not-prose my-2 block w-full rounded-lg border border-border bg-muted/50 px-3 py-2 no-underline transition-colors hover:bg-accent text-left cursor-pointer"
              >
                <span className="flex items-start gap-2">
                  <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
                  <span className="flex-1 min-w-0">
                    <span className="block truncate text-sm font-medium text-foreground">{title}</span>
                    <span className="block text-xs text-muted-foreground">{description}</span>
                  </span>
                  <span className="pt-0.5 text-[11px] uppercase tracking-wide text-muted-foreground">Open</span>
                </span>
              </button>
            );
          }

          if (href?.startsWith(WORKSPACE_LINK_PREFIX)) {
            const parsed = parseWorkspaceHref(href);
            const rawLabel = textFromNode(children);
            const title = rawLabel || parsed.path || "Workspace";
            return (
              <button
                type="button"
                onClick={() => onWorkspaceOpen?.(parsed)}
                className="not-prose my-1 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-2 py-1 no-underline transition-colors hover:bg-accent text-sm cursor-pointer"
              >
                <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate text-foreground">{title}</span>
              </button>
            );
          }

          if (!href) {
            return <span className="text-foreground">{children}</span>;
          }

          // Relative SPA path (e.g. `/jobs/<id>`, `/manage/memories`). The
          // webchat lives inside the Easy UI, so internal links must stay
          // in-app — never `target="_blank"` and never a full page reload.
          // `//foo` is a protocol-relative external URL; explicitly excluded.
          if (href.startsWith("/") && !href.startsWith("//")) {
            return (
              <Link {...props} to={href}>
                {children}
              </Link>
            );
          }

          return (
            <a {...props} href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          );
        },
        video: ({ node, src, children, ...props }: ComponentPropsWithoutRef<"video"> & { node?: HastElement; children?: React.ReactNode }) => {
          // src can be on the <video> tag or on a <source> child
          let mediaSrc = src ?? "";
          if (!mediaSrc && node?.children) {
            for (const child of node.children) {
              if (child.type === "element" && child.tagName === "source" && typeof child.properties?.src === "string") {
                mediaSrc = child.properties.src;
                break;
              }
            }
          }
          return <InlineWorkspaceMedia src={mediaSrc} mediaType="video" />;
        },
        audio: ({ node, src, children, ...props }: ComponentPropsWithoutRef<"audio"> & { node?: HastElement; children?: React.ReactNode }) => {
          let mediaSrc = src ?? "";
          if (!mediaSrc && node?.children) {
            for (const child of node.children) {
              if (child.type === "element" && child.tagName === "source" && typeof child.properties?.src === "string") {
                mediaSrc = child.properties.src;
                break;
              }
            }
          }
          return <InlineWorkspaceMedia src={mediaSrc} mediaType="audio" />;
        },
        img: ({ node: _node, src, alt, title }: ComponentPropsWithoutRef<"img"> & { node?: unknown }) => (
          <InlineImage
            src={typeof src === "string" ? src : undefined}
            alt={typeof alt === "string" ? alt : undefined}
            title={typeof title === "string" ? title : undefined}
          />
        ),
        iframe: ({ node: _node, ...props }: ComponentPropsWithoutRef<"iframe"> & { node?: unknown }) => (
          <iframe
            {...props}
            sandbox="allow-scripts allow-same-origin"
            loading="lazy"
            className="not-prose my-2 w-full rounded-lg border border-border"
            style={{ minHeight: 400, maxWidth: "100%", ...((props.style as React.CSSProperties) || {}) }}
          />
        ),
      }}
    >
      {cleanText}
    </ReactMarkdown>
  </div>
  );
};

const MarkdownText = memo(MarkdownTextInner, (prev, next) => prev.text === next.text);

/** Format a Date to a human-readable time string. */
function formatMessageTime(date: Date): string {
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMin = Math.floor(diffMs / 60_000);

  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin}m ago`;

  const sameDay =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();

  if (sameDay) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const dateStr = date.toLocaleDateString([], { day: "numeric", month: "short" });
  return `${time} (${dateStr})`;
}

function formatModelLabel(raw: string, full?: boolean): string {
  // Strip provider prefix (everything up to and including the last slash)
  let m = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  if (!full) {
    // Strip "claude-" prefix for short form
    m = m.replace(/^claude-/i, "");
  }
  // Strip date suffixes like -20251001
  m = m.replace(/-\d{8}$/, "");
  // Replace hyphens with dots between version numbers (e.g. "4-6" -> "4.6")
  m = m.replace(/(\d+)-(\d+)/g, "$1.$2");
  // Replace remaining hyphens with spaces
  m = m.replace(/-/g, " ");
  return m;
}

/** Format a token count to a compact string (e.g. 1234 -> "1.2k", 56 -> "56"). */
function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** Animated bars shown while waiting for the first token. */
const ThinkingIndicator = () => (
  <div className="flex items-center gap-1 h-6 my-1">
    <span className="block w-1 h-3 rounded-full bg-foreground/40 animate-thinking-1" />
    <span className="block w-1 h-4 rounded-full bg-foreground/40 animate-thinking-2" />
    <span className="block w-1 h-3 rounded-full bg-foreground/40 animate-thinking-3" />
  </div>
);

/** Shown when the assistant is streaming an artifact block. */
const ArtifactStreamingIndicator = () => (
  <div className="flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2.5">
    <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
    <span className="text-sm text-muted-foreground">Generating artifact...</span>
  </div>
);
// Expanded-state store (survives component remounts during streaming)

/** Module-level map so expanded state persists across remounts during streaming. */
const expandedStore = new Map<string, boolean>();

/** Module-level map for card child/event expanded indices (survives remounts). */
const cardExpandedStore = new Map<string, number | null>();

/** Module-level map for boolean toggles (e.g. instructions disclosure). */
const toggleStore = new Map<string, boolean>();

/** Hook for a boolean toggle that survives streaming remounts. */
function useStableToggle(storeKey: string, initial = false): [boolean, () => void] {
  const [open, setOpenRaw] = useState(() => toggleStore.get(storeKey) ?? initial);
  useEffect(() => {
    if (toggleStore.has(storeKey)) {
      setOpenRaw(toggleStore.get(storeKey)!);
    }
  }, [storeKey]);
  const toggle = useCallback(() => {
    setOpenRaw((prev) => {
      const next = !prev;
      toggleStore.set(storeKey, next);
      return next;
    });
  }, [storeKey]);
  return [open, toggle];
}

/** Hook for card expanded index that survives streaming remounts. */
function useCardExpanded(storeKey: string): [number | null, (idx: number | null) => void] {
  const [expandedIdx, setExpandedIdxRaw] = useState<number | null>(
    () => cardExpandedStore.get(storeKey) ?? null,
  );
  // Sync from store if storeKey changes
  useEffect(() => {
    if (cardExpandedStore.has(storeKey)) {
      setExpandedIdxRaw(cardExpandedStore.get(storeKey)!);
    }
  }, [storeKey]);
  const setExpandedIdx = useCallback(
    (idx: number | null) => {
      setExpandedIdxRaw(idx);
      cardExpandedStore.set(storeKey, idx);
    },
    [storeKey],
  );
  return [expandedIdx, setExpandedIdx];
}

const AnimatedCollapse = ({ open, children }: { open: boolean; children: ReactNode }) => {
  const contentRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number | "auto">(open ? "auto" : 0);
  const prevOpen = useRef(open);

  useEffect(() => {
    if (!contentRef.current) return;
    if (open && !prevOpen.current) {
      // Expanding: measure then animate from 0 to measured height
      const h = contentRef.current.scrollHeight;
      setHeight(0);
      // Force reflow before setting target height
      requestAnimationFrame(() => {
        setHeight(h);
        // After transition, switch to auto so content can reflow
        const timer = setTimeout(() => setHeight("auto"), 200);
        return () => clearTimeout(timer);
      });
    } else if (!open && prevOpen.current) {
      // Collapsing: set explicit height first, then animate to 0
      const h = contentRef.current.scrollHeight;
      setHeight(h);
      requestAnimationFrame(() => setHeight(0));
    }
    prevOpen.current = open;
  }, [open]);

  return (
    <div
      style={{
        height: height === "auto" ? "auto" : `${height}px`,
        overflow: "hidden",
        transition: height === "auto" ? "none" : "height 200ms ease-in-out",
      }}
    >
      <div ref={contentRef}>{children}</div>
    </div>
  );
};

/** Derive a stable key for an ActivityGroup from its parts. */
function activityGroupStableKey(parts: ActivityPart[]): string | null {
  for (const p of parts) {
    if (p.type === "tool-call" && p.toolCallId) return p.toolCallId;
  }
  return null;
}
// Rich content components: Reasoning, ToolCall, ActivityGroup

/** Map raw gateway tool names to human-friendly labels. */
const TOOL_DISPLAY_NAMES: Record<string, string> = {
  // OpenClaw core -- filesystem
  read: "Read file",
  write: "Write file",
  edit: "Edit file",
  apply_patch: "Apply patch",
  // OpenClaw core -- runtime
  exec: "Run command",
  bash: "Run command",
  process: "Manage process",
  // OpenClaw core -- sessions (G1 fork prefixes most core tools with oc_)
  oc_sessions_list: "List sessions",
  oc_sessions_history: "Session history",
  oc_sessions_send: "Send to session",
  oc_sessions_spawn: "Spawn session",
  oc_sessions_yield: "Yield session",
  oc_session_status: "Session status",
  oc_agents_list: "List agents",
  oc_subagents: "Subagents",
  // OpenClaw core -- web (not prefixed in G1 fork)
  web_search: "Search the web",
  web_fetch: "Fetch webpage",
  // OpenClaw core -- browser
  browser: "Browser",
  // OpenClaw core -- canvas & nodes
  oc_canvas: "Canvas",
  oc_nodes: "Nodes",
  // OpenClaw core -- other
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
  const display = TOOL_DISPLAY_NAMES[raw] ?? raw.replace(/_/g, " ");
  // Title Case every word so dictionary entries and unknown-tool fallbacks
  // render uniformly (e.g. "flow runs get" -> "Flow Runs Get",
  // "Complete run" -> "Complete Run"). Only touches the first letter of each
  // word, so existing acronyms like "PDF" stay uppercase.
  return display.replace(/\b\w/g, (c) => c.toUpperCase());
}

/** Small copy-to-clipboard button overlay for pre blocks. */
const CopyablePre = ({ text, className }: { text: string; className?: string }) => {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="relative group/copy">
      <pre className={`max-w-full overflow-x-auto m-0 ${className ?? ""}`}>{text}</pre>
      <button
        type="button"
        onClick={handleCopy}
        className="absolute top-1 right-1 p-1 rounded bg-background/80 border border-border text-muted-foreground hover:text-foreground opacity-0 group-hover/copy:opacity-100 transition-opacity"
      >
        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
      </button>
    </div>
  );
};
// Secret masking -- track values resolved from vault_resolve and scrub them
// from displayed tool call args and results so they don't leak in the UI.

const SECRET_PATTERNS = [
  /\b(sk-[a-zA-Z0-9]{20,})\b/g,                        // OpenAI-style sk-...
  /\b(pk-[a-zA-Z0-9]{20,})\b/g,                        // pk-...
  /\b(ghp_[a-zA-Z0-9]{36,})\b/g,                       // GitHub PAT
  /\b(gho_[a-zA-Z0-9]{36,})\b/g,                       // GitHub OAuth
  /\b(glpat-[a-zA-Z0-9\-_]{20,})\b/g,                  // GitLab PAT
  /\b(xox[bpsa]-[a-zA-Z0-9-]{10,})\b/g,                // Slack tokens
  /\b(Bearer\s+[a-zA-Z0-9\-_.]{20,})\b/g,              // Bearer tokens
  /\b(vault:[a-f0-9-]{36})\b/g,                        // Vault tokens
  /\b([A-Z0-9]{6,}-[A-Z0-9]{6,}-[A-Z0-9]{6,}-[A-Z0-9]{6,})\b/g, // XXXX-XXXX-XXXX-XXXX keys
  /\b([a-zA-Z0-9]{32,})\b/g,                           // 32+ char hex/alnum (generic API keys)
];

function maskSecrets(text: string): string {
  let masked = text;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    masked = masked.replace(pattern, (match) => (match.length < 20 ? "******" : match));
  }
  return masked;
}

/** Inline tool call detail (shown inside the expanded activity group). */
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

const ClawConsole = ({ command, result, isRunning }: {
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
  const text = result == null
    ? ""
    : typeof result === "string"
      ? result
      : JSON.stringify(result, null, 2);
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
            <span className="text-gray-300 truncate" title={detail}>{detail}</span>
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
            {line || " "}
          </div>
        ))}
        {isRunning && lines.length === 0 && (
          <div className="text-gray-500">claw starting…</div>
        )}
      </div>
    </div>
  );
};

const ToolCallDetail = ({ toolName, args, result, isRunning, isError }: {
  toolName: string;
  args?: Record<string, unknown>;
  result?: unknown;
  isRunning?: boolean;
  isError?: boolean;
}) => {
  // cli_mirror runs (and claw via exec) get the carbon console panel instead
  // of the generic args/result disclosure.
  const command = typeof args?.command === "string" ? args.command : "";
  const tailFile = typeof args?.tailFile === "string" ? args.tailFile : "";
  const isCliMirror = toolName === "cli_mirror" || toolName.endsWith("cli_mirror");
  if (isCliMirror || isClawExec(toolName, command)) {
    return (
      <ClawConsole
        command={command || tailFile}
        result={result}
        isRunning={isRunning}
      />
    );
  }

  const argsText = args && Object.keys(args).length > 0
    ? maskSecrets(JSON.stringify(args, null, 2))
    : "";
  const resultText = result != null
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
        {!isRunning && !isError && <Check className="w-3 h-3 text-muted-foreground/50" />}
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
        {resultText && (
          <details className="group/result" open>
            <summary className="cursor-pointer text-muted-foreground hover:text-foreground list-none [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1">
                <ChevronRight className="w-2.5 h-2.5 transition-transform group-open/result:rotate-90" />
                result
              </span>
            </summary>
            <CopyablePre
              text={resultText}
              className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px] max-h-[200px] overflow-y-auto"
            />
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

interface ActivityPart {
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
function findSpawnedSubagent(parts: ActivityPart[]): { sessionKey: string; agentId?: string; isRunning?: boolean } | null {
  for (const p of parts) {
    if (p.type !== "tool-call") continue;
    if (p.toolName !== "oc_sessions_spawn") continue;
    const args = (p.args ?? {}) as { sessionKey?: string; agentId?: string; label?: string };
    let sessionKey = typeof args.sessionKey === "string" ? args.sessionKey : undefined;
    const agentId = typeof args.agentId === "string" ? args.agentId : undefined;
    if (!sessionKey && p.result) {
      try {
        const parsed = typeof p.result === "string" ? JSON.parse(p.result) : (p.result as { childSessionKey?: string });
        if (parsed && typeof parsed.childSessionKey === "string") sessionKey = parsed.childSessionKey;
      } catch { /* ignore */ }
    }
    if (sessionKey) return { sessionKey, agentId, isRunning: p.isRunning };
  }
  return null;
}

const ActivityGroup = ({ parts, isActive, model, usage }: {
  parts: ActivityPart[];
  isActive: boolean;
  model?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}) => {
  const { showInline } = useSubagentInline();
  const spawned = findSpawnedSubagent(parts);
  const stableKey = activityGroupStableKey(parts);
  const [expanded, setExpandedRaw] = useState(() =>
    stableKey ? expandedStore.get(stableKey) ?? false : false,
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
      [...counts.entries()]
        .map(([name, n]) => n > 1 ? `${name} ×${n}` : name)
        .join(" · "),
    );
  }
  if (failedTools.length > 0) {
    summaryParts.push(`${failedTools.length} failed`);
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
    <div className={`my-2 rounded-lg overflow-hidden ${isActive ? "border-pulse" : "border border-border"}`}>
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
              {usage && (() => {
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
const UserPromptCardWrapper = ({ args, result, isRunning, agentId }: {
  args: Record<string, unknown>;
  result: unknown;
  isRunning: boolean;
  /** Passed through to the vault so owner agents get the 15-min TTL. */
  agentId?: string;
}) => {
  const { sendMessage } = useChatComposer();
  const gateway = useGateway();

  // Parse the tool result if it's a JSON string
  const parsedResult = useMemo(() => {
    if (!result) return undefined;
    if (typeof result === "object") return result as Record<string, unknown>;
    if (typeof result === "string") {
      try { return JSON.parse(result) as Record<string, unknown>; } catch { return undefined; }
    }
    return undefined;
  }, [result]);

  const handleSubmit = useCallback((text: string, displayText: string) => {
    void sendMessage(text, undefined, undefined, displayText);
  }, [sendMessage]);

  return (
    <UserPromptCard
      args={args as unknown as UserPromptArgs}
      result={parsedResult as UserPromptResult | undefined}
      isRunning={isRunning}
      onSubmit={handleSubmit}
      gatewayHttpBaseUrl={gateway.httpBaseUrl}
      agentId={agentId}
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

const ToolCallPart: ToolCallContentPartComponent = ({ toolName, args, result, status }) => {
  const isRunning = status?.type === "running";
  const isError = status?.type === "error";
  return (
    <details className="my-2 group">
      <summary className="flex items-center gap-1.5 cursor-pointer select-none text-xs text-muted-foreground hover:text-foreground transition-colors list-none [&::-webkit-details-marker]:hidden">
        <ChevronRight className="w-3 h-3 transition-transform group-open:rotate-90" />
        <Wrench className="w-3.5 h-3.5" />
        <span>{friendlyToolName(toolName)}</span>
        {isRunning && <Loader2 className="w-3 h-3 animate-spin" />}
        {isError && <span className="text-destructive text-[11px]">failed</span>}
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
            <CopyablePre
              text={typeof result === "string" ? result : JSON.stringify(result, null, 2)}
              className="mt-0.5 p-2 rounded bg-muted text-muted-foreground overflow-x-auto text-[12px] max-h-[200px] overflow-y-auto"
            />
          </details>
        )}
      </div>
    </details>
  );
};

/** Reports mount/unmount so the parent can track whether the thread is empty. */
function EmptyStateTracker({ onChange }: { onChange: (empty: boolean) => void }) {
  useEffect(() => {
    onChange(true);
    return () => onChange(false);
  }, [onChange]);
  return null;
}

function ChatSkeleton() {
  return (
    <div className="w-full max-w-[720px] mx-auto space-y-5 p-4 animate-pulse">
      {/* User bubble */}
      <div className="flex justify-end">
        <div className="bg-muted rounded-lg px-4 py-2.5 max-w-[65%] space-y-1.5">
          <div className="h-3 bg-muted-foreground/10 rounded w-48" />
          <div className="h-3 bg-muted-foreground/10 rounded w-32" />
        </div>
      </div>
      {/* Assistant block */}
      <div className="space-y-2">
        <div className="h-3 bg-muted-foreground/10 rounded w-72" />
        <div className="h-3 bg-muted-foreground/10 rounded w-56" />
        <div className="h-3 bg-muted-foreground/10 rounded w-64" />
      </div>
    </div>
  );
}

interface ThreadProps {
  welcomeMessage?: ReactNode;
  composerExtra?: ReactNode;
  placeholder?: string;
  compact?: boolean;
  topRight?: ReactNode;
  onArtifactOpen?: (artifactId: string) => void;
  onWorkspaceOpen?: (target: WorkspaceOpenTarget) => void;
  onNewChat?: () => void;
  /** True when the assistant is streaming an artifact block (content stripped from chat). */
  artifactStreaming?: boolean;
  /** When true, vertically centre the composer when the thread has no messages. */
  centerOnEmpty?: boolean;
  /** Content rendered below the composer when centered (e.g. a chat-history link). */
  centerFooter?: ReactNode;
  /** Called when the user clicks the voice call button in the composer. */
  onVoiceCall?: () => void;
  /** When true, the composer is replaced by the voice orb. */
  voiceMode?: boolean;
  /** Called when the voice call ends (orb returns to idle). */
  onVoiceEnd?: () => void;
  /** Active chat session key -- passed to VoiceOrb so voice uses the same session. */
  voiceSessionKey?: string;
  /** Agent ID for the current chat -- passed to VoiceOrb so voice routes through this agent. */
  agentName?: string;
  /** Called when the voice session is created with the backend session key. */
  onVoiceSessionCreated?: (sessionKey: string) => void;
  /** Called when the user forks the chat at a specific message index. */
  onForkAtMessage?: (messageIndex: number) => void;
  /** Called when the user deletes a specific message. */
  onDeleteMessage?: (messageIndex: number) => void;
  /** Called when the user rewinds the chat to a specific message. */
  onRewindToMessage?: (transcriptSeqs: number[]) => void;
  /** Called when the user replays (try again) a message. */
  onReplayMessage?: (messageIndex: number, messageText: string) => void;
  /** Hide the file attachment button in the composer. */
  hideAttachments?: boolean;
  /** Hide the voice call (AudioLines) button in the composer. */
  hideVoiceCall?: boolean;
  /** When set, the first user message with [handoff] prefix renders as an arrival card. */
  handoffFromAgentId?: string | null;
}
// Auto-loading sentinel -- triggers loadOlder when visible for 100ms

function LoadOlderSentinel({ loadOlder }: { loadOlder: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const loadOlderRef = useRef(loadOlder);
  loadOlderRef.current = loadOlder;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          timer = setTimeout(() => loadOlderRef.current(), 100);
        } else if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
      { threshold: 0 },
    );
    observer.observe(el);
    return () => {
      observer.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, []);

  return (
    <div ref={ref} className="w-full py-2 flex items-center justify-center">
      <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
    </div>
  );
}

const Thread = ({
  welcomeMessage,
  composerExtra,
  placeholder,
  compact,
  topRight,
  onArtifactOpen,
  onWorkspaceOpen,
  onNewChat,
  artifactStreaming,
  centerOnEmpty,
  centerFooter,
  onVoiceCall,
  voiceMode,
  onVoiceEnd,
  voiceSessionKey,
  agentName,
  onVoiceSessionCreated,
  onForkAtMessage,
  onDeleteMessage,
  onRewindToMessage,
  onReplayMessage,
  hideAttachments,
  hideVoiceCall,
  handoffFromAgentId,
}: ThreadProps) => {
  const { overrideHidden: sidebarHidden } = useSidebarCollapse();
  const threadIsRunning = useAuiState((s) => s.thread.isRunning);
  const isMobile = useIsMobile();

  // Memoise callbacks object so the context value is stable across renders.
  // The individual callbacks may change, but the context ref only updates
  // when they actually do -- avoiding message component remounts.
  const callbacks = useMemo<MessageCallbacks>(
    () => ({ onArtifactOpen, onWorkspaceOpen, onForkAtMessage, onDeleteMessage, onRewindToMessage, onReplayMessage }),
    [onArtifactOpen, onWorkspaceOpen, onForkAtMessage, onDeleteMessage, onRewindToMessage, onReplayMessage],
  );

  // Track whether the thread is empty (no messages) for centered layout.
  // Default to false when centerOnEmpty is off (active chat via URL) so the
  // composer doesn't flash to centred on remount/resize.
  const [threadEmpty, setThreadEmpty] = useState(!!centerOnEmpty);
  const handleEmptyChange = useCallback((empty: boolean) => setThreadEmpty(empty), []);
  const centered = !!(centerOnEmpty && threadEmpty);

  // Message window (progressive loading for large threads)
  const { hasOlder, loadOlder, adjustedScrollIndex } = useMessageWindow();

  // When scrolling to a specific message, suppress the viewport's default
  // scroll-to-bottom behaviour so they don't fight each other.
  const hasScrollTarget = adjustedScrollIndex != null;
  const [scrollTargetDone, setScrollTargetDone] = useState(false);
  const suppressAutoScroll = hasScrollTarget && !scrollTargetDone;

  // Scroll-to-message: after messages render, find the Nth message and scroll + highlight it.
  const scrollAttempted = useRef<number | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (adjustedScrollIndex == null || adjustedScrollIndex === scrollAttempted.current) return;
    let attempts = 0;
    const tryScroll = () => {
      const viewport = viewportRef.current;
      if (!viewport) { if (attempts < 20) { attempts++; setTimeout(tryScroll, 300); } return; }
      const msgs = viewport.querySelectorAll<HTMLElement>("[data-message-id]");
      if (adjustedScrollIndex < msgs.length) {
        scrollAttempted.current = adjustedScrollIndex;
        const target = msgs[adjustedScrollIndex];
        target.scrollIntoView({ behavior: "smooth", block: "center" });
        target.classList.add("search-highlight-msg");
        setTimeout(() => target.classList.remove("search-highlight-msg"), 3000);
        // Re-enable auto-scroll after the smooth scroll completes
        setTimeout(() => setScrollTargetDone(true), 600);
      } else if (attempts < 20) {
        attempts++;
        setTimeout(tryScroll, 300);
      }
    };
    tryScroll();
  }, [adjustedScrollIndex]);

  return (
    <ArtifactStreamingContext.Provider value={!!artifactStreaming}>
    <HandoffContext.Provider value={useMemo(() => ({ fromAgentId: handoffFromAgentId ?? null }), [handoffFromAgentId])}>
    <MessageCallbacksContext.Provider value={callbacks}>
    <ThreadPrimitive.Root className="flex flex-col h-full">
    <ComposerPrimitive.AttachmentDropzone className="dropzone-mesh flex flex-col flex-1 min-h-0 relative justify-center border-2 border-transparent data-[dragging]:border-dashed data-[dragging]:border-primary/40 transition-colors">
      <div className={`w-full ${compact ? "px-3 pt-2" : "max-w-[720px] mx-auto pt-2"}`}>
        <div className="flex justify-end items-center gap-2">
          <SubagentInlineToggle />
          {topRight}
        </div>
      </div>
      <ThreadPrimitive.Viewport
        ref={viewportRef}
        className={cn("scrollbar-thin flex flex-col min-h-0 transition-all duration-300 ease-out", centered ? "p-0" : "p-4")}
        style={{ flexGrow: centered ? 0 : 1 }}
        autoScroll={!suppressAutoScroll}
        scrollToBottomOnInitialize={!suppressAutoScroll}
      >
        <ThreadPrimitive.Empty>
          <EmptyStateTracker onChange={handleEmptyChange} />
          {!centered && voiceSessionKey && !voiceMode ? (
            <ChatSkeleton />
          ) : (
            welcomeMessage ?? (
              <div className="flex items-center justify-center h-full">
                <div className="text-center space-y-2">
                  <p className="text-sm text-muted-foreground">No messages yet.</p>
                  <p className="text-xs text-muted-foreground/60">Start a conversation with this agent.</p>
                </div>
              </div>
            )
          )}
        </ThreadPrimitive.Empty>
        <div className={cn("space-y-4 w-full", compact ? "" : "max-w-[720px] mx-auto", centered && "hidden")}>

        {hasOlder && <LoadOlderSentinel loadOlder={loadOlder} />}
        <ThreadPrimitive.Messages
          components={{
            UserMessage,
            AssistantMessage,
          }}
        />
        {!compact && !sidebarHidden && <div className="shrink-0" style={{ height: voiceMode ? 90 : 40, transition: "height 400ms ease-in-out" }} />}
        </div>
      </ThreadPrimitive.Viewport>

      <div className="absolute left-0 right-0 pointer-events-none z-0" style={{ bottom: "env(safe-area-inset-bottom, 0px)", height: "200px" }}>
        <FlowingRope active={threadIsRunning} />
      </div>
      <Composer extra={composerExtra} placeholder={placeholder} compact={compact} minRows={centered ? 2 : 1} onNewChat={onNewChat} onVoiceCall={onVoiceCall} voiceMode={voiceMode} onVoiceEnd={onVoiceEnd} hideAttachments={hideAttachments} hideVoiceCall={hideVoiceCall} />
      {centered && !voiceMode && centerFooter}

      {/* Voice orb -- absolute overlay, animates up from below. On phones
          the orb scales down to ~50vw (capped at 140px) so it doesn't
          dominate the screen, and the lift above the bottom-tab nav is
          larger so it isn't tucked under the tab icons. */}
      {voiceMode && (
        <div
          className="absolute left-0 right-0 flex items-center justify-center z-40 pointer-events-none animate-[voice-orb-in_400ms_ease-out_both]"
          style={{
            bottom: isMobile
              ? "calc(80px + env(safe-area-inset-bottom, 0px))"
              : "calc(0.75rem + env(safe-area-inset-bottom, 0px))",
          }}
        >
          <div className="pointer-events-auto">
            <VoiceOrb
              size={isMobile ? Math.min(140, Math.round(window.innerWidth * 0.5)) : 200}
              autoStart
              onDisconnected={onVoiceEnd}
              statusRight
              sessionKey={voiceSessionKey}
              agentId={agentName}
              onSessionCreated={onVoiceSessionCreated}
            />
          </div>
        </div>
      )}
    </ComposerPrimitive.AttachmentDropzone>
    </ThreadPrimitive.Root>
    </MessageCallbacksContext.Provider>
    </HandoffContext.Provider>
    </ArtifactStreamingContext.Provider>
  );
};

/** Hook to read an image File as a data URL for preview (CSP-safe -- blob: is blocked). */
function useFilePreview(file?: File): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!file || !file.type.startsWith("image/")) {
      setUrl(undefined);
      return;
    }
    let cancelled = false;
    const reader = new FileReader();
    reader.onload = () => {
      if (!cancelled) setUrl(reader.result as string);
    };
    reader.readAsDataURL(file);
    return () => { cancelled = true; };
  }, [file]);
  return url;
}

/** Hook: read a text File into a string for preview. */
function useFileText(file?: File): string | undefined {
  const [text, setText] = useState<string>();
  useEffect(() => {
    if (!file || !file.type.startsWith("text/")) {
      setText(undefined);
      return;
    }
    let cancelled = false;
    file.text().then((t) => { if (!cancelled) setText(t); }).catch(() => {});
    return () => { cancelled = true; };
  }, [file]);
  return text;
}

/** Thumbnail for a single pending attachment in the composer. */
const ComposerAttachmentItem = () => {
  const file: File | undefined = useAuiState((s: { attachment: { file?: File } }) => s.attachment?.file);
  const attachment = useAuiState((s: { attachment?: { type?: string; name?: string } }) => s.attachment);
  const preview = useFilePreview(file);
  const fileLabel = attachment?.name ?? file?.name ?? "Attachment";
  const isPaste = isClipboardPasteAttachment(fileLabel, file?.type);
  const pastedText = useFileText(isPaste ? file : undefined);
  const [previewOpen, setPreviewOpen] = useState(false);

  if (isPaste) {
    const summary = pastedText ? summariseClipboardText(pastedText) : undefined;
    return (
      <AttachmentPrimitive.Root className="relative group shrink-0">
        <button
          type="button"
          onClick={() => setPreviewOpen(true)}
          className="h-16 w-56 max-w-full rounded-lg border border-border bg-muted/60 px-3 py-2 flex items-center gap-2 text-left transition-colors hover:bg-muted"
          title="Click to view pasted text"
        >
          <ClipboardList className="w-5 h-5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-medium text-foreground">Pasted text</span>
            <span className="block truncate text-[10px] text-muted-foreground">
              {summary ? `${summary.lines} line${summary.lines === 1 ? "" : "s"} · ${summary.chars.toLocaleString()} chars` : "loading…"}
            </span>
            {summary?.preview && (
              <span className="block truncate text-[10px] text-muted-foreground/70">{summary.preview}</span>
            )}
          </span>
        </button>
        <AttachmentPrimitive.Remove className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-foreground text-background flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer">
          <X className="w-3 h-3" />
        </AttachmentPrimitive.Remove>
        <ClipboardPreviewDialog
          open={previewOpen}
          onOpenChange={setPreviewOpen}
          text={pastedText}
          fileName={fileLabel}
        />
      </AttachmentPrimitive.Root>
    );
  }

  const isImage = attachment?.type === "image" && !!preview;
  const extension = fileLabel.includes(".") ? fileLabel.split(".").pop()?.toUpperCase() : undefined;

  return (
    <AttachmentPrimitive.Root className="relative group shrink-0">
      <div className="w-16 h-16 rounded-lg border border-border bg-muted overflow-hidden">
        {isImage ? (
          <img src={preview} alt="" className="w-full h-full object-cover" />
        ) : (
          <div className="w-full h-full flex flex-col items-center justify-center gap-1 px-1 text-center">
            <FileText className="w-5 h-5 text-muted-foreground" />
            <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground line-clamp-1">
              {extension || "FILE"}
            </span>
          </div>
        )}
      </div>
      <AttachmentPrimitive.Remove className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-foreground text-background flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer">
        <X className="w-3 h-3" />
      </AttachmentPrimitive.Remove>
    </AttachmentPrimitive.Root>
  );
};

function blurComposerFocus() {
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }
  // On mobile, the assistant-ui library may refocus the textarea after
  // composer reset. Deferred blur ensures the keyboard dismisses.
  if (window.matchMedia("(max-width: 768px)").matches) {
    requestAnimationFrame(() => {
      if (document.activeElement instanceof HTMLElement && document.activeElement.tagName === "TEXTAREA") {
        document.activeElement.blur();
      }
    });
  }
}

function extractQueuedPreviewText(message: RawChatMessage): string {
  if (typeof message.content === "string") {
    return message.content.trim();
  }
  return message.content
    .filter((block): block is ChatContentBlock => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text?.trim() ?? "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function countQueuedPreviewAttachments(message: RawChatMessage): number {
  if (!Array.isArray(message.content)) return 0;
  return message.content.filter((block) =>
    block.type === "image" || block.type === "file" || block.type === "audio",
  ).length;
}

function useQueueComposerDraft() {
  const aui = useAui();
  const composerIsEmpty = useAuiState((s) => s.composer.isEmpty);
  const { editingQueuedId, updateQueuedMessage, stopEditingQueued } = useChatComposer();

  return useCallback(() => {
    if (composerIsEmpty) return;
    if (editingQueuedId) {
      // Update the existing queued item in-place
      const text = aui.composer().getState().text;
      updateQueuedMessage(editingQueuedId, text);
      stopEditingQueued();
      aui.composer().reset();
    } else {
      aui.composer().send();
    }
    blurComposerFocus();
  }, [aui, composerIsEmpty, editingQueuedId, updateQueuedMessage, stopEditingQueued]);
}

const QueuedMessagesPanel = (_props: { compact?: boolean }) => {
  const {
    queuedMessages,
    removeQueuedMessage,
    moveQueuedMessage,
    clearQueuedMessages,
    isQueuePaused,
    pauseQueue,
    resumeQueue,
    editingQueuedId,
    startEditingQueued,
    sendNowFromQueue,
  } = useChatComposer();
  const aui = useAui();
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const [dragState, setDragState] = useState<{
    id: string;
    startY: number;
    currentY: number;
    rowHeight: number;
  } | null>(null);
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const [pendingEditId, setPendingEditId] = useState<string | null>(null);

  const doEdit = useCallback((id: string) => {
    const queued = queuedMessages.find((q) => q.id === id);
    if (!queued) return;
    const text = extractQueuedPreviewText(queued.preview) ?? "";
    startEditingQueued(id);
    aui.composer().setText(text);
  }, [queuedMessages, startEditingQueued, aui]);

  const handleEdit = useCallback((id: string) => {
    const composerText = aui.composer().getState().text;
    if (composerText) {
      setPendingEditId(id);
    } else {
      doEdit(id);
    }
  }, [aui, doEdit]);

  const handleClearQueue = () => {
    clearQueuedMessages();
  };

  if (queuedMessages.length === 0) return null;

  return (
    <>
    <AlertDialog open={!!pendingEditId} onOpenChange={(open) => { if (!open) setPendingEditId(null); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Edit queued message</AlertDialogTitle>
          <AlertDialogDescription>
            You have unsent text in the input. Editing this queued message will replace it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => { if (pendingEditId) doEdit(pendingEditId); setPendingEditId(null); }}>
            Continue
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
    <div className="overflow-hidden rounded-t-2xl border border-b-0 border-border bg-muted/25 backdrop-blur-md">
      {/* Header row -- same grid as items so buttons align */}
      <div className="grid w-full grid-cols-[1rem,minmax(0,1fr),auto,1.5rem,1.5rem] items-center gap-1 px-2 py-1 text-[11px] text-muted-foreground leading-none border-b border-border bg-muted/40">
        <Clock className="h-3 w-3" />
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="whitespace-nowrap">{queuedMessages.length} queued</span>
          {isQueuePaused && (
            <span className="inline-flex items-center gap-0.5 text-[10px] whitespace-nowrap">
              <Pause className="h-2.5 w-2.5" />
              Paused
            </span>
          )}
          {!isQueuePaused && isRunning && (
            <span className="inline-flex items-center gap-0.5 text-[10px] whitespace-nowrap">
              <Square className="h-2 w-2 fill-current" />
              Waiting
            </span>
          )}
        </div>
        <div />
        <button
          type="button"
          onClick={isQueuePaused ? resumeQueue : pauseQueue}
          className="inline-flex h-5 w-5 items-center justify-center rounded transition-colors hover:bg-accent"
          title={isQueuePaused ? "Resume queue" : "Pause queue"}
        >
          {isQueuePaused ? <Play className="h-2.5 w-2.5 fill-current" /> : <Pause className="h-2.5 w-2.5" />}
        </button>
        <button
          type="button"
          onClick={handleClearQueue}
          className="inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          title="Clear queue"
        >
          <Trash2 className="h-2.5 w-2.5" />
        </button>
      </div>
      {/* Queue items */}
      <div className="relative">
      {queuedMessages.map((queued, index) => {
        const text = extractQueuedPreviewText(queued.preview);
        const attachments = countQueuedPreviewAttachments(queued.preview);
        const summary = text
          ? text.split(/\r?\n/, 1)[0]?.trim() || text
          : "Attachment-only message";
        const isDragging = dragState?.id === queued.id;

        // Compute visual offset for non-dragged items that need to shift
        let shiftY = 0;
        if (dragState && !isDragging) {
          const dragIdx = queuedMessages.findIndex((q) => q.id === dragState.id);
          const deltaRows = Math.round((dragState.currentY - dragState.startY) / dragState.rowHeight);
          const targetIdx = Math.max(0, Math.min(queuedMessages.length - 1, dragIdx + deltaRows));
          // Items between dragIdx and targetIdx shift to fill the gap
          if (dragIdx < targetIdx && index > dragIdx && index <= targetIdx) {
            shiftY = -dragState.rowHeight;
          } else if (dragIdx > targetIdx && index < dragIdx && index >= targetIdx) {
            shiftY = dragState.rowHeight;
          }
        }

        const handleGripPointerDown = (event: PointerEvent<HTMLDivElement>) => {
          event.stopPropagation();
          event.preventDefault();
          const el = rowRefs.current.get(queued.id);
          const h = el?.getBoundingClientRect().height ?? 28;
          (event.target as HTMLElement).setPointerCapture(event.pointerId);
          setDragState({ id: queued.id, startY: event.clientY, currentY: event.clientY, rowHeight: h });
        };
        const handleGripPointerMove = (event: PointerEvent<HTMLDivElement>) => {
          if (!dragState || dragState.id !== queued.id) return;
          setDragState((prev) => prev ? { ...prev, currentY: event.clientY } : null);
        };
        const handleGripPointerUp = () => {
          if (!dragState || dragState.id !== queued.id) return;
          const dragIdx = queuedMessages.findIndex((q) => q.id === dragState.id);
          const deltaRows = Math.round((dragState.currentY - dragState.startY) / dragState.rowHeight);
          const targetIdx = Math.max(0, Math.min(queuedMessages.length - 1, dragIdx + deltaRows));
          if (targetIdx !== dragIdx) {
            moveQueuedMessage(queued.id, queuedMessages[targetIdx]!.id);
          }
          setDragState(null);
        };

        return (
          <div
            key={queued.id}
            ref={(el) => { if (el) rowRefs.current.set(queued.id, el); else rowRefs.current.delete(queued.id); }}
            style={{
              transform: isDragging
                ? `translateY(${dragState.currentY - dragState.startY}px)`
                : `translateY(${shiftY}px)`,
              transition: isDragging ? "none" : "transform 150ms ease",
              zIndex: isDragging ? 10 : 1,
              position: "relative",
            }}
            className={cn(
              "grid w-full grid-cols-[1rem,minmax(0,1fr),auto,1.5rem,1.5rem] items-center gap-1 px-2 py-0.5",
              index > 0 && "border-t border-border/50",
              editingQueuedId === queued.id && "bg-primary/10 ring-1 ring-inset ring-primary/30",
              isDragging && "bg-accent/60 shadow-sm rounded",
            )}
          >
            <div
              className={cn(
                "flex items-center justify-center text-muted-foreground/50 cursor-grab active:cursor-grabbing touch-none",
                isDragging && "cursor-grabbing",
              )}
              title="Drag to reorder"
              onPointerDown={handleGripPointerDown}
              onPointerMove={handleGripPointerMove}
              onPointerUp={handleGripPointerUp}
              onPointerCancel={() => setDragState(null)}
            >
              <GripVertical className="h-3 w-3" />
            </div>
            <p className="min-w-0 truncate text-xs text-foreground/80">{summary}</p>
            <div className="text-right text-[10px] text-muted-foreground">
              {attachments > 0
                ? `${attachments} file${attachments === 1 ? "" : "s"}`
                : ""}
            </div>
            <button
              type="button"
              onClick={() => handleEdit(queued.id)}
              className={cn(
                "inline-flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors hover:bg-accent hover:text-foreground",
                editingQueuedId === queued.id ? "text-primary" : "text-muted-foreground/50",
              )}
              title="Edit"
            >
              <Pencil className="h-2.5 w-2.5" />
            </button>
            <button
              type="button"
              onClick={() => removeQueuedMessage(queued.id)}
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground/50 transition-colors hover:bg-accent hover:text-foreground"
              title="Remove"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}
      </div>
    </div>
    </>
  );
};

const SendOrCancel = memo(() => {
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const composerIsEmpty = useAuiState((s) => s.composer.isEmpty);
  const { isQueuePaused } = useChatComposer();
  const queueComposerDraft = useQueueComposerDraft();
  const queueMode = isRunning || isQueuePaused;
  const showQueueButton = !composerIsEmpty;

  return (
    <div className="flex items-center gap-1.5">
      {isRunning && (
        <ComposerPrimitive.Cancel
          className="shrink-0 w-8 h-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-full border border-border bg-background text-foreground flex items-center justify-center hover:bg-accent transition-colors"
          title="Stop reply"
          aria-label="Stop reply"
        >
          <Square className="w-3.5 h-3.5 fill-current" />
        </ComposerPrimitive.Cancel>
      )}
      {showQueueButton && (
        <div className={cn(queueMode && "search-border-glow rounded-full")}>
          <button
            type="button"
            onClick={queueComposerDraft}
            className={cn(
              "relative z-[1] shrink-0 flex h-8 w-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 items-center justify-center rounded-full transition-colors",
              queueMode
                ? "border border-border bg-background text-foreground hover:bg-accent"
                : "bg-foreground text-background hover:bg-foreground/80",
            )}
            title={queueMode ? "Add to queue" : "Send"}
            aria-label={queueMode ? "Add to queue" : "Send"}
          >
            <ArrowUp className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
});
SendOrCancel.displayName = "SendOrCancel";

const ComposerAddAttachmentButton = memo(() => {
  const aui = useAui();
  const inputRef = useRef<HTMLInputElement>(null);
  const disabled = useAuiState((s) => !s.composer.isEditing);

  const handleClick = useCallback(() => {
    if (disabled) return;
    const input = inputRef.current;
    if (!input) return;
    input.value = "";
    input.click();
  }, [disabled]);

  const handleChange = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    if (files.length === 0 || disabled) return;

    try {
      for (const file of files) {
        await aui.composer().addAttachment(file);
      }
    } catch (err) {
      toast.error(`Failed to add attachment: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [aui, disabled]);

  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleChange}
      />
      <button
        type="button"
        onClick={handleClick}
        disabled={disabled}
        className="w-8 h-8 sm:w-8 sm:h-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-full hover:bg-accent flex items-center justify-center transition-colors text-muted-foreground hover:text-foreground cursor-pointer disabled:cursor-default disabled:opacity-60"
        title="Attach files"
        aria-label="Attach files"
      >
        <Paperclip className="w-4 h-4" />
      </button>
    </>
  );
});
ComposerAddAttachmentButton.displayName = "ComposerAddAttachmentButton";

const VOICE_BETA_KEY = "voice-beta-acknowledged";

const VoiceCallButton = ({ onClick }: { onClick?: () => void }) => {
  const [showBetaWarning, setShowBetaWarning] = useState(false);

  const handleClick = useCallback(() => {
    if (localStorage.getItem(VOICE_BETA_KEY)) {
      onClick?.();
    } else {
      setShowBetaWarning(true);
    }
  }, [onClick]);

  const handleAccept = useCallback(() => {
    localStorage.setItem(VOICE_BETA_KEY, "1");
    setShowBetaWarning(false);
    onClick?.();
  }, [onClick]);

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        title="Voice call"
        aria-label="Voice call"
        className="shrink-0 w-8 h-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-full bg-[hsl(var(--brand-icon))] text-white flex items-center justify-center hover:bg-[hsl(var(--brand-icon))]/90 transition-colors"
      >
        <AudioLines className="w-4 h-4" />
      </button>
      <AlertDialog open={showBetaWarning} onOpenChange={setShowBetaWarning}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Voice Mode (Beta)</AlertDialogTitle>
            <AlertDialogDescription>
              Voice mode is an experimental feature and is still a work in progress. It may be unreliable in noisy conditions and you may experience unexpected behaviour.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleAccept}>I understand</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

// Subscribes to composer.text in isolation and debounces the localStorage
// write. Returns null. Mounted inside Composer so the parent doesn't have
// to re-subscribe to text on every keystroke (which would force every
// sibling button to re-render).
const ComposerDraftPersister = ({ draftKey }: { draftKey: string | null }) => {
  const text = useAuiState((s) => s.composer.text);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!draftKey) return;
    if (lastKeyRef.current !== draftKey) lastKeyRef.current = draftKey;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      if (text) {
        window.localStorage.setItem(draftKey, text);
      } else {
        window.localStorage.removeItem(draftKey);
      }
    }, 300);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [draftKey, text]);

  // Flush on unmount so navigating away doesn't lose an in-flight draft.
  useEffect(() => {
    return () => {
      const key = lastKeyRef.current;
      if (!key) return;
      if (text) {
        window.localStorage.setItem(key, text);
      } else {
        window.localStorage.removeItem(key);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return null;
};

const Composer = ({ extra, placeholder, compact, minRows = 1, onVoiceCall, voiceMode, onVoiceEnd, hideAttachments, hideVoiceCall }: { extra?: ReactNode; placeholder?: string; compact?: boolean; minRows?: number; onNewChat?: () => void; onVoiceCall?: () => void; voiceMode?: boolean; onVoiceEnd?: () => void; hideAttachments?: boolean; hideVoiceCall?: boolean }) => {
  const { overrideHidden: sidebarHidden } = useSidebarCollapse();
  const composerRef = useRef<HTMLFormElement>(null);
  const [recorderState, recorderControls] = useAudioRecorder();
  const audioCtx = useAudioRecording();
  const { settings: voiceSettings } = useVoiceSettings();
  const voiceEnabled = useVoiceEnabled();
  const aui = useAui();
  const uploadProgress = useChatUploadProgress();
  const composerIsEmpty = useAuiState((s) => s.composer.isEmpty);
  const isRunning = useAuiState((s) => s.thread.isRunning);
  const { queuedCount, sessionKey: composerSessionKey } = useChatComposer();
  const queueComposerDraft = useQueueComposerDraft();

  // Allow Enter to queue messages while the LLM is running.
  // The library's ComposerInput blocks Enter when isRunning, so we intercept first.
  const handleComposerKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey && isRunning && !composerIsEmpty) {
      e.preventDefault();
      queueComposerDraft();
    }
  }, [isRunning, composerIsEmpty, queueComposerDraft]);

  // Mobile: submit when the keyboard is dismissed (iOS checkmark / swipe-down).
  // These fire blur with no relatedTarget. Ignore blur when focus moves to
  // another element inside the composer (attachment button, model selector, etc.).
  const handleComposerBlur = useCallback((e: React.FocusEvent<HTMLTextAreaElement>) => {
    if (composerIsEmpty) return;
    if (!window.matchMedia("(max-width: 768px)").matches) return;
    if (e.relatedTarget && composerRef.current?.contains(e.relatedTarget as Node)) return;
    queueComposerDraft();
  }, [composerIsEmpty, queueComposerDraft]);

  // Convert large plain-text clipboard pastes into a synthetic text-file
  // attachment rather than dumping sprawling text into the composer.
  const handleComposerPaste = useCallback(async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    // Don't hijack if the user pasted files/images -- the library handles those.
    if (dt.files && dt.files.length > 0) return;
    const text = dt.getData("text/plain");
    if (!text) return;
    if (text.length < CLIPBOARD_PASTE_CHAR_THRESHOLD && text.split("\n").length < CLIPBOARD_PASTE_LINE_THRESHOLD) return;

    e.preventDefault();
    const fileName = makeClipboardPasteFileName();
    const file = new File([text], fileName, { type: "text/plain" });
    try {
      await aui.composer().addAttachment(file);
    } catch (err) {
      toast.error(`Failed to attach pasted text: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [aui]);

  // Persist composer draft to localStorage. The save itself runs in a
  // separate leaf component so the parent doesn't subscribe to composerText
  // (which fires on every keystroke and would cascade re-renders across
  // every child here).
  const draftKey = composerSessionKey ? `agency-agent:composer-draft:${composerSessionKey}` : null;
  const draftRestoredRef = useRef(false);
  useEffect(() => {
    if (!draftKey || draftRestoredRef.current) return;
    draftRestoredRef.current = true;
    const saved = window.localStorage.getItem(draftKey);
    if (saved) {
      aui.composer().setText(saved);
    }
  }, [draftKey, aui]);

  const handleStartRecording = useCallback(async () => {
    // start() transitions phase: idle -> warming -> recording
    // The UI reacts to phase changes automatically
    try {
      if (voiceSettings.streamingEnabled) {
        const chunkMs = Math.max(1, voiceSettings.streamingChunkSec) * 1000;
        await recorderControls.start({
          chunkMs,
          vadThreshold: voiceSettings.vadEnabled ? voiceSettings.vadThreshold : undefined,
          onChunk: (blob, meta) => {
            // Fire-and-forget: each chunk uploads + sends as its own message.
            audioCtx.sendAudioChunk(blob, meta).catch((err) => {
              toast.error(describeChatAttachmentUploadError(err));
            });
          },
        });
      } else {
        await recorderControls.start();
      }
    } catch (err) {
      recorderControls.setIdle();
      const msg = err instanceof DOMException && err.name === "NotAllowedError"
        ? "Microphone access denied. Check your browser permissions."
        : `Could not start recording: ${err instanceof Error ? err.message : String(err)}`;
      toast.error(msg);
    }
  }, [recorderControls, voiceSettings.streamingEnabled, voiceSettings.streamingChunkSec, voiceSettings.vadEnabled, voiceSettings.vadThreshold, audioCtx]);

  const handleRecordingComplete = useCallback(async (blob: Blob) => {
    recorderControls.setSending();
    try {
      await audioCtx.sendAudio(blob);
    } catch (err) {
      toast.error(describeChatAttachmentUploadError(err));
    } finally {
      recorderControls.setIdle();
    }
  }, [audioCtx, recorderControls]);

  const handleRecordingCancel = useCallback(() => {
    // cancel() resets phase to idle
  }, []);

  const handleComposerSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    if (composerIsEmpty) return;
    event.preventDefault();
    queueComposerDraft();
  }, [composerIsEmpty, queueComposerDraft]);

  // Sending: audio sent, waiting for transcription / upload
  if (recorderState.phase === "sending") {
    return (
      <div className={cn("px-3 relative z-30", compact ? "pb-3 w-full" : "pb-8 w-full max-w-[795px] mx-auto")}>
        <div className="border border-border rounded-lg bg-card">
          <div className="flex items-center justify-center gap-2 px-4 py-4 text-muted-foreground">
            <Loader2 className="w-4 h-4 animate-spin" />
            <span className="text-sm">Sending audio...</span>
          </div>
        </div>
      </div>
    );
  }

  // Recording: full waveform UI
  if (recorderState.phase === "recording") {
    return (
      <div className={cn("px-3 relative z-30", compact ? "pb-3 w-full" : "pb-8 w-full max-w-[795px] mx-auto")}>
        <div className="border border-border rounded-lg bg-card">
          <AudioRecorder
            state={recorderState}
            controls={recorderControls}
            onComplete={handleRecordingComplete}
            onCancel={handleRecordingCancel}
          />
        </div>
      </div>
    );
  }

  return (
    <div className={cn("relative z-30", sidebarHidden ? "px-0 w-full" : cn("px-3", compact ? "w-full" : "w-full max-w-[795px] mx-auto"))} style={{ paddingBottom: sidebarHidden ? "0px" : `calc(${compact ? "0.75rem" : "2rem"} + env(safe-area-inset-bottom, 0px))`, ...(voiceMode ? { pointerEvents: "none" as const } : undefined) }}>
      {/* Composer -- fades out but holds space when voiceMode is on */}
      <div
        style={{
          transition: "opacity 250ms ease-in-out",
          opacity: voiceMode ? 0 : 1,
          pointerEvents: voiceMode ? "none" : "auto",
        }}
      >
      <QueuedMessagesPanel compact={compact} />
      {/*
       * Chat composer — indigo halo applied DIRECTLY via box-shadow on
       * the ComposerPrimitive.Root (not via a wrapper). The earlier
       * wrapper approach with `composer-border-glow` used a `::after`
       * conic-gradient that, in some browsers, rendered on top of the
       * input itself and made the typing area invisible (operator
       * report: "where do i type now"). The safer pattern here is just
       * a static indigo glow + slightly thicker indigo border, no
       * pseudo-elements involved.
       */}
      <ComposerPrimitive.Root
        ref={composerRef}
        onSubmit={handleComposerSubmit}
        className={cn(
          "composer-root flex bg-card transition-all",
          sidebarHidden
            ? "border-t border-border"
            : cn(
                "border border-border/80 shadow-[0_2px_8px_-2px_rgba(13,13,18,0.06)] hover:border-border focus-within:border-brand-icon/40 focus-within:shadow-[0_0_0_3px_hsl(var(--brand-icon)/0.12),0_2px_12px_-2px_rgba(13,13,18,0.08)]",
                queuedCount > 0 ? "rounded-b-[40px] rounded-t-none" : "rounded-[40px]",
              ),
        )}
      >
        <div className="flex flex-col flex-1 min-w-0">
          <ComposerDraftPersister draftKey={draftKey} />
          <div className="flex gap-2 px-3 pt-3 empty:hidden flex-wrap">
            <ComposerPrimitive.Attachments
              components={{
                Image: ComposerAttachmentItem,
                Document: ComposerAttachmentItem,
                File: ComposerAttachmentItem,
              }}
            />
          </div>
          <SlashCommandPalette />
          {uploadProgress.active && (
            <div className="px-4 pt-1 pb-2">
              <div className="mb-1 flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate">{uploadProgress.label}</span>
                  {uploadProgress.canCancel && uploadProgress.cancel && (
                    <button
                      type="button"
                      onClick={uploadProgress.cancel}
                      className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                      title="Cancel upload"
                      aria-label="Cancel upload"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
                <span>{uploadProgress.value}%</span>
              </div>
              <Progress value={uploadProgress.value} className="h-1.5 bg-muted" />
            </div>
          )}
          {/*
           * ChatGPT/Claude composer layout: input is the top row, taking
           * the full bubble width; controls (model + attach left, mic +
           * voice + send right) live on a second row underneath. This
           * lets long messages wrap inside the full bubble instead of
           * being squeezed into the middle column between the side
           * controls.
           */}
          <div className="flex flex-col px-3 pt-2.5 pb-2 min-w-0 gap-1">
            <ComposerPrimitive.Input
              placeholder={placeholder ?? "Ask anything"}
              className="w-full min-w-0 resize-none bg-transparent px-2 py-1 text-base text-foreground placeholder:text-muted-foreground outline-none"
              minRows={minRows}
              maxRows={16}
              autoFocus
              enterKeyHint="send"
              onKeyDown={handleComposerKeyDown}
              onBlur={handleComposerBlur}
              onPaste={handleComposerPaste}
            />
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1 shrink-0">
                {extra}
                <ModelMenuPopover />
                {!hideAttachments && <ComposerAddAttachmentButton />}
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={handleStartRecording}
                  disabled={recorderState.phase === "warming"}
                  title="Record audio"
                  aria-label="Record audio"
                  className="shrink-0 w-8 h-8 min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 rounded-full hover:bg-accent flex items-center justify-center transition-colors text-muted-foreground hover:text-foreground cursor-pointer disabled:cursor-default disabled:opacity-60"
                >
                  {recorderState.phase === "warming"
                    ? <Loader2 className="w-4 h-4 animate-spin" />
                    : <Mic className="w-4 h-4" />}
                </button>
                {voiceEnabled && !hideVoiceCall && <VoiceCallButton onClick={onVoiceCall} />}
                <SendOrCancel />
              </div>
            </div>
          </div>
        </div>
      </ComposerPrimitive.Root>
      </div>

    </div>
  );
};

/** Extract copyable plain text from a message's content parts. */
function extractMessageText(content: readonly { type: string; text?: string; [key: string]: unknown }[]): string {
  return content
    .filter((p): p is { type: string; text: string } => p.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

type UserContentPart = {
  type: string;
  text?: string;
  image?: string;
  data?: string;
  filename?: string;
  mimeType?: string;
  workspaceId?: string;
  path?: string;
  url?: string;
  [key: string]: unknown;
};

type UserFileContentPart = {
  type: "file";
  data: string;
  filename?: string;
  mimeType: string;
  workspaceId?: string;
  path?: string;
  size?: number;
};

type UserImageContentPart = {
  type: "image";
  image: string;
  filename?: string;
  mimeType?: string;
  workspaceId?: string;
  path?: string;
};

type FileCardShape = "standalone" | "top" | "middle" | "bottom";

function extractFileParts(content: readonly UserContentPart[]): UserFileContentPart[] {
  return content.filter((part): part is UserFileContentPart =>
    part.type === "file" &&
    typeof part.data === "string" &&
    typeof part.mimeType === "string" &&
    !part.mimeType.startsWith("image/"),
  );
}

function extractImageParts(content: readonly UserContentPart[]): UserImageContentPart[] {
  return content.flatMap((part) => {
    if (part.type === "image" && typeof part.image === "string") {
      return [part];
    }
    if (
      part.type === "file" &&
      typeof part.data === "string" &&
      typeof part.mimeType === "string" &&
      part.mimeType.startsWith("image/")
    ) {
      return [{
        type: "image" as const,
        image: part.data,
        filename: part.filename,
        mimeType: part.mimeType,
        workspaceId: part.workspaceId,
        path: part.path,
      }];
    }
    return [];
  });
}

function getFileCardShape(index: number, total: number, attachedToText: boolean): FileCardShape {
  if (total <= 1) return attachedToText ? "bottom" : "standalone";
  if (index === total - 1) return "bottom";
  if (index === 0 && !attachedToText) return "top";
  return "middle";
}

/** Small copy button for message text. */
const MessageCopyButton = ({ text }: { text: string }) => {
  const [copied, setCopied] = useState(false);
  if (!text) return null;
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      title="Copy message"
      className="inline-flex items-center p-1 rounded text-muted-foreground/50 hover:text-foreground transition-colors"
    >
      {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
    </button>
  );
};

/** Extract the transcript seq numbers from a message's custom metadata. */
function getTranscriptSeqs(message: { metadata?: { custom?: unknown } }): number[] {
  const custom = message.metadata?.custom as Record<string, unknown> | undefined;
  const seqs = custom?.transcriptSeqs;
  return Array.isArray(seqs) ? (seqs as number[]) : [];
}

/** Try again button -- rewinds and resends the user message. */
const MessageReplayButton = ({ text }: { text: string }) => {
  const { onReplayMessage } = useContext(MessageCallbacksContext);
  const message = useMessage();
  const seqs = getTranscriptSeqs(message);
  if (!onReplayMessage || !text || message.role !== "user" || !seqs.length) return null;
  return (
    <button
      type="button"
      onClick={() => onReplayMessage(seqs, text)}
      title="Try again"
      className="inline-flex items-center p-1 rounded text-muted-foreground/50 hover:text-foreground transition-colors"
    >
      <RefreshCw className="w-3.5 h-3.5" />
    </button>
  );
};

/** Edit button -- lets the user edit and resend a message (rewinds to that point). */
const MessageEditButton = ({ text }: { text: string }) => {
  const { onReplayMessage } = useContext(MessageCallbacksContext);
  const message = useMessage();
  const seqs = getTranscriptSeqs(message);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(text);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  if (!onReplayMessage || !text || message.role !== "user" || !seqs.length) return null;

  if (editing) {
    return (
      <div className="w-full max-w-[95vw] sm:max-w-[80%] ml-auto mt-1">
        <textarea
          ref={textareaRef}
          value={editText}
          onChange={(e) => setEditText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              if (editText.trim()) {
                onReplayMessage(seqs, editText.trim());
                setEditing(false);
              }
            }
            if (e.key === "Escape") setEditing(false);
          }}
          className="w-full text-sm bg-muted rounded-lg px-3 py-2 outline-none ring-1 ring-primary resize-none min-h-[60px]"
          autoFocus
        />
        <div className="flex justify-end gap-1.5 mt-1">
          <button
            onClick={() => setEditing(false)}
            className="text-xs px-2 py-1 rounded text-muted-foreground hover:text-foreground transition-colors"
          >
            Cancel
          </button>
          <button
            onClick={() => {
              if (editText.trim()) {
                onReplayMessage(seqs, editText.trim());
                setEditing(false);
              }
            }}
            className="text-xs px-2 py-1 rounded bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            Send
          </button>
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => { setEditText(text); setEditing(true); }}
      title="Edit and resend"
      className="inline-flex items-center p-1 rounded text-muted-foreground/50 hover:text-foreground transition-colors"
    >
      <Pencil className="w-3.5 h-3.5" />
    </button>
  );
};

const MessageOverflowMenu = () => {
  const { onForkAtMessage, onDeleteMessage, onRewindToMessage } = useContext(MessageCallbacksContext);
  const message = useMessage();
  const seqs = getTranscriptSeqs(message);
  if (!seqs.length) return null;
  if (!onForkAtMessage && !onDeleteMessage && !onRewindToMessage) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="Message actions"
          className="inline-flex items-center justify-center w-7 h-7 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 data-[state=open]:text-foreground transition-opacity"
        >
          <MoreHorizontal className="w-4 h-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[180px]">
        {onForkAtMessage && (
          <DropdownMenuItem onClick={() => onForkAtMessage(seqs)}>
            <GitFork className="w-4 h-4 mr-2" />
            Fork from here
          </DropdownMenuItem>
        )}
        {onRewindToMessage && message.role !== "user" && (
          <DropdownMenuItem onClick={() => onRewindToMessage(seqs)}>
            <RotateCcw className="w-4 h-4 mr-2" />
            Rewind to here
          </DropdownMenuItem>
        )}
        {onDeleteMessage && (onForkAtMessage || onRewindToMessage) && <DropdownMenuSeparator />}
        {onDeleteMessage && (
          <DropdownMenuItem
            onClick={() => onDeleteMessage(seqs)}
            className="text-destructive focus:text-destructive focus:bg-destructive/10"
          >
            <Trash2 className="w-4 h-4 mr-2" />
            Delete message
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};

/** Inline image attachment with no extra card padding. Click opens the workspace viewer when possible. */
const UserImagePart = ({
  image,
  filename,
  mimeType,
  workspaceId,
  path,
  shape = "standalone",
}: {
  image: string;
  filename?: string;
  mimeType?: string;
  workspaceId?: string;
  path?: string;
  shape?: FileCardShape;
}) => {
  const { onWorkspaceOpen } = useContext(MessageCallbacksContext);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const canOpenWorkspace = Boolean(onWorkspaceOpen && workspaceId && path);
  const shellClassName =
    shape === "standalone"
      ? "rounded-xl border border-border/70"
      : shape === "top"
        ? "rounded-t-xl border border-border/70"
        : shape === "bottom"
          ? "rounded-b-xl border border-border/70 border-t-0"
          : "border border-border/70 border-t-0 rounded-none";

  const imageNode = error ? (
    <div className="flex min-h-[180px] items-center justify-center bg-muted">
      <Image className="w-6 h-6 text-muted-foreground" />
    </div>
  ) : (
    <>
      {!loaded && (
        <div className="absolute inset-0 bg-muted animate-pulse" />
      )}
      <img
        src={image}
        alt={filename || ""}
        className={cn(
          "block max-h-[340px] w-auto max-w-full object-contain bg-background",
          loaded ? "relative" : "relative opacity-0",
        )}
        onLoad={() => setLoaded(true)}
        onError={() => setError(true)}
      />
    </>
  );

  return (
    <div className={cn("inline-block max-w-full align-top overflow-hidden bg-background/60", shellClassName)}>
      {canOpenWorkspace ? (
        <button
          type="button"
          onClick={() => onWorkspaceOpen?.({ workspaceId: workspaceId!, path })}
          className="relative block max-w-full cursor-pointer transition-colors hover:bg-background"
          title={filename ? `Open ${filename} in workspace viewer` : "Open in workspace viewer"}
          aria-label={filename ? `Open ${filename} in workspace viewer` : "Open image in workspace viewer"}
        >
          {imageNode}
          {(filename || mimeType) && (
            <span className="pointer-events-none absolute bottom-2 left-2 rounded-xl bg-background/80 px-2 py-1 text-[10px] text-muted-foreground backdrop-blur-sm">
              {filename || mimeType}
            </span>
          )}
        </button>
      ) : (
        <div className="relative block max-w-full">
          {imageNode}
          {(filename || mimeType) && (
            <span className="pointer-events-none absolute bottom-2 left-2 rounded-xl bg-background/80 px-2 py-1 text-[10px] text-muted-foreground backdrop-blur-sm">
              {filename || mimeType}
            </span>
          )}
        </div>
      )}
    </div>
  );
};

const UserFilePart = ({
  data,
  filename,
  mimeType,
  workspaceId,
  path,
  shape = "standalone",
}: {
  data: string;
  filename?: string;
  mimeType: string;
  workspaceId?: string;
  path?: string;
  shape?: FileCardShape;
}) => {
  const { onWorkspaceOpen } = useContext(MessageCallbacksContext);
  const label = filename || "Attachment";
  const canOpenWorkspace = Boolean(onWorkspaceOpen && workspaceId && path);
  const shellClassName =
    shape === "standalone"
      ? "rounded-xl border border-border/70"
      : shape === "top"
        ? "rounded-t-xl border border-border/70"
        : shape === "bottom"
          ? "rounded-b-xl border border-border/70 border-t-0"
          : "border border-border/70 border-t-0 rounded-none";

  const content = (
    <>
      <FileText className="h-4 w-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{label}</span>
        <span className="block truncate text-[11px] text-muted-foreground">{mimeType}</span>
        {canOpenWorkspace && (
          <span className="block truncate text-[10px] text-muted-foreground/80">
            Open in workspace viewer
          </span>
        )}
      </span>
    </>
  );

  return (
    <div className={`flex items-stretch overflow-hidden bg-background/60 ${shellClassName}`}>
      {canOpenWorkspace ? (
        <button
          type="button"
          onClick={() => onWorkspaceOpen?.({ workspaceId: workspaceId!, path })}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-background"
        >
          {content}
        </button>
      ) : (
        <a
          href={data}
          download={filename || "attachment"}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 no-underline transition-colors hover:bg-background"
        >
          {content}
        </a>
      )}
      <a
        href={data}
        download={filename || "attachment"}
        className="flex shrink-0 items-center justify-center border-l border-border/70 px-3 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
        aria-label={`Download ${label}`}
        title={`Download ${label}`}
      >
        <Download className="h-4 w-4" />
      </a>
    </div>
  );
};

/** Inline card for a sent clipboard-paste attachment. Click opens the text in a modal. */
const UserClipboardPart = ({
  data,
  filename,
  size,
  shape = "standalone",
}: {
  data: string;
  filename?: string;
  size?: number;
  shape?: FileCardShape;
}) => {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | undefined>(undefined);
  const [error, setError] = useState(false);
  const fetchedRef = useRef(false);

  const loadText = useCallback(async () => {
    if (fetchedRef.current || !data) return;
    fetchedRef.current = true;
    try {
      if (data.startsWith("data:")) {
        const commaIdx = data.indexOf(",");
        const payload = commaIdx >= 0 ? data.slice(commaIdx + 1) : "";
        const isBase64 = /;base64/i.test(data.slice(0, commaIdx >= 0 ? commaIdx : 0));
        const decoded = isBase64
          ? decodeURIComponent(escape(atob(payload)))
          : decodeURIComponent(payload);
        setText(decoded);
        return;
      }
      const res = await fetch(data);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setText(await res.text());
    } catch {
      setError(true);
      fetchedRef.current = false;
    }
  }, [data]);

  const handleOpen = useCallback(() => {
    void loadText();
    setOpen(true);
  }, [loadText]);

  const shellClassName =
    shape === "standalone"
      ? "rounded-xl border border-border/70"
      : shape === "top"
        ? "rounded-t-xl border border-border/70"
        : shape === "bottom"
          ? "rounded-b-xl border border-border/70 border-t-0"
          : "border border-border/70 border-t-0 rounded-none";

  const sizeLabel = typeof size === "number"
    ? `${size.toLocaleString()} chars`
    : undefined;

  return (
    <>
      <button
        type="button"
        onClick={handleOpen}
        className={cn(
          "flex w-full min-w-0 items-center gap-2 overflow-hidden bg-background/60 px-3 py-2 text-left transition-colors hover:bg-background",
          shellClassName,
        )}
        title="Open pasted text"
      >
        <Clipboard className="h-4 w-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium text-foreground">Pasted text</span>
          <span className="block truncate text-[11px] text-muted-foreground">
            {filename}{sizeLabel ? ` · ${sizeLabel}` : ""}
          </span>
        </span>
        <span className="shrink-0 text-[10px] text-muted-foreground/80">Click to view</span>
      </button>
      <ClipboardPreviewDialog
        open={open}
        onOpenChange={setOpen}
        text={error ? "(Failed to load pasted text.)" : text}
        fileName={filename}
      />
    </>
  );
};

/** Renders internal task completion events as structured cards. */
const InternalEventCard = ({ data }: { data: ParsedInternalContext }) => {
  const storeKey = `internal-${data.events.map((e) => e.task).join(",")}`;
  const [expandedIdx, setExpandedIdx] = useCardExpanded(storeKey);
  const agents = useAgentList();

  return (
    <div className="my-2 rounded-lg border border-border overflow-hidden">
      <div className="flex items-center gap-2 px-3 py-2 bg-muted/50 border-b border-border">
        <div className="w-1.5 h-1.5 rounded-full bg-brand-icon shrink-0" />
        <span className="text-xs font-medium text-foreground">
          Task {data.events.length === 1 ? "completion" : "completions"}
        </span>
        <span className="ml-auto text-[11px] text-muted-foreground">
          {data.events.length} event{data.events.length !== 1 ? "s" : ""}
        </span>
      </div>
      <div className="divide-y divide-border">
        {data.events.map((ev, i) => {
          const style = statusStyle(normaliseEventStatus(ev.status));
          const isExpanded = expandedIdx === i;
          const hasResult = ev.result && ev.result !== "(no output)";
          // Resolve the agent that produced the event so we can render the
          // same Slack-style bubble shape the inline transcript uses: 32px
          // round avatar on the left, bold agent name on top, prose body
          // below. Operators see who's speaking at a glance.
          const agent = ev.agentId ? agents.find((a) => a.id === ev.agentId) : undefined;
          const agentDisplayName = agent?.identity?.name || agent?.name || ev.agentId;
          const agentAvatar = ev.agentId ? getAgentAvatarUrl(agent ?? { id: ev.agentId }) : null;
          // Trim very long results to a 4-line preview by default; clicking
          // the bubble expands to the full CopyablePre.
          const previewText = hasResult ? ev.result.split("\n").slice(0, 8).join("\n") : "";
          const isTruncated = hasResult && ev.result.length > previewText.length;
          return (
            <div key={i} className="px-3 py-3">
              <div
                className={`flex items-start gap-3 ${hasResult ? "cursor-pointer" : "cursor-default"}`}
                onClick={() => hasResult && setExpandedIdx(isExpanded ? null : i)}
                role={hasResult ? "button" : undefined}
                tabIndex={hasResult ? 0 : undefined}
                onKeyDown={(e) => {
                  if (!hasResult) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setExpandedIdx(isExpanded ? null : i);
                  }
                }}
              >
                {agentAvatar ? (
                  <img
                    src={agentAvatar}
                    alt={agentDisplayName ?? ""}
                    className="w-8 h-8 rounded-full object-cover shrink-0 ring-2 ring-card shadow-sm"
                    draggable={false}
                  />
                ) : (
                  <div className="w-8 h-8 rounded-full bg-muted shrink-0" />
                )}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    {agentDisplayName && (
                      <span className="text-[11px] font-bold text-foreground leading-tight">{agentDisplayName}</span>
                    )}
                    <span className="text-[11px] text-muted-foreground truncate max-w-[260px]">{ev.task}</span>
                    <span className={`ml-auto shrink-0 px-1.5 py-0.5 rounded text-[11px] font-medium ${style.bg} ${style.text}`}>
                      {style.label}
                    </span>
                  </div>
                  {hasResult && (
                    <p className="text-[13.5px] text-foreground whitespace-pre-wrap leading-relaxed mt-1 break-words">
                      {isExpanded ? ev.result : previewText}
                      {!isExpanded && isTruncated && (
                        <span className="text-muted-foreground italic"> … show full</span>
                      )}
                    </p>
                  )}
                  {ev.statsLine && (
                    <div className="text-[11px] text-muted-foreground mt-1.5">
                      {ev.statsLine.replace(/^Stats:\s*/, "")}
                    </div>
                  )}
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

// ── System event badges / cards ──────────────────────────────────────

const HeartbeatOkBadge = () => (
  <div className="my-2 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-3 py-1.5">
    <Activity className="w-3.5 h-3.5 text-[hsl(var(--status-done))] shrink-0" />
    <span className="text-xs font-medium text-muted-foreground">Heartbeat OK</span>
  </div>
);

const HeartbeatPollBadge = () => (
  <div className="my-2 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-3 py-1.5">
    <Activity className="w-3.5 h-3.5 text-blue-500 shrink-0" />
    <span className="text-xs font-medium text-muted-foreground">Heartbeat poll</span>
  </div>
);

const ScheduledReminderCard = ({ content }: { content: string }) => (
  <div className="my-2 rounded-lg border border-border overflow-hidden">
    <div className="flex items-center gap-2 px-3 py-2 bg-muted/50 border-b border-border">
      <Bell className="w-3.5 h-3.5 text-[hsl(var(--status-warn))] shrink-0" />
      <span className="text-xs font-medium text-foreground">Scheduled reminder</span>
    </div>
    <div className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">{content}</div>
  </div>
);

const AsyncCommandCard = () => (
  <div className="my-2 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-3 py-1.5">
    <Terminal className="w-3.5 h-3.5 text-brand-icon shrink-0" />
    <span className="text-xs font-medium text-muted-foreground">Async command completed</span>
  </div>
);

const AbortNoticeBadge = () => (
  <div className="my-2 inline-flex items-center gap-1.5 rounded-xl border border-border bg-muted/50 px-3 py-1.5">
    <Square className="w-3 h-3 text-[hsl(var(--status-warn))] shrink-0 fill-orange-500" />
    <span className="text-xs font-medium text-muted-foreground">Response interrupted</span>
  </div>
);

const SystemEventCard = ({ content }: { content: string }) => (
  <div className="my-2 rounded-lg border border-border overflow-hidden">
    <div className="flex items-center gap-2 px-3 py-2 bg-muted/50 border-b border-border">
      <Activity className="w-3.5 h-3.5 text-blue-500 shrink-0" />
      <span className="text-xs font-medium text-foreground">System event</span>
    </div>
    <div className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">{content}</div>
  </div>
);

const JobCompletionCard = ({ title, summary }: { title: string; summary: string }) => (
  <div className="my-2 rounded-lg border border-border overflow-hidden">
    <div className="flex items-center gap-2 px-3 py-2 bg-muted/50 border-b border-border">
      <CheckCircle className="w-3.5 h-3.5 text-[hsl(var(--status-done))] shrink-0" />
      <span className="text-xs font-medium text-foreground">Job complete</span>
      <span className="ml-auto text-[11px] text-muted-foreground truncate max-w-[60%]">{title}</span>
    </div>
    {summary && (
      <div className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">{summary}</div>
    )}
  </div>
);

const CronTriggerCard = ({ name, prompt }: { name: string; prompt: string }) => (
  <div className="my-2 rounded-lg border border-border overflow-hidden">
    <div className="flex items-center gap-2 px-3 py-2 bg-muted/50 border-b border-border">
      <Clock className="w-3.5 h-3.5 text-[hsl(var(--status-running))] shrink-0" />
      <span className="text-xs font-medium text-foreground">Cron job</span>
      <span className="ml-auto text-[11px] text-muted-foreground truncate max-w-[60%]">{name}</span>
    </div>
    {prompt && (
      <div className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">{prompt}</div>
    )}
  </div>
);

const ABORT_NOTICE_RE = /\[Response interrupted by user\]/;
const HEARTBEAT_OK_RE = /^\s*HEARTBEAT_OK\s*$/;
const HEARTBEAT_POLL_RE = /Read HEARTBEAT\.md if it exists/;
const SCHEDULED_REMINDER_RE = /A scheduled reminder has been triggered/;
const ASYNC_COMMAND_RE = /An async command you ran earlier has completed/;
const REMINDER_CONTENT_RE = /The reminder content is:\s*\n*([\s\S]*?)(?:\n\n(?:Handle this reminder|Please relay this reminder))/;
const SYSTEM_EVENT_RE = /^System:\s*\[.*?\]/;
const JOB_COMPLETION_RE = /^\[job-completion\]/;
const JOB_COMPLETION_TITLE_RE = /\*\*Job complete:\s*(.*?)\*\*/;
const CRON_TRIGGER_RE = /^\[cron:[a-f0-9-]+\s+(.*?)\]\s*([\s\S]*)/;

function parseReminderContent(text: string): string {
  const m = text.match(REMINDER_CONTENT_RE);
  if (m) return m[1].trim();
  // Fallback: extract content after "System: [timestamp]" prefix
  const first = text.split("\n")[0];
  const pfx = first.match(/^System:\s*\[.*?\]\s*(.*)/);
  if (pfx) return pfx[1].trim();
  return text.split("\n")[0].trim();
}

function parseSystemEventContent(text: string): string {
  const first = text.split("\n")[0];
  const m = first.match(/^System:\s*\[.*?\]\s*(.*)/);
  return m ? m[1].trim() : first.trim();
}

function parseJobCompletion(text: string): { title: string; summary: string } | null {
  if (!JOB_COMPLETION_RE.test(text)) return null;
  const titleMatch = text.match(JOB_COMPLETION_TITLE_RE);
  const title = titleMatch ? titleMatch[1].trim() : "Untitled";
  // Summary is everything after the **Job complete: ...** line
  const afterTitle = text.replace(JOB_COMPLETION_RE, "").replace(JOB_COMPLETION_TITLE_RE, "").trim();
  return { title, summary: afterTitle };
}

function parseCronTrigger(text: string): { name: string; prompt: string } | null {
  const m = text.match(CRON_TRIGGER_RE);
  if (!m) return null;
  const name = m[1].trim();
  // Strip boilerplate: "Current time: ..." line and the trailing delivery instructions
  const raw = m[2].trim();
  const cleaned = raw
    .replace(/Current time:.*$/m, "")
    .replace(/Return your summary as plain text;[\s\S]*$/, "")
    .trim();
  return { name, prompt: cleaned };
}

/** Detect system-injected heartbeat / cron / exec / job-completion / abort messages and render as cards. */
function parseSystemEventCard(text: string): React.ReactNode | null {
  if (ABORT_NOTICE_RE.test(text)) return <AbortNoticeBadge />;
  if (HEARTBEAT_OK_RE.test(text)) return <HeartbeatOkBadge />;
  const job = parseJobCompletion(text);
  if (job) return <JobCompletionCard title={job.title} summary={job.summary} />;
  const cron = parseCronTrigger(text);
  if (cron) return <CronTriggerCard name={cron.name} prompt={cron.prompt} />;
  if (SCHEDULED_REMINDER_RE.test(text)) return <ScheduledReminderCard content={parseReminderContent(text)} />;
  if (ASYNC_COMMAND_RE.test(text)) return <AsyncCommandCard />;
  if (HEARTBEAT_POLL_RE.test(text)) return <HeartbeatPollBadge />;
  if (SYSTEM_EVENT_RE.test(text)) return <SystemEventCard content={parseSystemEventContent(text)} />;
  return null;
}

const SmartTextInner = ({ text }: { text: string }) => {
  const { onArtifactOpen, onWorkspaceOpen } = useContext(MessageCallbacksContext);
  const masked = maskSecrets(text);
  const eventCard = parseSystemEventCard(masked);
  if (eventCard) return eventCard;
  const subagent = parseSubagentContext(masked);
  if (subagent) {
    return <SubagentContextCard data={subagent} />;
  }
  const internal = parseInternalContext(masked);
  if (internal) {
    return <InternalEventCard data={internal} />;
  }
  return <MarkdownText text={masked} onArtifactOpen={onArtifactOpen} onWorkspaceOpen={onWorkspaceOpen} />;
};

// Frank's ce47a703 perf fix: memo on text-only equality skips ReactMarkdown's
// expensive re-parse when settled messages re-render during streaming.
const SmartText = memo(SmartTextInner, (prev, next) => prev.text === next.text);

function getUserContentParts(content: ReturnType<typeof useMessage>["content"]): ReadonlyArray<UserContentPart> {
  return Array.isArray(content) ? (content as ReadonlyArray<UserContentPart>) : [];
}

/** Check if message content is a system-originated message (subagent/internal/system-event). */
function isSystemOriginatedMessage(content: ReturnType<typeof useMessage>["content"]): boolean {
  const parts = getUserContentParts(content);
  if (parts.length === 0) return false;
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string") {
      if (part.text.includes(SUBAGENT_CONTEXT_MARKER) || part.text.includes(INTERNAL_EVENT_MARKER)) {
        return true;
      }
      if (parseSystemEventCard(part.text) !== null) {
        return true;
      }
    }
  }
  return false;
}

/** Stable component refs for MessagePrimitive.Content -- no inline arrows. */
const smartTextComponents = {
  Text: SmartText,
  Image: UserImagePart,
  File: UserFilePart,
};

/** Extract audio URLs from message content parts. */
function extractAudioParts(content: ReadonlyArray<{ type?: string; url?: string }>): string[] {
  return content
    .filter((p): p is { type: "audio"; url: string } => p.type === "audio" && typeof p.url === "string")
    .map((p) => p.url);
}

// ── Interrupt prefix parsing ─────────────────────────────────────────
// Matches: [Interrupt: Note silently that you were interrupted while saying: "...". If the user asks you to continue, pick up from where you left off.]
const INTERRUPT_RE =
  /^\[Interrupt:\s*Note silently that you were interrupted while saying:\s*"([^"]+)"\..*?\]\s*/;

function parseInterruptPrefix(text: string): { interruptedAt: string | null; cleanText: string } {
  const m = text.match(INTERRUPT_RE);
  if (!m) return { interruptedAt: null, cleanText: text };
  return { interruptedAt: m[1], cleanText: text.slice(m[0].length) };
}

const UserMessage = memo(function UserMessage() {
  const message = useMessage();
  const handoff = useContext(HandoffContext);
  const { settings: siteSettings, initials: operatorInitials } = useSiteSettings();
  const operatorName = siteSettings.userName || "You";
  const operatorAvatarUrl = siteSettings.userAvatarDataUrl
    ?? getAgentAvatarUrl({ name: operatorName });
  const rawText = typeof message.content === "string"
    ? message.content
    : extractMessageText(getUserContentParts(message.content));

  // Stable per-message hue for the animated AI lightning border. Hashed
  // from the message id (or a fallback) so the colour stays the same
  // across re-renders but is different per bubble — gives the chat a
  // varied, "alive" feel without flickering.
  const glowHue = useMemo(() => {
    const seed = message.id ?? String(message.createdAt ?? "");
    let h = 0;
    for (let i = 0; i < seed.length; i++) h = ((h << 5) - h + seed.charCodeAt(i)) >>> 0;
    return h % 360;
  }, [message.id, message.createdAt]);

  if (handoff.fromAgentId && rawText.startsWith("[handoff]")) {
    const briefText = rawText.replace(/^\[handoff\]\s*/, "");
    return (
      <MessagePrimitive.Root>
        <HandoffArrivalCard fromAgentId={handoff.fromAgentId} briefText={briefText || null} />
      </MessagePrimitive.Root>
    );
  }

  // Auto-continuation marker emitted by tools_load: render a "Tools Loaded"
  // card instead of the raw `[[oc:tools-loaded]] {...}` text. This is a
  // synthetic user message the runtime injected so the agent can resume with
  // the new tool schemas; the user did not type it.
  const toolsLoaded = parseToolsLoadedMarker(rawText);
  if (toolsLoaded) {
    return (
      <MessagePrimitive.Root>
        <ToolsLoadedCard
          toolsets={toolsLoaded.toolsets}
          tools={toolsLoaded.tools}
          bumpsRemaining={toolsLoaded.bumpsRemaining}
        />
      </MessagePrimitive.Root>
    );
  }

  // Worker boot marker emitted by task_spawn_worker: render the brief in
  // a clean card with a link back to the task, hiding the
  // "IMPORTANT FIRST STEP: call task_link_session" boilerplate that's
  // meant for the LLM, not the operator reading the session.
  const workerInit = parseWorkerTaskInitMarker(rawText);
  if (workerInit) {
    return (
      <MessagePrimitive.Root>
        <WorkerTaskInitCard
          taskId={workerInit.taskId}
          jobId={workerInit.jobId}
          brief={workerInit.brief}
        />
      </MessagePrimitive.Root>
    );
  }

  // Coordinator wake-nudge emitted when a worker reaches a terminal
  // verb (task_complete / task_fail / task_drop). Render as a compact
  // status pill with a deep-link back to the task. The guidance text
  // that follows the JSON line is intentionally hidden -- that's the
  // coordinator's own recovery-ladder reminder, not operator content.
  const taskEvent = parseTaskEventMarker(rawText);
  if (taskEvent) {
    return (
      <MessagePrimitive.Root>
        <TaskEventCard
          type={taskEvent.type}
          taskId={taskEvent.taskId}
          jobId={taskEvent.jobId}
          taskTitle={taskEvent.taskTitle}
          reason={taskEvent.reason}
        />
      </MessagePrimitive.Root>
    );
  }

  // Gateway-restart resume nudge injected by the webchat client after a
  // mid-task gateway restart. Render a compact "Gateway restarted" pill
  // with a link back to the task; the human-readable instruction after
  // the marker is the LLM's copy, not operator content.
  const gatewayRestart = parseGatewayRestartMarker(rawText);
  if (gatewayRestart) {
    return (
      <MessagePrimitive.Root>
        <GatewayRestartCard
          taskId={gatewayRestart.taskId}
          jobId={gatewayRestart.jobId}
          taskTitle={gatewayRestart.taskTitle}
          jobTitle={gatewayRestart.jobTitle}
        />
      </MessagePrimitive.Root>
    );
  }

  const isSystem = isSystemOriginatedMessage(message.content);
  const contentParts = getUserContentParts(message.content);
  const audioUrls = extractAudioParts(contentParts);
  const fileParts = extractFileParts(contentParts);
  const imageParts = extractImageParts(contentParts);
  const rawTextContent =
    typeof message.content === "string"
      ? message.content
      : extractMessageText(contentParts);
  const { interruptedAt, cleanText: textContent } = parseInterruptPrefix(rawTextContent);
  const hasText = textContent.trim().length > 0;

  // System-originated messages (subagent context, internal events) render
  // left-aligned without a bubble, like assistant messages.
  if (isSystem) {
    return (
      <MessagePrimitive.Root>
        <div className="text-foreground py-1 text-base max-w-full">
          <MessagePrimitive.Content components={smartTextComponents} />
        </div>
        <span className="flex items-center gap-1.5 mt-1">
          <span className="text-[11px] text-muted-foreground">
            {formatMessageTime(message.createdAt)}
          </span>
        </span>
      </MessagePrimitive.Root>
    );
  }

  if (fileParts.length > 0) {
    return (
      <div className="flex items-start gap-3 flex-row-reverse">
        <img src={operatorAvatarUrl} alt={operatorName} className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm" draggable={false} />
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        <div className="text-xs font-semibold text-foreground leading-tight pt-3 mr-1 tracking-tight">
          {operatorName}
        </div>
        <div className="text-foreground text-base max-w-full">
          {hasText && (
            <div className="bg-[hsl(var(--brand-icon)/0.08)] text-foreground rounded-t-2xl px-4 py-2.5 leading-relaxed border border-b-0 border-[hsl(var(--brand-icon)/0.12)]">
              <SmartText text={textContent} />
            </div>
          )}
          {fileParts.map((part, index) => {
            const shape = getFileCardShape(index, fileParts.length, hasText);
            if (isClipboardPasteAttachment(part.filename, part.mimeType)) {
              return (
                <UserClipboardPart
                  key={`${part.filename ?? "paste"}-${index}`}
                  data={part.data}
                  filename={part.filename}
                  size={part.size}
                  shape={shape}
                />
              );
            }
            return (
              <UserFilePart
                key={`${part.filename ?? "attachment"}-${index}`}
                data={part.data}
                filename={part.filename}
                mimeType={part.mimeType}
                workspaceId={part.workspaceId}
                path={part.path}
                shape={shape}
              />
            );
          })}
          {(imageParts.length > 0 || audioUrls.length > 0) && (
            <div className={`${hasText || fileParts.length > 0 ? "mt-2" : ""} space-y-2`}>
              {imageParts.map((part, index) => (
                <UserImagePart
                  key={`image-${index}`}
                  image={part.image}
                  filename={part.filename}
                  mimeType={part.mimeType}
                  workspaceId={part.workspaceId}
                  path={part.path}
                />
              ))}
              {audioUrls.map((url, index) => (
                <AudioMessagePart key={`audio-${index}`} url={url} />
              ))}
            </div>
          )}
        </div>
        <span className="flex items-center gap-2 mt-1 mr-1">
          <span className="text-xs text-muted-foreground">
            {formatMessageTime(message.createdAt)}
          </span>
          <MessageCopyButton text={textContent} />
          <MessageEditButton text={textContent} />
          <MessageReplayButton text={textContent} />
          <MessageOverflowMenu />
        </span>
      </MessagePrimitive.Root>
      </div>
    );
  }

  if (imageParts.length > 0) {
    return (
      <div className="flex items-start gap-3 flex-row-reverse">
        <img src={operatorAvatarUrl} alt={operatorName} className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm" draggable={false} />
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        <div className="text-xs font-semibold text-foreground leading-tight pt-3 mr-1 tracking-tight">
          {operatorName}
        </div>
        <div className="text-foreground text-base max-w-full">
          {hasText && (
            <div className="bg-[hsl(var(--brand-icon)/0.08)] text-foreground rounded-t-2xl px-4 py-2.5 leading-relaxed border border-b-0 border-[hsl(var(--brand-icon)/0.12)]">
              <SmartText text={textContent} />
            </div>
          )}
          {imageParts.map((part, index) => (
            <UserImagePart
              key={`${part.filename ?? "image"}-${index}`}
              image={part.image}
              filename={part.filename}
              mimeType={part.mimeType}
              workspaceId={part.workspaceId}
              path={part.path}
              shape={getFileCardShape(index, imageParts.length, hasText)}
            />
          ))}
          {audioUrls.length > 0 && (
            <div className={`${hasText ? "mt-2" : ""} space-y-2`}>
              {audioUrls.map((url, index) => (
                <AudioMessagePart key={`audio-${index}`} url={url} />
              ))}
            </div>
          )}
        </div>
        <span className="flex items-center gap-2 mt-1 mr-1">
          <span className="text-xs text-muted-foreground">
            {formatMessageTime(message.createdAt)}
          </span>
          <MessageCopyButton text={textContent} />
          <MessageEditButton text={textContent} />
          <MessageReplayButton text={textContent} />
          <MessageOverflowMenu />
        </span>
      </MessagePrimitive.Root>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-3 flex-row-reverse">
        <img src={operatorAvatarUrl} alt={operatorName} className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm" draggable={false} />
        <MessagePrimitive.Root className="group flex-1 min-w-0 flex flex-col items-end">
        <div className="text-xs font-semibold text-foreground leading-tight pt-3 mr-1 tracking-tight">
          {operatorName}
        </div>
      {interruptedAt && (
        <span className="text-[11px] text-muted-foreground/70 italic mr-2 mb-0.5 max-w-[95vw] sm:max-w-[80%] truncate">
          Interrupted at &ldquo;{interruptedAt}&rdquo;
        </span>
      )}
      <div
        className="ai-message-glow mt-2 bg-card text-foreground rounded-lg px-4 py-2.5 text-base leading-relaxed max-w-[95vw] sm:max-w-[80%] shadow-[0_1px_2px_0_hsl(var(--gray-900)/0.04)] border border-transparent"
        style={{ "--glow-hue": glowHue } as CSSProperties}
      >
        {interruptedAt ? (
          <SmartText text={textContent} />
        ) : (
          <MessagePrimitive.Content components={smartTextComponents} />
        )}
        {audioUrls.map((url, i) => (
          <AudioMessagePart key={i} url={url} />
        ))}
      </div>
      <span className="flex items-center gap-2 mt-1 mr-1">
        <span className="text-xs text-muted-foreground">
          {formatMessageTime(message.createdAt)}
        </span>
        <MessageCopyButton text={textContent} />
        <MessageOverflowMenu />
      </span>
    </MessagePrimitive.Root>
      </div>
  );
});

/** Minimum time (ms) to show the thinking indicator so it doesn't flash. */
const THINKING_MIN_MS = 400;

function useMessageSegments(message: ReturnType<typeof useMessage>) {
  const isRunning = message.status?.type === "running";
  const content = Array.isArray(message.content) ? message.content : [];

  type Segment =
    | { kind: "text"; texts: Array<{ text: string }> }
    | { kind: "activity"; parts: ActivityPart[] }
    | { kind: "media"; parts: UserContentPart[] }
    | { kind: "user-prompt"; args: Record<string, unknown>; result: unknown; isRunning: boolean }
    | { kind: "handoff"; args: Record<string, unknown>; result: unknown; isRunning: boolean };

  const segments: Segment[] = [];

  for (const part of content) {
    if (part.type === "text" && part.text.length > 0) {
      const last = segments[segments.length - 1];
      if (last?.kind === "text") {
        last.texts.push({ text: part.text });
      } else {
        segments.push({ kind: "text", texts: [{ text: part.text }] });
      }
    } else if (
      (part.type === "image" && typeof part.image === "string") ||
      (part.type === "file" && typeof part.data === "string" && typeof part.mimeType === "string") ||
      (part.type === "audio" && typeof part.url === "string")
    ) {
      const last = segments[segments.length - 1];
      if (last?.kind === "media") {
        last.parts.push(part as UserContentPart);
      } else {
        segments.push({ kind: "media", parts: [part as UserContentPart] });
      }
    } else if (part.type === "tool-call" && part.toolName === "user_prompt") {
      // user_prompt tool calls get their own segment for inline form rendering
      segments.push({
        kind: "user-prompt",
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
        isRunning: !part.result && !part.isError && isRunning,
      });
    } else if (part.type === "tool-call" && part.toolName === "handoff") {
      segments.push({
        kind: "handoff",
        args: (part.args ?? {}) as Record<string, unknown>,
        result: part.result,
        isRunning: !part.result && !part.isError && isRunning,
      });
    } else if (part.type === "tool-call") {
      const actPart: ActivityPart = {
        type: "tool-call",
        toolName: part.toolName,
        toolCallId: part.toolCallId,
        args: part.args as Record<string, unknown> | undefined,
        result: part.result,
        isError: part.isError,
        isRunning: !part.result && !part.isError && isRunning,
      };
      const last = segments[segments.length - 1];
      if (last?.kind === "activity") {
        last.parts.push(actPart);
      } else {
        segments.push({ kind: "activity", parts: [actPart] });
      }
    } else if (part.type === "reasoning" && part.text) {
      const actPart: ActivityPart = {
        type: "reasoning",
        text: part.text,
        isRunning: part.status?.type === "running",
      };
      const last = segments[segments.length - 1];
      if (last?.kind === "activity") {
        last.parts.push(actPart);
      } else {
        segments.push({ kind: "activity", parts: [actPart] });
      }
    }
  }

  return { segments, isRunning: !!isRunning };
}

const AssistantMessage = memo(function AssistantMessage() {
  const message = useMessage();
  const artifactStreaming = useContext(ArtifactStreamingContext);
  const { segments, isRunning } = useMessageSegments(message);
  const { agentName } = useChatComposer();
  const agents = useAgentList();
  const senderAgent = useMemo(() => {
    const aid = (message.metadata?.custom as Record<string, unknown> | undefined)?.agentId as string | undefined
      ?? agentName;
    return agents.find((a) => a.id === aid) ?? { id: aid ?? "main" };
  }, [agents, agentName, message.metadata]);
  const senderAvatarUrl = getAgentAvatarUrl(senderAgent);
  const senderDisplayName = (senderAgent as { name?: string; identity?: { name?: string } }).identity?.name
    ?? (senderAgent as { name?: string }).name
    ?? (senderAgent as { id?: string }).id
    ?? "Assistant";
  const hasAnyContent = segments.length > 0;

  const rawThinking = isRunning && !hasAnyContent;

  // Hold the thinking indicator visible for at least THINKING_MIN_MS so it
  // doesn't flash for a single frame when content arrives immediately.
  const [holdThinking, setHoldThinking] = useState(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (rawThinking) {
      setHoldThinking(true);
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null;
        setHoldThinking(false);
      }, THINKING_MIN_MS);
    }
    return () => {
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
    };
  }, [rawThinking]);

  const thinking = rawThinking || holdThinking;

  const isLast = message.isLast;
  // Gate on hasAnyContent so a stale artifactStreaming=true from the previous
  // run doesn't flash the indicator on the next run's initial empty message.
  const showArtifactIndicator = isLast && isRunning && artifactStreaming && hasAnyContent;

  const customMeta = message.metadata?.custom as Record<string, unknown> | undefined;
  const msgModel = typeof customMeta?.model === "string" ? customMeta.model : undefined;
  const msgUsage = customMeta?.usage as { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } | undefined;

  return (
    <div className={`flex items-start gap-3 transition-[height] duration-300 ease-in-out ${thinking && !showArtifactIndicator ? "h-[40px]" : ""}`}>
      <img
        src={senderAvatarUrl}
        alt={senderDisplayName}
        className="w-8 h-8 rounded-full object-cover shrink-0 mt-3 ring-2 ring-card shadow-sm"
        draggable={false}
      />
      <MessagePrimitive.Root className="group flex-1 min-w-0">
        <div className="text-xs font-semibold text-foreground leading-tight pt-3 tracking-tight">
          {senderDisplayName}
        </div>
        <div className="text-foreground pb-3 text-base">
          {thinking && !showArtifactIndicator ? (
            <ThinkingIndicator />
          ) : (
            <>
              {segments.map((seg, i) => {
                if (seg.kind === "text") {
                  return seg.texts.map((t, j) => (
                    <SmartText
                      key={`t-${i}-${j}`}
                      text={t.text}
                    />
                  ));
                }
                if (seg.kind === "activity") {
                  const anyRunning = seg.parts.some((p) => p.isRunning);
                  // For the last activity segment in a running message,
                  // treat it as active if the message is still running.
                  const isLastSeg = i === segments.length - 1;
                  const isActive = anyRunning || (isLastSeg && isRunning && !showArtifactIndicator);
                  return (
                    <ActivityGroup
                      key={`a-${i}`}
                      parts={seg.parts}
                      isActive={isActive}
                      model={msgModel}
                      usage={msgUsage}
                    />
                  );
                }
                if (seg.kind === "user-prompt") {
                  return (
                    <UserPromptCardWrapper
                      key={`up-${i}`}
                      args={seg.args}
                      result={seg.result}
                      isRunning={seg.isRunning}
                      agentId={agentName}
                    />
                  );
                }
                if (seg.kind === "handoff") {
                  let parsed: {
                    ok?: boolean;
                    url?: unknown;
                    targetAgentId?: string;
                    briefSummary?: string;
                    reason?: string;
                  } | null = null;
                  try {
                    parsed = typeof seg.result === "string"
                      ? JSON.parse(seg.result)
                      : (seg.result as typeof parsed);
                  } catch { /* ignore */ }
                  if (parsed?.ok) {
                    // Convert `/chat/agent/<id>/aa/<uuid>` → `agent:<id>:aa:<uuid>`
                    // so the inline expander can request the subagent's transcript.
                    const subagentSessionKey = typeof parsed.url === "string"
                      ? parsed.url.replace(/^\/chat\//, "").replaceAll("/", ":")
                      : undefined;
                    return (
                      <HandoffCard
                        key={`ho-${i}`}
                        targetAgentId={parsed.targetAgentId}
                        url={parsed.url}
                        briefSummary={parsed.briefSummary}
                        reason={parsed.reason}
                        isRunning={seg.isRunning}
                        subagentSessionKey={subagentSessionKey}
                      />
                    );
                  }
                  return null;
                }
                if (seg.kind === "media") {
                  const fileParts = extractFileParts(seg.parts);
                  const imageParts = extractImageParts(seg.parts);
                  const audioUrls = extractAudioParts(seg.parts);
                  return (
                    <div key={`m-${i}`} className="my-2 space-y-2">
                      {fileParts.map((part, index) => (
                        <UserFilePart
                          key={`file-${i}-${index}-${part.filename ?? "attachment"}`}
                          data={part.data}
                          filename={part.filename}
                          mimeType={part.mimeType}
                          workspaceId={part.workspaceId}
                          path={part.path}
                        />
                      ))}
                      {imageParts.map((part, index) => (
                        <UserImagePart
                          key={`image-${i}-${index}-${part.filename ?? "image"}`}
                          image={part.image}
                          filename={part.filename}
                          mimeType={part.mimeType}
                          workspaceId={part.workspaceId}
                          path={part.path}
                        />
                      ))}
                      {audioUrls.map((url, index) => (
                        <AudioMessagePart key={`audio-${i}-${index}`} url={url} />
                      ))}
                    </div>
                  );
                }
                return null;
              })}
              {showArtifactIndicator && (
                <div className="mt-2">
                  <ArtifactStreamingIndicator />
                </div>
              )}
            </>
          )}
        </div>
        {!thinking && !showArtifactIndicator && (
          <span className="flex items-center gap-2 -mt-2 mb-1">
            <span className="text-xs text-muted-foreground">
              {formatMessageTime(message.createdAt)}
              {msgModel ? ` · ${formatModelLabel(msgModel)}` : null}
            </span>
            <MessageCopyButton text={extractMessageText(message.content)} />
            <MessageOverflowMenu />
          </span>
        )}
        {isRunning && !thinking && !showArtifactIndicator &&
          segments[segments.length - 1]?.kind !== "activity" && (
          <ThinkingIndicator />
        )}
      </MessagePrimitive.Root>
    </div>
  );
});

export default Thread;
