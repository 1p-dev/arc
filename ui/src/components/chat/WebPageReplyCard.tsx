/* eslint-disable react-refresh/only-export-components */
import { useState } from "react";
import { AppWindow, ChevronDown, ChevronRight } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";

// Module-level stable reference -- inline `[remarkGfm]` literals defeat
// ReactMarkdown's memoisation and rebuild the DOM on every parent render.
const REACT_MARKDOWN_PLUGINS = [remarkGfm];

interface WebPageReplyCardProps {
  /** Mount id (the GUID under /__files__/<id>/). Shown truncated as a caption. */
  mountId?: string;
  /** Prose text from the page (no fenced JSON). */
  text: string;
  /** Pretty-printed JSON of the `data` payload, if the page sent one. */
  dataJson?: string;
}

/**
 * Reply card for `[[e:web-page-reply]]` messages -- a hosted interactive page
 * (mounted via `host_site`) posted a structured reply into the operator's chat
 * via `PlayerOne.reply(text, data)`. The raw marker would be noise; this swaps it
 * for a card with the prose text shown directly and the structured `data`
 * payload hidden behind a "Show data" expander.
 *
 * Marker family is `[[e:*]]` (external event), distinct from `[[oc:*]]`
 * orchestration-control markers; attributes are HTML-style `key=value`, not
 * a JSON payload.
 */
export function WebPageReplyCard({ mountId, text, dataJson }: WebPageReplyCardProps) {
  const [showData, setShowData] = useState(false);
  const idShort = mountId ? `${mountId.slice(0, 8)}…` : undefined;
  return (
    <div className="flex w-full justify-start">
      <div
        className="w-full max-w-[36rem] overflow-hidden rounded-lg border border-border
                   bg-card text-card-foreground shadow-sm"
      >
        <div className="flex items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center
                           rounded-full bg-primary/10 text-primary">
            <AppWindow className="h-3 w-3" strokeWidth={2.5} />
          </span>
          <span className="text-xs font-medium">Reply from hosted page</span>
          {idShort && (
            <span className="ml-auto font-mono text-[10px] text-muted-foreground" title={mountId}>
              {idShort}
            </span>
          )}
        </div>
        {text.trim().length > 0 && (
          <div
            className="prose prose-sm dark:prose-invert max-w-none px-3 py-2 text-foreground
                       prose-headings:text-foreground prose-strong:text-foreground
                       prose-p:my-1 prose-ul:my-1 prose-ol:my-1"
          >
            <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS} components={OUTSIDE_LINK_COMPONENTS}>{text}</ReactMarkdown>
          </div>
        )}
        {dataJson && (
          <div className="border-t border-border">
            <button
              type="button"
              onClick={() => setShowData((v) => !v)}
              className="flex w-full items-center gap-1 px-3 py-1.5 text-left text-[11px]
                         text-muted-foreground hover:bg-muted/40 hover:text-foreground
                         transition-colors"
            >
              {showData
                ? <ChevronDown className="h-3 w-3" />
                : <ChevronRight className="h-3 w-3" />}
              <span>{showData ? "Hide data" : "Show data"}</span>
            </button>
            {showData && (
              <pre className="m-0 border-t border-border bg-muted/20 px-3 py-2 font-mono
                              text-[11px] leading-tight whitespace-pre-wrap break-words
                              text-foreground/90">
                {dataJson}
              </pre>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const MARKER = "[[e:web-page-reply";

export interface ParsedWebPageReply {
  mountId?: string;
  /** Prose text from the page, with any trailing fenced ```json``` block removed. */
  text: string;
  /** Pretty-printed JSON of the `data` payload, if the page sent one. */
  dataJson?: string;
}

/**
 * Detect the web-page-reply marker on a user message and parse its
 * `mount=<id>` attribute + body. Splits the body into the prose text and the
 * trailing fenced ```json``` block (if any) so the card can hide the data
 * payload behind an expander. Returns null when the message is not a
 * web-page-reply card.
 *
 * Like inbound-flow-message, the session-delivery layer may stamp a local
 * timestamp like `[Sat 2026-05-23 09:56 GMT+2] ` in front of injected
 * turns. Tolerate exactly one leading `[…]` token immediately before the
 * marker; anything else means this is ordinary text.
 *
 * Format the server emits:
 *   [[e:web-page-reply mount=<guid>]]
 *   <text>
 *
 *   ```json
 *   {...}
 *   ```
 */
export function parseWebPageReplyMarker(text: string): ParsedWebPageReply | null {
  let work = text;
  const ts = text.match(/^\s*\[([^\]]*)\]\s+(?=\[\[e:web-page-reply)/);
  if (ts) work = text.slice(ts[0].length);
  if (!work.startsWith(MARKER)) return null;
  const closeIdx = work.indexOf("]]");
  if (closeIdx === -1) return null;
  const head = work.slice(MARKER.length, closeIdx);
  const body = work.slice(closeIdx + 2).replace(/^\s*\n/, "").trimEnd();
  const m = head.match(/\bmount=([A-Za-z0-9_-]+)/);

  // Peel off a trailing fenced ```json``` (or bare ``` ) block if present, so
  // the card renders prose text plainly and shows the structured data behind
  // an expander. Matches against the END of the body (lazy approach: a single
  // trailing fenced block) -- not a general code-block extractor.
  let prose = body;
  let dataJson: string | undefined;
  const fenceMatch = body.match(/\n*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/);
  if (fenceMatch) {
    dataJson = fenceMatch[1].trim();
    prose = body.slice(0, fenceMatch.index ?? 0).trimEnd();
  }

  return {
    mountId: m?.[1],
    text: prose,
    dataJson,
  };
}
