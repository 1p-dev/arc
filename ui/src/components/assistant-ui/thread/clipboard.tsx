// Clipboard paste card — large text pastes become a synthetic .txt attachment.
// Helpers and the preview modal are shared between the composer (pending
// attachment) and sent-message clipboard cards.

import { useState } from "react";
import { Check, ClipboardList, Copy, PencilLine } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

export const CLIPBOARD_PASTE_CHAR_THRESHOLD = 1500;
export const CLIPBOARD_PASTE_LINE_THRESHOLD = 10;
const CLIPBOARD_PASTE_FILENAME_PREFIX = "pasted-";

export function makeClipboardPasteFileName(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${CLIPBOARD_PASTE_FILENAME_PREFIX}${stamp}.txt`;
}

export function isClipboardPasteAttachment(filename: string | undefined, mimeType: string | undefined): boolean {
  if (!filename) return false;
  if (mimeType && !mimeType.startsWith("text/")) return false;
  return filename.startsWith(CLIPBOARD_PASTE_FILENAME_PREFIX) && filename.endsWith(".txt");
}

export function summariseClipboardText(text: string): { lines: number; chars: number; preview: string } {
  const lines = text.split(/\r\n|\r|\n/).length;
  const chars = text.length;
  const firstNonEmpty = text.split(/\r\n|\r|\n/).find((l) => l.trim().length > 0) ?? "";
  const preview = firstNonEmpty.length > 80 ? `${firstNonEmpty.slice(0, 77)}…` : firstNonEmpty;
  return { lines, chars, preview };
}

export function shouldConvertClipboardPasteToAttachment(text: string): boolean {
  if (!text) return false;
  const lines = text.split(/\r\n|\r|\n/).length;
  return text.length >= CLIPBOARD_PASTE_CHAR_THRESHOLD || lines >= CLIPBOARD_PASTE_LINE_THRESHOLD;
}

export async function moveClipboardPasteIntoInput({
  pastedText,
  getInputText,
  setInputText,
  removeAttachment,
}: {
  pastedText: string;
  getInputText: () => string;
  setInputText: (text: string) => void;
  removeAttachment: () => Promise<void>;
}): Promise<void> {
  await removeAttachment();
  const existing = getInputText().trim();
  setInputText(existing ? `${existing}\n\n${pastedText}` : pastedText);
}

/** Modal showing the full pasted text. Used by both composer and sent-message clipboard cards. */
export const ClipboardPreviewDialog = ({
  open,
  onOpenChange,
  text,
  fileName,
  onEditAsText,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  text: string | undefined;
  fileName?: string;
  /** Composer-only: move the pasted text into the input and drop the card.
   *  Sent-message cards don't pass it (nothing to edit any more). */
  onEditAsText?: () => void;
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
        <div className="flex items-center justify-end gap-2">
          {onEditAsText && (
            <button
              type="button"
              onClick={onEditAsText}
              disabled={!text}
              className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-background px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              <PencilLine className="h-3 w-3" />
              Edit in input
            </button>
          )}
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
