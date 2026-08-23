/* eslint-disable react-refresh/only-export-components -- the parser helpers
   belong with the panel that defines what a missing file looks like. */
import { useState, type ReactNode } from "react";
import { Check, Copy, FileX2 } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * A file the system expected to read was not there.
 *
 * This is the single most common failure an operator meets in this product --
 * a flow whose FLOW.md was deleted, a preview of a file that has moved, an
 * artefact whose build output was cleaned up -- and until now every one of
 * them surfaced the raw Node error:
 *
 *   ENOENT: no such file or directory, stat '/home/node/.openclaw/workspaces/…'
 *
 * That is a stack-trace string wearing a UI. It leads with an errno nobody
 * outside systems programming reads, buries the one useful fact (which file)
 * at the end of a wrapping path, and says nothing about what to do. This
 * component says what happened in a sentence and keeps the path as a thing you
 * can copy rather than a thing you must select out of a paragraph.
 */

/** The path out of a Node ENOENT message, if that is what this is. */
export function parseMissingFilePath(message: string): string | null {
  if (!/ENOENT|no such file or directory/i.test(message)) return null;
  // Node quotes the path: `stat '/a/b/c'`, `open '/a/b'`. Prefer the quoted
  // form; fall back to a bare trailing path so an unquoted variant still
  // resolves rather than dropping to the raw string.
  const quoted = message.match(/'([^']+)'/);
  if (quoted?.[1]) return quoted[1];
  const bare = message.match(/(\/[^\s'"]+)/);
  return bare?.[1] ?? null;
}

/** True when this error is a missing file and can be shown as one. */
export function isMissingFileError(message: string | null | undefined): boolean {
  return typeof message === "string" && parseMissingFilePath(message) !== null;
}

/** Just the file name, for the headline. The full path stays in the copy box. */
function fileNameOf(filePath: string): string {
  const parts = filePath.split(/[/\\]/).filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

function PathCopyBox({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  const copy = () => {
    void navigator.clipboard.writeText(value).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      },
      () => { /* clipboard blocked -- the path is still on screen to read */ },
    );
  };

  return (
    <button
      type="button"
      onClick={copy}
      // max-w keeps a deep workspace path from stretching this into a banner:
      // it is a thing to copy, not the subject of the panel. min-w-0 lets the
      // code element truncate instead of forcing the box wider.
      className="group mt-4 flex w-full max-w-sm items-center gap-2 rounded-lg border border-border bg-muted/60 px-2.5 py-1.5 text-left transition-colors hover:bg-muted"
      title={copied ? "Copied" : `Copy ${value}`}
      aria-label={copied ? "Path copied" : `Copy path ${value}`}
    >
      <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
        {value}
      </code>
      {copied
        ? <Check className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--status-done))]" aria-hidden="true" />
        : <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70 transition-opacity group-hover:text-foreground" aria-hidden="true" />}
    </button>
  );
}

export interface MissingFileNoticeProps {
  /** The absolute path that could not be read. */
  filePath: string;
  /** What was being opened, e.g. "flow" or "preview". Shapes the sentence. */
  noun?: string;
  /** Replaces the default explanation when a caller knows more. */
  description?: ReactNode;
  className?: string;
}

export function MissingFileNotice({
  filePath,
  noun = "file",
  description,
  className,
}: MissingFileNoticeProps) {
  return (
    <div className={cn("flex flex-col items-center justify-center px-6 py-10 text-center", className)}>
      <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-2xl bg-muted/50">
        <FileX2 className="h-8 w-8 text-muted-foreground/60" strokeWidth={1.5} aria-hidden="true" />
      </div>
      <p className="text-base font-semibold text-foreground">
        This {noun} is missing
      </p>
      <p className="mt-1.5 max-w-sm text-sm leading-relaxed text-muted-foreground">
        {description ?? (
          <>
            <span className="font-medium text-foreground">{fileNameOf(filePath)}</span> was not
            found where it is expected. It was most likely deleted, renamed or moved after this
            was created.
          </>
        )}
      </p>
      <PathCopyBox value={filePath} />
    </div>
  );
}

/**
 * Render an arbitrary error as a missing-file notice when that is what it is,
 * and otherwise leave it to the caller. Lets a call site swap in the friendly
 * panel without first working out which errors qualify.
 */
export function MissingFileOr({
  error,
  noun,
  className,
  children,
}: {
  error: string;
  noun?: string;
  className?: string;
  /** Shown when the error is not a missing file. */
  children: ReactNode;
}) {
  const filePath = parseMissingFilePath(error);
  if (!filePath) return <>{children}</>;
  return <MissingFileNotice filePath={filePath} noun={noun} className={className} />;
}

export default MissingFileNotice;
