import { KeyRound, Link2, ShieldCheck, Trash2 } from "lucide-react";
import { CopyableAddress } from "@/components/communications/CopyableAddress";
import { StateChip } from "@/components/communications/StateChip";
import {
  COMMS_ROW_ACTIONS_CLASS,
  COMMS_ROW_BUTTON_CLASS,
  COMMS_ROW_CLASS,
} from "@/components/communications/communications-classes";
import { RowActionsContextMenu, type RowAction } from "@/components/RowActionsMenu";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { relativeTime, webhookCanSwitch, webhookOwner, type WebhookEntry } from "./webhook-entries";

/** How the webhook checks a caller, in a chip: signed, a token in a header, or the address itself as the secret. */
function AuthChip({ entry }: { entry: WebhookEntry }) {
  const mode = entry.authMode ?? (entry.signed ? "hmac" : "path");
  if (mode === "hmac") {
    return (
      <StateChip tone="neutral" icon={ShieldCheck} title={entry.signingHeader ? `Signed in ${entry.signingHeader}` : "Each post is signed"}>
        Signed
      </StateChip>
    );
  }
  if (mode === "bearer") {
    return (
      <StateChip tone="neutral" icon={KeyRound} title="A caller sends a token in a header">
        Token
      </StateChip>
    );
  }
  return (
    <StateChip tone="neutral" icon={Link2} title="Anyone with the address can post to it, so keep it private">
      Secret address
    </StateChip>
  );
}

/** The right-click menu, the same moves as the row's own controls. */
function rowActions(entry: WebhookEntry, onSwitch: (on: boolean) => void, onRevoke: () => void): RowAction[] {
  const actions: RowAction[] = [];
  if (webhookCanSwitch(entry)) {
    actions.push({ key: "enabled", label: "On", checked: entry.enabled !== false, onSelect: () => onSwitch(entry.enabled === false) });
  }
  if (entry.revocable) {
    actions.push({ key: "revoke", label: "Revoke…", icon: Trash2, destructive: true, separatorBefore: actions.length > 0, onSelect: onRevoke });
  } else if (entry.kind === "flow_trigger" || entry.source === "config") {
    actions.push({
      key: "revoke",
      label: "Revoke",
      icon: Trash2,
      disabled: true,
      hint: entry.kind === "flow_trigger" ? "owned by its flow" : "set in config",
      separatorBefore: actions.length > 0,
      onSelect: () => {},
    });
  }
  return actions;
}

/**
 * One webhook: its name and how it checks a caller, its address to copy or
 * open, then who owns it and how it has been used, with its last error; on the
 * right its switch and Revoke, or why it cannot be revoked here.
 */
export function WebhookRow({
  entry,
  now,
  busy,
  onSwitch,
  onRevoke,
}: {
  entry: WebhookEntry;
  now: number;
  busy: boolean;
  onSwitch: (on: boolean) => void;
  onRevoke: () => void;
}) {
  const off = entry.enabled === false;
  const owner = webhookOwner(entry);
  const expiringSoon = entry.expiresAt !== undefined && entry.expiresAt - now < 60_000;
  const switchable = webhookCanSwitch(entry);
  const switchId = `webhook-switch-${entry.id ?? entry.name}`;

  return (
    <RowActionsContextMenu items={rowActions(entry, onSwitch, onRevoke)}>
      <li data-webhook={entry.name} className={COMMS_ROW_CLASS}>
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="min-w-0 break-all text-sm font-semibold text-foreground" translate="no">
              {entry.name}
            </h3>
            {off ? (
              <StateChip tone="neutral" dot title="Posts to this address are not handled until it is switched on">
                Off
              </StateChip>
            ) : null}
            <AuthChip entry={entry} />
          </div>
          <CopyableAddress address={entry.url} copyWhat={`${entry.name} address`} openTitle={`Open ${entry.name} in a new tab`} />
          <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {owner ? <span>{owner}</span> : null}
            <span>
              {entry.fireCount > 0 ? (
                <>
                  Fired <span className="font-medium tabular-nums text-foreground">{entry.fireCount.toLocaleString()}</span>{" "}
                  {entry.fireCount === 1 ? "time" : "times"}
                </>
              ) : (
                "Never fired"
              )}
            </span>
            {entry.lastFiredAt ? <span>Last fired {relativeTime(entry.lastFiredAt, now)}</span> : null}
            <span>Made {relativeTime(entry.createdAt, now)}</span>
            {entry.expiresAt ? (
              <span className={expiringSoon ? "font-medium text-[hsl(var(--tone-warning-fg))]" : undefined}>
                Expires {relativeTime(entry.expiresAt, now)}
              </span>
            ) : null}
          </p>
          {entry.lastError ? (
            <p className="break-words text-xs text-destructive">Last error: {entry.lastError}</p>
          ) : null}
        </div>

        <div className={COMMS_ROW_ACTIONS_CLASS}>
          {switchable ? (
            <label
              htmlFor={switchId}
              className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-md px-1 sm:min-h-8"
            >
              {/* The row's Off chip says the state in words; the label gives the switch a 44 px press on a phone. */}
              <Switch
                id={switchId}
                checked={!off}
                disabled={busy}
                onCheckedChange={(checked) => onSwitch(checked)}
                aria-label={`Accept posts at ${entry.name}`}
              />
            </label>
          ) : null}
          {entry.revocable ? (
            <Button type="button" size="sm" variant="outline" className={COMMS_ROW_BUTTON_CLASS} disabled={busy} onClick={onRevoke}>
              <Trash2 className="h-4 w-4" aria-hidden="true" />
              Revoke<span className="sr-only"> {entry.name}</span>
            </Button>
          ) : entry.kind === "flow_trigger" ? (
            <p className="self-center text-xs text-muted-foreground" title="Remove the flow to remove this webhook">
              Owned by its flow
            </p>
          ) : entry.source === "config" ? (
            <p className="self-center text-xs text-muted-foreground" title="Declared in the hooks settings: switch it off here, or remove it from the config">
              Set in config
            </p>
          ) : null}
        </div>
      </li>
    </RowActionsContextMenu>
  );
}
