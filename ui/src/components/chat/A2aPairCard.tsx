import { Link } from "react-router-dom";
import { CheckCircle, KeyRound, ShieldOff } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * The three pairing notices, as chat cards.
 *
 * They carry safe facts and an id, never a code: a transcript is a model path,
 * and the secret moves only through authenticated calls the page makes
 * (`planning/a2a-agent-sharing/docs/access.md`). So the button on a card goes
 * to Connections carrying the id. It cannot submit anything, and there is
 * deliberately nowhere on a card to type a code -- a card that took one would
 * put the secret in the one place the whole design keeps it out of.
 *
 * The sentence is the runtime's (`runtime/src/a2a/pairing/notices.ts`) and is
 * rendered as written. The card adds a heading and a way on, not a translation:
 * the runtime is the layer that speaks to the operator in their language, and a
 * UI that rewrote the text here would speak in exactly one.
 */
export type A2aPairCardKind = "requested" | "approved" | "revoked";

const HEADLINES: Record<A2aPairCardKind, string> = {
  requested: "Someone wants to pair",
  approved: "Connection approved",
  revoked: "Connection ended",
};

export function A2aPairCard({
  kind,
  text,
  requestId,
  grantId,
}: {
  kind: A2aPairCardKind;
  text: string;
  requestId?: string;
  grantId?: string;
}) {
  const target = requestId
    ? `/admin/connections?request=${encodeURIComponent(requestId)}`
    : grantId
      ? `/admin/connections?grant=${encodeURIComponent(grantId)}`
      : "/admin/connections";

  return (
    <div
      className={cn(
        "my-2 flex items-start gap-2.5 rounded-lg border border-border bg-card px-3 py-2 text-xs border-l-4",
        kind === "requested" && "border-l-amber-400 dark:border-l-amber-500",
        kind === "approved" && "border-l-[hsl(var(--status-done))]",
        kind === "revoked" && "border-l-border",
      )}
      role="status"
      data-a2a-pair-card={kind}
    >
      {kind === "requested" ? (
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" aria-hidden="true" />
      ) : kind === "approved" ? (
        <CheckCircle className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--status-done))]" aria-hidden="true" />
      ) : (
        <ShieldOff className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      )}
      <div className="min-w-0">
        <div className="font-medium text-foreground/90">{HEADLINES[kind]}</div>
        {text ? <div className="mt-0.5 whitespace-pre-wrap break-words text-muted-foreground">{text}</div> : null}
        <Link
          to={target}
          className="mt-1.5 inline-flex h-7 items-center rounded-md border border-border px-2 text-[11px] text-foreground transition-colors hover:bg-muted"
        >
          Open Connections
        </Link>
      </div>
    </div>
  );
}

/** Read one id out of a card's `data`, defensively: it is wire data. */
export function readA2aPairCardId(
  data: Record<string, unknown> | undefined,
  key: "requestId" | "grantId",
): string | undefined {
  const value = data?.[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}
