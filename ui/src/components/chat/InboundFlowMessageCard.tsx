/* eslint-disable react-refresh/only-export-components */
import { Check, Inbox, Mail, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { OUTSIDE_LINK_COMPONENTS } from "@/components/markdown/outside-links";

// Module-level stable reference -- inline `[remarkGfm]` literals defeat
// ReactMarkdown's memoisation and rebuild the DOM on every parent render.
const REACT_MARKDOWN_PLUGINS = [remarkGfm];

interface InboundFlowMessageCardProps {
  /** Display name + address as supplied, e.g. `Test Tom <frank+tom@…>`. */
  from?: string;
  contact?: string;
  flow?: string;
  id?: string;
  /** Channel the reply arrived on, e.g. `email`, `telegram`. */
  channel?: string;
  /** Subject line (email threads). */
  subject?: string;
  /** Email-auth summary, e.g. `dmarc=pass spf=pass dkim=pass`. */
  auth?: string;
  body: string;
}

/** Split `Name <addr>` into a name + address pair for a cleaner header. */
function splitFrom(from?: string, contact?: string): { name: string; addr?: string } {
  const m = from?.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
  if (m) return { name: m[1] || m[2], addr: m[2] };
  return { name: from ?? contact ?? "Unknown sender" };
}

function MetaFooter({ contact, flow, id }: { contact?: string; flow?: string; id?: string }) {
  if (!(contact || flow || id)) return null;
  return (
    <div className="border-t border-border px-3 py-1.5 text-[10px] text-muted-foreground">
      {contact && <span>contact: {contact}</span>}
      {contact && (flow || id) && <span className="mx-1">·</span>}
      {flow && <span>flow: {flow}</span>}
      {id && <span className="ml-1">#{id}</span>}
    </div>
  );
}

function Body({ body }: { body: string }) {
  if (body.trim().length === 0) return null;
  return (
    <div
      className="prose prose-sm dark:prose-invert max-w-none px-3 py-2 text-foreground
                 prose-headings:text-foreground prose-strong:text-foreground
                 prose-p:my-1 prose-ul:my-1 prose-ol:my-1"
    >
      <ReactMarkdown remarkPlugins={REACT_MARKDOWN_PLUGINS} components={OUTSIDE_LINK_COMPONENTS}>{body}</ReactMarkdown>
    </div>
  );
}

/**
 * Parse an email-auth summary like `dmarc=pass spf=pass dkim=pass` into
 * labelled pass/fail chips. Returns [] when no auth info was supplied.
 */
function parseAuth(auth?: string): { label: string; pass: boolean }[] {
  if (!auth) return [];
  return auth
    .trim()
    .split(/\s+/)
    .map((tok) => {
      const [label, value] = tok.split("=");
      return { label, pass: /pass/i.test(value ?? "") };
    })
    .filter((a) => a.label);
}

function AuthBadges({ auth }: { auth?: string }) {
  const parts = parseAuth(auth);
  if (parts.length === 0) return null;
  return (
    <span className="ml-auto flex shrink-0 items-center gap-1">
      {parts.map((p) => (
        <span
          key={p.label}
          className={`inline-flex items-center gap-0.5 rounded px-1 py-0.5 text-[9px] font-medium uppercase tracking-wide ${
            p.pass ? "bg-success/15 text-success" : "bg-destructive/15 text-destructive"
          }`}
          title={`${p.label}: ${p.pass ? "pass" : "fail"}`}
        >
          {p.pass ? <Check className="h-2.5 w-2.5" /> : <X className="h-2.5 w-2.5" />}
          {p.label}
        </span>
      ))}
    </span>
  );
}

/**
 * Generic inbound-reply card: a partner reply that a flow caught and injected
 * into the operator's session. Used for any non-email channel (and as the
 * fallback). Email replies render via {@link InboundEmailCard} instead.
 *
 * The flow artifact builds a marker of the form:
 *   [[e:inbound-flow-message flow=<id> id=<n> from="Name <addr>" contact=<slug> channel=<ch> subject="…"]]
 *   <reply body…>
 * `UserMessage` detects the marker (via {@link parseInboundFlowMessageMarker})
 * and swaps the raw text for one of these cards.
 *
 * Marker family is `[[e:*]]` (external event), distinct from `[[oc:*]]`
 * orchestration-control markers; attributes are HTML-style `key=value` /
 * `key="quoted value"`, not a JSON payload.
 */
export function InboundFlowMessageCard({ from, contact, flow, id, subject, body }: InboundFlowMessageCardProps) {
  const { name, addr } = splitFrom(from, contact);
  return (
    <div className="flex w-full justify-start">
      <div className="w-full max-w-3xl rounded-lg border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-info/15">
            <Inbox className="h-3 w-3 text-info" />
          </span>
          <span className="truncate text-xs font-semibold text-foreground">{name}</span>
          {addr && <span className="truncate text-[11px] text-muted-foreground">{addr}</span>}
          <span className="ml-auto shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground">
            inbound reply
          </span>
        </div>
        {subject && (
          <div className="border-b border-border px-3 py-1 text-[11px] text-muted-foreground">{subject}</div>
        )}
        <Body body={body} />
        <MetaFooter contact={contact} flow={flow} id={id} />
      </div>
    </div>
  );
}

/**
 * Email-formatted inbound-reply card: shows the sender, the subject line and
 * the email-auth (dmarc/spf/dkim) badges, then the clean reply body. Chosen by
 * `UserMessage` when the marker carries `channel=email`.
 */
export function InboundEmailCard({ from, contact, flow, id, subject, auth, body }: InboundFlowMessageCardProps) {
  const { name, addr } = splitFrom(from, contact);
  return (
    <div className="flex w-full justify-start">
      <div className="w-full max-w-3xl rounded-lg border border-border bg-card shadow-sm">
        {/* Sender row */}
        <div className="flex items-center gap-2 border-b border-border px-3 py-2">
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-info/15">
            <Mail className="h-3 w-3 text-info" />
          </span>
          <span className="truncate text-xs font-semibold text-foreground">{name}</span>
          {addr && <span className="truncate text-[11px] text-muted-foreground">{addr}</span>}
          <span className="ml-auto shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground">
            inbound email
          </span>
        </div>
        {/* Subject + auth row */}
        {(subject || auth) && (
          <div className="flex items-center gap-2 border-b border-border px-3 py-1.5">
            {subject && <span className="truncate text-[11px] font-medium text-foreground">{subject}</span>}
            <AuthBadges auth={auth} />
          </div>
        )}
        <Body body={body} />
        <MetaFooter contact={contact} flow={flow} id={id} />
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
  channel?: string;
  subject?: string;
  auth?: string;
  /** Local timestamp the session layer stamped before the marker, if any. */
  receivedAt?: string;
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
 * Detects the inbound-flow-message marker on a user message and parses its
 * attributes + body. Returns null when the message is a normal user message.
 *
 * The session-delivery layer stamps a local time like `[Sat 2026-05-23 09:56
 * GMT+2] ` in front of injected turns, so the marker is not always at index 0.
 * We tolerate exactly one leading `[…]` token when it sits immediately before
 * the marker (and surface it as `receivedAt`); anything else before the marker
 * means this is ordinary user text, not an inbound card.
 */
export function parseInboundFlowMessageMarker(text: string): ParsedInboundFlowMessage | null {
  let work = text;
  let receivedAt: string | undefined;
  const ts = text.match(/^\s*\[([^\]]*)\]\s+(?=\[\[e:inbound-flow-message)/);
  if (ts) {
    receivedAt = ts[1].trim();
    work = text.slice(ts[0].length);
  }
  if (!work.startsWith(MARKER)) return null;
  const closeIdx = work.indexOf("]]");
  if (closeIdx === -1) return null;
  // Attribute head sits between the marker keyword and the closing `]]`.
  const head = work.slice(MARKER.length, closeIdx);
  const attrs = parseAttrs(head);
  const body = work.slice(closeIdx + 2).replace(/^\s*\n/, "").trimEnd();
  return {
    from: attrs.from,
    contact: attrs.contact,
    flow: attrs.flow,
    id: attrs.id,
    channel: attrs.channel,
    subject: attrs.subject,
    auth: attrs.auth,
    receivedAt,
    body,
  };
}
