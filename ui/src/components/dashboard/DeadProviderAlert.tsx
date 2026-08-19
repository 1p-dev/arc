import { KeyRound, ChevronRight } from "lucide-react";
import { Link } from "react-router-dom";

import { useProviderHealth } from "@/gateway/jobsApi";
import { providerHealthIndicatesSignedOut } from "@/gateway/providerUsage";

/**
 * Dead provider sign-ins, surfaced where the operator actually looks.
 *
 * A terminally rejected credential already stops its retries, projects
 * auth_permanent and leaves a card on the main session (#453); the operator
 * chose the dashboard as the place it must also be impossible to miss. Renders
 * nothing while every account is healthy, which is the permanent state of a
 * well-run fleet -- this row existing on screen IS the alert.
 */
export function DeadProviderAlert() {
  const { data } = useProviderHealth();
  const dead = (data?.issues ?? []).filter(providerHealthIndicatesSignedOut);
  if (dead.length === 0) return null;

  const labels = dead.map((issue) => issue.label || issue.provider);
  const shown = labels.slice(0, 3).join(", ");
  const extra = labels.length > 3 ? ` and ${labels.length - 3} more` : "";
  const plural = dead.length > 1;

  return (
    <section role="alert" aria-label="Provider sign-in status">
      <Link
        to="/admin/providers"
        className="flex items-start gap-3 rounded-2xl border border-destructive/35 bg-destructive/10 px-4 py-3 shadow-sm transition-colors hover:bg-destructive/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <KeyRound aria-hidden className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-semibold text-foreground">
            {plural ? `${dead.length} provider accounts are signed out` : "A provider account is signed out"}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {shown}
            {extra} can no longer refresh {plural ? "their sign-ins" : "its sign-in"}. Agents fall
            back to other accounts where they can; reconnect to restore {plural ? "them" : "it"}.
          </p>
        </div>
        <ChevronRight aria-hidden className="mt-1 h-4 w-4 shrink-0 text-muted-foreground" />
      </Link>
    </section>
  );
}
