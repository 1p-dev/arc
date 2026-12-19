/**
 * Shared visible composer pieces used by both the main chat composer (`composer.tsx`) and the app entry composer
 * (`apps-ui/EntryComposer.tsx` in `__ui/chat-thread`).
 *
 * Keeps the raised input shell, attachment thumbnails, attach button, and send/stop buttons in one place so the
 * entry composer matches the real chat composer visually and structurally without pulling `@assistant-ui/react`,
 * chat-only controls (model picker, pools, slash commands, voice call, speak-back), or browser storage into the
 * sandboxed app bundle.
 */

import { memo, type HTMLAttributes, type ReactElement, type ReactNode } from "react";
import { ArrowUp, FileText, Loader2, Paperclip, Square, X } from "lucide-react";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { cn } from "@/lib/utils";

/** Shared typography and layout classes for the composer's auto-growing textarea. */
export const COMPOSER_TEXTAREA_BASE_CLASS =
  "relative w-full min-w-0 resize-none bg-transparent px-2 py-1 text-base leading-6 placeholder:text-muted-foreground outline-none";

/** Shared class for the floating corner remove button on pending attachment thumbnails. */
export const COMPOSER_ATTACHMENT_REMOVE_CLASS =
  "absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-foreground text-background flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer";

/** Shared class for the circular/squircle stop button in the composer's bottom-right slot. */
export const COMPOSER_STOP_BUTTON_CLASS =
  "flex h-11 w-11 shrink-0 items-center justify-center rounded-full border border-border bg-background text-foreground transition-colors md:h-8 md:w-8";

export interface ComposerRootClassOptions {
  flat?: boolean;
  queuedCount?: number;
  recorderOpen?: boolean;
  handoffClass?: string;
  dragOver?: boolean;
  className?: string;
  /** An Inbox entry's reply box (ComposerSheetContext): the card's 16px corners and surface tier, and under the card
   *  as its foot ("joined") a flat top with a hairline. */
  sheet?: "joined" | "apart" | null;
}

/** Shared frame classes for the raised composer shell (`bg-card`, `rounded-[40px]`, `shadow-raised`). */
export function composerRootClassName({
  flat = false,
  queuedCount = 0,
  recorderOpen = false,
  handoffClass,
  dragOver = false,
  className,
  sheet = null,
}: ComposerRootClassOptions = {}): string {
  return cn(
    "composer-root flex bg-card",
    !flat && "relative z-[60]",
    handoffClass,
    recorderOpen && "overflow-hidden",
    flat
      ? "border-t border-border"
      : queuedCount > 0
        ? "rounded-none border-0 shadow-none"
        : sheet
          ? cn(
              "border border-transparent shadow-surface rounded-2xl",
              // The card's foot: square on top under a `--border` hairline, its shadow kept off the card above.
              sheet === "joined" && "rounded-t-none border-t-border [clip-path:inset(0_-48px_-48px_-48px)]",
            )
          : cn(
              "border border-transparent shadow-raised",
              "rounded-[40px]",
            ),
    dragOver && "border-primary/60",
    className,
  );
}

/** Shared horizontal row for pending composer attachment thumbnails (`empty:hidden`). */
export function ComposerAttachmentsRow({
  compact = false,
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { compact?: boolean }) {
  return (
    <div
      className={cn("flex gap-2 pt-3 empty:hidden flex-wrap", compact ? "px-1.5" : "px-3", className)}
      {...rest}
    >
      {children}
    </div>
  );
}

/** Shared bottom control bar container inside the composer shell. */
export function ComposerBottomBar({
  compact = false,
  recorderOpen = false,
  className,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & { compact?: boolean; recorderOpen?: boolean }) {
  return (
    <div
      data-composer-row
      className={cn(
        "min-w-0 pb-2",
        compact ? "px-1.5" : "px-3",
        recorderOpen ? "pt-2" : "pt-1",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface ComposerAttachmentThumbnailProps {
  fileName: string;
  previewUrl?: string;
  isImage?: boolean;
  status?: "ready" | "uploading" | "error";
  error?: string;
}

/** Visual 64x64 thumbnail card for a single pending composer attachment (image preview or file badge). */
export function ComposerAttachmentThumbnail({
  fileName,
  previewUrl,
  isImage = false,
  status = "ready",
  error,
}: ComposerAttachmentThumbnailProps) {
  const extension = fileName.includes(".") ? fileName.split(".").pop()?.toUpperCase() : undefined;
  const showImage = isImage && Boolean(previewUrl);

  return (
    <div
      title={status === "error" ? (error ?? "Upload failed") : fileName}
      className={cn(
        "relative w-16 h-16 rounded-lg border bg-muted overflow-hidden",
        status === "error" ? "border-destructive/60 bg-destructive/10" : "border-border",
      )}
    >
      {showImage ? (
        <img src={previewUrl} alt="" className="w-full h-full object-cover" />
      ) : (
        <div className="w-full h-full flex flex-col items-center justify-center gap-1 px-1 text-center">
          <FileText
            className={cn("w-5 h-5", status === "error" ? "text-destructive" : "text-muted-foreground")}
          />
          <span
            className={cn(
              "text-[10px] font-medium uppercase tracking-wide line-clamp-1",
              status === "error" ? "text-destructive" : "text-muted-foreground",
            )}
          >
            {status === "error" ? "ERR" : extension || "FILE"}
          </span>
        </div>
      )}
      {status === "uploading" ? (
        <div
          aria-label="Uploading attachment"
          className="absolute inset-0 flex items-center justify-center bg-background/70"
        >
          <Loader2 className="h-4 w-4 animate-spin text-foreground" aria-hidden="true" />
        </div>
      ) : null}
    </div>
  );
}

export interface ComposerAttachmentRemoveTooltipProps {
  title?: string;
  description?: string;
  children: ReactElement;
}

/** Shared tooltip wrapper for the floating remove button on an attachment card. */
export function ComposerAttachmentRemoveTooltip({
  title = "Remove attachment",
  description = "Remove this file from the message.",
  children,
}: ComposerAttachmentRemoveTooltipProps) {
  return (
    <ComposerActionTooltip
      icon={<X className="h-3.5 w-3.5" />}
      title={title}
      description={description}
    >
      {children}
    </ComposerActionTooltip>
  );
}

export interface ComposerAttachIconButtonProps {
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  description?: string;
  ariaLabel?: string;
}

/** Desktop paperclip attach button with Arc's composer action tooltip. */
export const ComposerAttachIconButton = memo(function ComposerAttachIconButton({
  onClick,
  disabled = false,
  title = "Attach files",
  description = "Choose one or more files to add to this message.",
  ariaLabel = "Attach files",
}: ComposerAttachIconButtonProps) {
  return (
    <ComposerActionTooltip
      icon={<Paperclip className="h-4 w-4" />}
      title={title}
      description={description}
    >
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-60"
        aria-label={ariaLabel}
      >
        <Paperclip className="h-4 w-4" />
      </button>
    </ComposerActionTooltip>
  );
});
ComposerAttachIconButton.displayName = "ComposerAttachIconButton";

export interface ComposerSendButtonProps {
  onClick: () => void;
  queueMode?: boolean;
  disabled?: boolean;
  loading?: boolean;
  ariaLabel?: string;
}

/** Shared Send / Add-to-queue button with ArrowUp glyph and Arc's composer action tooltip. */
export const ComposerSendButton = memo(function ComposerSendButton({
  onClick,
  queueMode = false,
  disabled = false,
  loading = false,
  ariaLabel,
}: ComposerSendButtonProps) {
  const label = ariaLabel ?? (queueMode ? "Add to queue" : "Send");
  const title = queueMode ? "Add to queue" : "Send message";
  const description = queueMode
    ? "Add this message to the queue for the agent to handle next."
    : "Send this message to the agent.";

  return (
    <div className={cn(queueMode && "search-border-glow rounded-full")}>
      <ComposerActionTooltip
        icon={<ArrowUp className="h-4 w-4" />}
        title={title}
        description={description}
      >
        <button
          type="button"
          onClick={onClick}
          disabled={disabled}
          className={cn(
            "relative z-[1] flex h-11 w-11 shrink-0 items-center justify-center rounded-full transition-colors md:h-8 md:w-8",
            queueMode
              ? "border border-border bg-background text-foreground hover:bg-accent"
              : "bg-foreground text-background hover:bg-foreground/80",
            disabled && "pointer-events-none opacity-40",
          )}
          aria-label={label}
        >
          {loading ? (
            <Loader2 className="h-5 w-5 animate-spin md:h-4 md:w-4" aria-hidden="true" />
          ) : (
            <ArrowUp className="h-5 w-5 md:h-4 md:w-4" />
          )}
        </button>
      </ComposerActionTooltip>
    </div>
  );
});
ComposerSendButton.displayName = "ComposerSendButton";

export interface ComposerStopButtonProps {
  title: string;
  description: string;
  disabled?: boolean;
  spin?: boolean;
  dataStopDisabled?: string;
  onClick?: () => void;
  /** Optional custom active button renderer (for example `ComposerPrimitive.Cancel` in the main chat). */
  renderActiveButton?: (props: { className: string; ariaLabel: string; children: ReactNode }) => ReactElement;
}

/** Shared Stop button with filled Square glyph and Arc's composer action tooltip. */
export function ComposerStopButton({
  title,
  description,
  disabled = false,
  spin = false,
  dataStopDisabled,
  onClick,
  renderActiveButton,
}: ComposerStopButtonProps) {
  const glyph = (
    <span className={cn(spin && "animate-spin motion-reduce:animate-none [animation-duration:1.6s]")}>
      <Square className="h-[18px] w-[18px] fill-current md:h-3.5 md:w-3.5" />
    </span>
  );

  return (
    <ComposerActionTooltip
      icon={
        <span className={cn(spin && "animate-spin motion-reduce:animate-none [animation-duration:1.6s]")}>
          <Square className="h-3.5 w-3.5 fill-current" />
        </span>
      }
      title={title}
      description={description}
    >
      {disabled ? (
        <button
          type="button"
          disabled
          aria-disabled="true"
          aria-label={title}
          title={title}
          data-stop-disabled={dataStopDisabled}
          className={cn(COMPOSER_STOP_BUTTON_CLASS, "cursor-not-allowed opacity-50")}
        >
          {glyph}
        </button>
      ) : renderActiveButton ? (
        renderActiveButton({
          className: cn(COMPOSER_STOP_BUTTON_CLASS, "hover:bg-accent"),
          ariaLabel: title,
          children: glyph,
        })
      ) : (
        <button
          type="button"
          onClick={onClick}
          className={cn(COMPOSER_STOP_BUTTON_CLASS, "hover:bg-accent")}
          aria-label={title}
        >
          {glyph}
        </button>
      )}
    </ComposerActionTooltip>
  );
}
