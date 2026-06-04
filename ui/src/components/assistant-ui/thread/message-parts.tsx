// Per-message UI pieces: action buttons (copy / replay / edit / overflow menu)
// and the rendered user content parts (image, file, clipboard paste).

import { useCallback, useContext, useRef, useState } from "react";
import {
  Check,
  Clipboard,
  Copy,
  Download,
  FileText,
  GitFork,
  Image,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useMessage } from "@assistant-ui/react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { MessageCallbacksContext, NowContext } from "./contexts";
import { ClipboardPreviewDialog } from "./clipboard";
import { getTranscriptSeqs, type FileCardShape } from "./message-helpers";
import { formatMessageTime } from "./utils";

/** Relative message timestamp ("3m ago"). Reads the shared NowContext tick so
 *  the label stays current without re-rendering the parent message. */
export const MessageTime = ({ date }: { date: Date }) => {
  const now = useContext(NowContext);
  return <>{formatMessageTime(date, now)}</>;
};

/** Small copy button for message text. */
export const MessageCopyButton = ({ text }: { text: string }) => {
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
      className="inline-flex items-center p-1 rounded text-muted-foreground/50 hover:text-foreground transition-colors fade-in-soft"
    >
      {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
    </button>
  );
};

/** Try again button -- rewinds and resends the user message. */
export const MessageReplayButton = ({ text }: { text: string }) => {
  const { onReplayMessage } = useContext(MessageCallbacksContext);
  const message = useMessage();
  const seqs = getTranscriptSeqs(message);
  if (!onReplayMessage || !text || message.role !== "user" || !seqs.length) return null;
  return (
    <button
      type="button"
      onClick={() => onReplayMessage(seqs, text)}
      title="Try again"
      className="inline-flex items-center p-1 rounded text-muted-foreground/50 hover:text-foreground transition-colors fade-in-soft"
    >
      <RefreshCw className="w-3.5 h-3.5" />
    </button>
  );
};

/** Edit button -- lets the user edit and resend a message (rewinds to that point). */
export const MessageEditButton = ({ text }: { text: string }) => {
  const { onReplayMessage } = useContext(MessageCallbacksContext);
  const message = useMessage();
  const seqs = getTranscriptSeqs(message);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(text);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  if (!onReplayMessage || !text || message.role !== "user" || !seqs.length) return null;

  if (editing) {
    return (
      <div className="w-full max-w-[80%] ml-auto mt-1">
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
      className="inline-flex items-center p-1 rounded text-muted-foreground/50 hover:text-foreground transition-colors fade-in-soft"
    >
      <Pencil className="w-3.5 h-3.5" />
    </button>
  );
};

export const MessageOverflowMenu = () => {
  const { onForkAtMessage, onDeleteMessage, onRewindToMessage } = useContext(MessageCallbacksContext);
  const message = useMessage();
  const seqs = getTranscriptSeqs(message);
  const hasActions = Boolean(onForkAtMessage || onDeleteMessage || onRewindToMessage);
  // No actions wired on this surface -> the menu never appears; reserve nothing.
  if (!hasActions) return null;
  // Actions exist but the message has no transcript seq yet (fresh optimistic
  // send): the menu can't act until the seq lands, but it will. Reserve its exact
  // w-7 h-7 footprint now so the action row holds its height AND width -- the
  // button then just fades into the slot, no reflow / page jump when it appears.
  if (!seqs.length) return <span className="w-7 h-7 shrink-0" aria-hidden />;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          title="Message actions"
          className="inline-flex items-center justify-center w-7 h-7 rounded-full text-muted-foreground hover:text-foreground hover:bg-muted data-[state=open]:text-foreground data-[state=open]:bg-muted transition-colors fade-in-soft"
        >
          <MoreHorizontal className="w-4 h-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[180px]" arrow>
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
export const UserImagePart = ({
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

export const UserFilePart = ({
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
      ) : data ? (
        <a
          href={data}
          download={filename || "attachment"}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 no-underline transition-colors hover:bg-background"
        >
          {content}
        </a>
      ) : (
        // Seed/pre-injection render: the signed download URL isn't resolved yet,
        // so there's no workspace fallback and no href to attach. Render the
        // same card body inert (same height) -- the URL fills in on injection.
        <div className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2">
          {content}
        </div>
      )}
      {/* Download affordance only once the signed URL exists -- avoids a broken
          empty-href link during the seed/pre-injection paint. Its appearance is
          a small horizontal change inside the fixed-height card (no page shift). */}
      {data && (
        <a
          href={data}
          download={filename || "attachment"}
          className="flex shrink-0 items-center justify-center border-l border-border/70 px-3 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
          aria-label={`Download ${label}`}
          title={`Download ${label}`}
        >
          <Download className="h-4 w-4" />
        </a>
      )}
    </div>
  );
};

/** Inline card for a sent clipboard-paste attachment. Click opens the text in a modal. */
export const UserClipboardPart = ({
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
