/**
 * Capability switches #3 ("Unattended work") and #4 ("Other people's use")
 * shown inside the Account Detail modal while Use in Arc is on.
 *
 * Provider-free: defaults and setter facts come over the wire on `uses`.
 */

import { useId } from "react";
import { Switch } from "@/components/ui/switch";
import { capabilityStatusLine, type AccountUseState, type AccountUseSwitch } from "@/lib/accountUse";
import { outsideLossWords } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";
import { DETAIL_CARD, DetailSection } from "./DetailSection";

/**
 * What "Other people's use" off takes away, under the switch of an account
 * that can bill: nothing at all in an outsider's chat, side calls included
 * (Frank, 7 Dec 2026 08:43, "enforce it fully"), listing the kinds the account
 * serves (its Used for kinds, from the catalogue), never a fixed list.
 */
export function othersCaption(kinds: readonly string[]): string {
  const lost = outsideLossWords(kinds);
  return `When off, this account does nothing in contacts', callers' and public agents' chats${lost ? `: no ${lost}` : ""}.`;
}

interface CapabilityRowProps {
  kind: Extract<AccountUseSwitch, "unattended" | "others">;
  label: string;
  description: string;
  /** A second line under the switch, set by the caller only when it applies. */
  caption?: string;
  accountName: string;
  state: AccountUseState;
  busy?: boolean;
  disabled?: boolean;
  onChange?: (allowed: boolean) => void;
}

function CapabilitySwitchRow({
  kind,
  label,
  description,
  caption,
  accountName,
  state,
  busy,
  disabled,
  onChange,
}: CapabilityRowProps) {
  const lineId = useId();
  const statusLine = capabilityStatusLine(state, description);
  const showExtraStatus = statusLine !== description;

  return (
    <div className="space-y-1 py-2.5 text-xs" data-account-capability={kind}>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm font-medium text-foreground" aria-hidden="true">
          {label}
        </span>
        <Switch
          checked={state.allowed}
          disabled={busy || disabled || !onChange}
          onCheckedChange={(next) => onChange?.(next)}
          aria-describedby={lineId}
          aria-label={`${label}: ${accountName}`}
          data-capability-switch={kind}
        />
      </div>
      <p id={lineId} className="text-muted-foreground">
        {description}
        {showExtraStatus ? ` ${statusLine}` : ""}
      </p>
      {caption ? (
        <p className="text-muted-foreground" data-account-capability-caption={kind}>
          {caption}
        </p>
      ) : null}
      {state.note ? <p className="text-muted-foreground">{state.note}</p> : null}
    </div>
  );
}

export function AccountCapabilitiesSection({
  profileId,
  accountName,
  unattended,
  others,
  othersCanBill,
  othersKinds,
  busyKind,
  disabled,
  onSetUse,
}: {
  profileId: string;
  accountName: string;
  unattended?: AccountUseState;
  others?: AccountUseState;
  /**
   * The account can add to a bill, from the same Used for phrases the billing
   * lines show. Only then does "Other people's use" say what it takes away.
   */
  othersCanBill?: boolean;
  /** The kinds the account serves (its Used for rows), named in that caption. */
  othersKinds?: readonly string[];
  busyKind?: AccountUseSwitch | null;
  disabled?: boolean;
  onSetUse?: (kind: Extract<AccountUseSwitch, "unattended" | "others">, allowed: boolean) => void;
}) {
  if (!unattended && !others) return null;

  return (
    <DetailSection title="Additional access" description={null}>
      <div className={cn(DETAIL_CARD, "divide-y divide-border px-4 py-0.5")} data-account-capabilities={profileId}>
        {unattended ? (
          <CapabilitySwitchRow
            kind="unattended"
            label="Unattended work"
            description="Scheduled jobs, flows and overnight runs may use it."
            accountName={accountName}
            state={unattended}
            busy={busyKind === "unattended"}
            disabled={disabled}
            onChange={onSetUse ? (allowed) => onSetUse("unattended", allowed) : undefined}
          />
        ) : null}
        {others ? (
          <CapabilitySwitchRow
            kind="others"
            label="Other people's use"
            description="Contacts, callers and public agents may use it."
            caption={othersCanBill ? othersCaption(othersKinds ?? []) : undefined}
            accountName={accountName}
            state={others}
            busy={busyKind === "others"}
            disabled={disabled}
            onChange={onSetUse ? (allowed) => onSetUse("others", allowed) : undefined}
          />
        ) : null}
      </div>
    </DetailSection>
  );
}
