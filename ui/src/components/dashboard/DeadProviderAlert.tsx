import { KeyRound, ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";

import { useProviderHealth } from "@/gateway/jobsApi";
import { providerHealthIndicatesSignedOut, type ProviderAccountIssue } from "@/gateway/providerUsage";
import { cn } from "@/lib/utils";
import { noticeClassName } from "@/components/ui/notice";

/**
 * Dead provider sign-ins, surfaced where the operator actually looks.
 *
 * A terminally rejected credential already stops its retries, projects
 * auth_permanent and leaves a card on the main session (#453); the operator
 * chose the dashboard as the place it must also be impossible to miss. Renders
 * nothing while every account is healthy, which is the permanent state of a
 * well-run fleet -- this row existing on screen IS the alert.
 *
 * It names accounts and does nothing else. On 2026-09-15 it announced that
 * "default" could not log in: the account half of an `xai:default` profile,
 * with no provider and no reason, for a provider that has no usage reader to
 * name it anywhere else on the page. The runtime now composes the whole subject
 * (`accountSubject`, the canon's rule, shared with the transcript cards), and
 * the row reads it rather than re-deriving a name from the parts.
 *
 * It also issues NO RPC. The only action is a link to the Providers page, where
 * each signed-out card carries its own sign-in button, scoped to that account; a
 * "reconnect" button here would have to pick a provider for the operator, and
 * this alert is precisely the surface that has several dead accounts at once.
 */
function subjectOf(issue: ProviderAccountIssue): string {
  // Wire payloads are not validated on the way in; fall back rather than render
  // "undefined" at the operator. Runtime and UI ship from one commit, so a
  // missing subject means a malformed payload, not an older runtime.
  return issue.accountSubject?.trim() || issue.label?.trim() || issue.provider;
}

export function DeadProviderAlert() {
  const { data } = useProviderHealth();
  const dead = (data?.issues ?? []).filter(providerHealthIndicatesSignedOut);
  if (dead.length === 0) return null;

  const labels = dead.map(subjectOf);
  const shown = labels.slice(0, 3).join(", ");
  const extra = labels.length > 3 ? ` and ${labels.length - 3} more` : "";
  const plural = dead.length > 1;
  // One dead account can say WHY; several cannot without turning the row into a
  // list, and the page they link to shows each reason per card.
  const reason = !plural ? dead[0]?.refreshReason?.trim() : undefined;

  return (
    <section role="alert" aria-label="Provider sign-in status">
      <Link
        to="/admin/providers"
        className={cn(
          noticeClassName({ tone: "danger", accent: true }, false),
          "flex items-start gap-3 px-[14px] py-3 transition-shadow hover:[--notice-shadow:var(--shadow-raised)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
      >
        <KeyRound aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-[hsl(var(--notice-icon))]" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">
            {plural ? `${dead.length} provider accounts are signed out` : "A provider account is signed out"}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {shown}
            {extra} can no longer refresh {plural ? "their sign-ins" : "its sign-in"}
            {reason ? `: ${reason}` : ""}. Agents fall back to other accounts where they can;
            reconnect to restore {plural ? "them" : "it"}.
          </p>
        </div>
        <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
      </Link>
    </section>
  );
}
