import { useId } from "react";
import { Switch } from "@/components/ui/switch";
import {
  AGENT_USE_SWITCH_LABEL,
  agentUseLinkText,
  agentUseStatusLine,
  type AgentUseView,
} from "@/lib/agentUse";

/**
 * An account's "Let my agents use it" switch (A-1127-11), beside its Used for panel on Accounts and in its details:
 * Used for decides which jobs the account does, and this whether the person's coding-harness agents may use it or only
 * the person. One switch, on unless the account says off; under it what it stands on (set by whom and when, or the
 * provider's default), and the provider's note and links when it gives them. `onChange` writes `providers.setAgentUse`.
 */
export function AccountAgentUse({
  profileId,
  accountName,
  agentUse,
  shortWarning,
  busy,
  onChange,
}: {
  profileId: string;
  accountName: string;
  agentUse: AgentUseView;
  /** Short vendor warning when the account carries a warning without an off default. */
  shortWarning?: string;
  busy?: boolean;
  /** Absent where the switch cannot be changed (a read-only view): it is shown, not offered. */
  onChange?: (allowed: boolean) => void;
}) {
  const lineId = useId();
  return (
    <div className="space-y-1.5 py-1.5 text-xs" data-agent-use={profileId}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-foreground" aria-hidden="true">
          {AGENT_USE_SWITCH_LABEL}
        </span>
        <Switch
          checked={agentUse.allowed}
          disabled={busy || !onChange}
          onCheckedChange={(next) => onChange?.(next)}
          aria-describedby={lineId}
          aria-label={`${AGENT_USE_SWITCH_LABEL}: ${accountName}`}
          data-agent-use-switch
        />
      </div>
      <p id={lineId} className="text-muted-foreground" data-agent-use-status>
        {agentUseStatusLine(agentUse)}
      </p>
      {shortWarning ? (
        <p className="text-[hsl(var(--tone-warning-fg))]" data-agent-use-warning>
          {shortWarning}
        </p>
      ) : null}
      {agentUse.note ? (
        <p className="text-muted-foreground" data-agent-use-note>
          {agentUse.note}
        </p>
      ) : null}
      {agentUse.noteLinks ? (
        <p className="flex flex-wrap gap-x-2 text-muted-foreground" data-agent-use-links>
          <span>{agentUse.noteLinks.label}:</span>
          {agentUse.noteLinks.urls.map((url) => (
            <a
              key={url}
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              className="text-foreground underline underline-offset-2 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {agentUseLinkText(url)}
            </a>
          ))}
        </p>
      ) : null}
    </div>
  );
}
