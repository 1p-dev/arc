/* eslint-disable react-refresh/only-export-components */
import { Inbox } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

// Module-level stable reference -- inline `[remarkGfm]` literals defeat
// ReactMarkdown's memoisation and rebuild the DOM on every parent render.
const REACT_MARKDOWN_PLUGINS = [remarkGfm];

interface InboundFlowMessageCardProps {
  /** Display name + address as supplied, e.g. `Test Tom <frank+tom@…>`. */
  from?: string;
  contact?: string;
  flow?: string;
  id?: string;
  body: string;
}

/**
 * Renders the partner reply that the Concierge flow catches and injects
 * into the operator's session. The flow artifact builds a message of the
 * form:
 *
 *   [[e:inbound-flow-message flow=<flowId> id=<n> from="Name <addr>" contact=<slug>]]
 *   <reply body...>
 *
 * `UserMessage` detects the marker and swaps the raw text for this card,
 * which presents the reply like an inbound email/DM: sender header +
 * rendered body, with the flow/id as quiet metadata.
 *
 * Note the marker family is `[[e:*]]` (external event), distinct from the
 * `[[oc:*]]` orchestration-control markers -- the attribute syntax is
 * HTML-style `key=value` / `key="quoted value"`, not a JSON payload.
 */
export function InboundFlowMessageCard({ from, contact, flow, id, body }: InboundFlowMessageCardProps) {
  // Split `Name <addr>` into name + address for a cleaner header.
  const fromMatch = from?.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  const fromName = fromMatch ? fromMatch[1] : (from ?? contact ?? "Unknown sender");
  const fromAddr = fromMatch ? fromMatch[2] : undefined;

  return (
    <div className="flex w-full justify-start">
      <div className="w-full max-w-3xl rounded-lg border border-border bg-card shadow-sm">
        {/* Header */}
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-info/15">
            <Inbox className="h-3 w-3 text-info" />
          </span>
          <span className="text-xs font-semibold text-foreground truncate">{fromName}</span>
          {fromAddr && (
            <span className="text-[11px] text-muted-foreground truncate">{fromAddr}</span>
          )}
          <span className="ml-auto shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground">
            inbound reply
          </span>
        </div>

        {/* Body */}
        {body.trim().length > 0 && (
          <div
            className="prose prose-sm dark:prose-invert max-w-none px-3 py-2 text-foreground
                       prose-headings:text-foreground prose-strong:text-foreground
                       prose-p:my-1 prose-ul:my-1 prose-ol:my-1"
          >
            <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS}>{body}</ReactMarkdown>
          </div>
        )}

        {/* Quiet metadata footer */}
        {(flow || id || contact) && (
          <div className="border-t border-border px-3 py-1.5 text-[10px] text-muted-foreground">
            {contact && <span>contact: {contact}</span>}
            {contact && (flow || id) && <span className="mx-1">·</span>}
            {flow && <span>flow: {flow}</span>}
            {id && <span className="ml-1">#{id}</span>}
          </div>
        )}
      </div>
    </div>
  );
}

const MARKER = "[[e:inbound-flow-message";

export interface ParsedInboundFlowMessage {
  from?: string;
  contact?: string;
  flow?: string;
  id?: string;
  body: string;
}

/**
 * Parse `key=value` / `key="quoted value"` attribute pairs from the marker
 * head. Quoted values may contain spaces; bare values run to the next
 * whitespace.
 */
function parseAttrs(head: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /(\w+)=(?:"([^"]*)"|(\S+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(head)) !== null) {
    attrs[m[1]] = m[2] !== undefined ? m[2] : m[3];
  }
  return attrs;
}

/**
 * Detects the inbound-flow-message marker on a user message and parses
 * its attributes + body. Returns null when the message is a normal user
 * message. The marker spans `[[e:inbound-flow-message ...]]` on the first
 * line; everything after the closing `]]` is the reply body.
 */
export function parseInboundFlowMessageMarker(text: string): ParsedInboundFlowMessage | null {
  if (!text.startsWith(MARKER)) return null;
  const closeIdx = text.indexOf("]]");
  if (closeIdx === -1) return null;
  // Attribute head sits between the marker keyword and the closing `]]`.
  const head = text.slice(MARKER.length, closeIdx);
  const attrs = parseAttrs(head);
  const body = text.slice(closeIdx + 2).replace(/^\s*\n/, "").trimEnd();
  return {
    from: attrs.from,
    contact: attrs.contact,
    flow: attrs.flow,
    id: attrs.id,
    body,
  };
}
