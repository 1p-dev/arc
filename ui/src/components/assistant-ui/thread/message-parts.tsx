// Per-message UI pieces: action buttons (copy / replay / edit / overflow menu)
// and the rendered user content parts (image, file, clipboard paste).

import { useCallback, useContext, useMemo, useRef, useState } from "react";
import {
  Check,
  Clipboard,
  Copy,
  Download,
  FileText,
  GitFork,
  Hash,
  Link2,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { useMessage } from "@assistant-ui/react";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { chatRoute } from "@/components/assistant-ui/entry-navigation";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { filePartLink } from "@/lib/file-part-link";
import { cn } from "@/lib/utils";
import { MessageCallbacksContext, NowContext } from "./contexts";
import { ClipboardPreviewDialog } from "./clipboard";
import { getEntryLocators, getTranscriptSeqs, toCopyableMessageText, type FileCardShape } from "./message-helpers";
import { formatMessageTime } from "./utils";

/** Relative message timestamp ("3m ago"), or a compact range ("15:15–49m ago") when `until` is given.
 *  Reads the shared NowContext tick so labels stay current without re-rendering the parent message. */
export const MessageTime = ({ date, until }: { date: Date; until?: Date }) => {
  const now = useContext(NowContext);
  const start = formatMessageTime(date, now);
  if (!until) return <>{start}</>;
  const end = formatMessageTime(until, now);
  return <>{start === end ? end : `${start}–${end}`}</>;
};

/** Small copy button for message text. */
export const MessageCopyButton = ({ text, className }: { text: string; className?: string }) => {
  const [copied, setCopied] = useState(false);
  const copyText = useMemo(() => toCopyableMessageText(text), [text]);
  if (!copyText) return null;
  return (
    <button
      type="button"
      onClick={() => {
        navigator.clipboard.writeText(copyText);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
      title="Copy message"
      className={cn(
        "inline-flex items-center rounded-md bg-background/90 p-1.5 text-muted-foreground/60 opacity-0 pointer-events-none shadow-sm transition-[color,opacity] group-hover/message-copy:opacity-100 group-hover/message-copy:pointer-events-auto group-focus-within/message-copy:opacity-100 group-focus-within/message-copy:pointer-events-auto focus-visible:opacity-100 focus-visible:pointer-events-auto hover:text-foreground",
        className,
      )}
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
  const { sessionKey } = useChatComposer();
  const message = useMessage();
  const seqs = getTranscriptSeqs(message);
  const locators = getEntryLocators(message);
  const locator = locators.find((candidate) => candidate.turnNo !== undefined) ?? locators[0];
  const [linkCopied, setLinkCopied] = useState(false);
  const hasActions = Boolean(locator || onForkAtMessage || onDeleteMessage || onRewindToMessage);
  // No actions wired on this surface -> the menu never appears; reserve nothing.
  if (!hasActions) return null;
  // Actions exist but the message has no transcript seq yet (fresh optimistic
  // send): the menu can't act until the seq lands, but it will. Reserve its exact
  // w-7 h-7 footprint now so the action row holds its height AND width -- the
  // button then just fades into the slot, no reflow / page jump when it appears.
  if (!locator && !seqs.length) return <span className="footer-actions-trigger w-7 h-7 shrink-0" aria-hidden />;

  // Dropdown only — chat message bodies keep native right-click (text
  // selection), so no RowActionsContextMenu here.
  const rowActions: RowAction[] = [];
  if (locator?.turnNo !== undefined) {
    rowActions.push({
      key: "turn",
      label: `Turn ${locator.turnNo}`,
      icon: Hash,
      disabled: true,
    });
  }
  if (locator) {
    rowActions.push({
      key: "copy-link",
      label: linkCopied ? "Link copied" : "Copy link",
      icon: linkCopied ? Check : Link2,
      onSelect: () => {
        const link = new URL(chatRoute(sessionKey, locator), window.location.origin).toString();
        void navigator.clipboard.writeText(link).then(() => {
          setLinkCopied(true);
          window.setTimeout(() => setLinkCopied(false), 1_500);
        });
      },
    });
  }
  if (onForkAtMessage && seqs.length) {
    rowActions.push({ key: "fork", label: "Fork from here", icon: GitFork, separatorBefore: rowActions.length > 0, onSelect: () => onForkAtMessage(seqs) });
  }
  if (onRewindToMessage && seqs.length && message.role !== "user") {
    rowActions.push({ key: "rewind", label: "Rewind to here", icon: RotateCcw, onSelect: () => onRewindToMessage(seqs) });
  }
  if (onDeleteMessage && seqs.length) {
    rowActions.push({
      key: "delete",
      label: "Delete message",
      icon: Trash2,
      destructive: true,
      separatorBefore: rowActions.length > 0,
      onSelect: () => onDeleteMessage(seqs),
    });
  }

  return (
    <RowActionsDropdown
      items={rowActions}
      align="end"
      arrow
      contentClassName="min-w-[180px]"
      ariaLabel="Message actions"
      trigger={
        // Never narrower than its 28 px, whatever the footer holds: the line before it gives way instead (live phone
        // check SHELL-11: at 320 it shrank to its 16 px icon). In a reply's footer on a touch screen it is 44 px wide
        // and its press reaches 44 px tall (`.footer-actions-trigger`, index.css); its 28 px circle stays the circle.
        <button
          type="button"
          title="Message actions"
          className="footer-actions-trigger group/actions relative inline-flex w-7 h-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground data-[state=open]:text-foreground transition-colors fade-in-soft"
        >
          <span className="inline-flex w-7 h-7 items-center justify-center rounded-full transition-colors group-hover/actions:bg-muted group-data-[state=open]/actions:bg-muted">
            <MoreHorizontal className="w-4 h-4" />
          </span>
        </button>
      }
    />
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
  const { onWorkspaceOpen, onImagePreviewOpen } = useContext(MessageCallbacksContext);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const canOpenWorkspace = Boolean(onWorkspaceOpen && workspaceId && path);
  // A picture with no workspace reference behind it -- a pasted attachment, a
  // seeded render -- still has its own URL, so the Sidekick side panel opens
  // it in the panel's overlay rather than leaving it inert. Nothing changes in
  // the ordinary web app, which sets no image opener.
  const openImagePreview =
    !canOpenWorkspace && onImagePreviewOpen && image
      ? () => onImagePreviewOpen({ url: image, fileName: filename })
      : null;
  const openTitle = canOpenWorkspace
    ? (filename ? `Open ${filename} in workspace viewer` : "Open in workspace viewer")
    : (filename ? `Open ${filename}` : "Open image");
  const openAriaLabel = canOpenWorkspace
    ? (filename ? `Open ${filename} in workspace viewer` : "Open image in workspace viewer")
    : (filename ? `Open ${filename}` : "Open image");
  const openImage = canOpenWorkspace
    ? () => onWorkspaceOpen?.({ workspaceId: workspaceId!, path })
    : openImagePreview;
  const shellClassName =
    shape === "standalone"
      ? "rounded-xl border border-border/70"
      : shape === "top"
        ? "rounded-t-xl border border-border/70"
        : shape === "bottom"
          ? "rounded-b-xl border border-border/70 border-t-0"
          : "border border-border/70 border-t-0 rounded-none";

  // A picture the browser cannot draw is shown as the file it is. The shell
  // shrinks to its content, and a broken image has none, so an icon-only
  // placeholder collapsed to a 26 px strip with the name chip crushed inside
  // it (mai, 2026-10-27: a PDF stamped `image/jpeg`).
  if (error) {
    return (
      <UserFilePart
        data={image}
        filename={filename}
        mimeType={mimeType ?? "image"}
        workspaceId={workspaceId}
        path={path}
        shape={shape}
      />
    );
  }

  const imageNode = (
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
      {openImage ? (
        <button
          type="button"
          onClick={openImage}
          className="relative block max-w-full cursor-pointer transition-colors hover:bg-background"
          title={openTitle}
          aria-label={openAriaLabel}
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
  // The URL comes with the message: only this site's files download here; another site's opens in a new tab.
  const link = filePartLink(data);
  const linkProps = link
    ? link.download
      ? { href: link.href, download: filename || "attachment" }
      : { href: link.href, target: "_blank", rel: "noopener noreferrer" }
    : null;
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
      ) : linkProps ? (
        <a
          {...linkProps}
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
      {linkProps && (
        <a
          {...linkProps}
          className="flex shrink-0 items-center justify-center border-l border-border/70 px-3 text-muted-foreground transition-colors hover:bg-background hover:text-foreground"
          aria-label={`${link?.download ? "Download" : "Open"} ${label}`}
          title={`${link?.download ? "Download" : "Open"} ${label}`}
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
