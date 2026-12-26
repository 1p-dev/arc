import { forwardRef, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { ChevronRight, GripVertical } from "lucide-react";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { MODEL_ROW_DIVIDER, MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { collapseProviderRows, displayModelName, providerRow, resolveProviderFamily } from "@/components/modelProviders";
import { ProviderLogo } from "@/components/ProviderLogo";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { needsOkReason } from "@/components/routing-list/copy";
import { NeedsOkBadge } from "@/components/routing-list/NeedsOkAllow";
import type { DragIntoOrder } from "@/components/settings/useDragIntoOrder";
import { type SetChatModelSwitch, useSwitchAsking } from "@/components/settings/useSwitchAsking";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { CHIP_BASE, CHIP_NEUTRAL, CHIP_WARN } from "@/components/chat/model-picker/pickerStyles";
import { Switch } from "@/components/ui/switch";
import { BILLING_ASKING_AGAIN_LEAD, type UsedForShownBilling } from "@/gateway/accountUsedFor";
import type { BillingPhrase } from "@/lib/billingPhrase";
import {
  chatModelWaits,
  chatModelBilling,
  chatModelGroups,
  providerProfileIds,
  switchWrite,
  type ChatModelEntry,
  type ChatModelGroup,
  type ChatModelRow,
  type ChatSwitches,
} from "@/lib/chatModelSwitches";
import { availabilityPresentation, UNAVAILABLE_CONFIG_ROW_CLASSES } from "@/lib/modelAvailability";
import { accountKindFor } from "@/lib/providerAccountKind";
import { cn } from "@/lib/utils";
import type { ProviderMeta } from "@/monitors/hooks";

export interface AccountChatRefusal {
  profileId: string;
  phrase: BillingPhrase;
}

export interface SetAccountChatOptions {
  /** Terms shown in the confirmation question, or `"not_asked"` when switching on without one. */
  shown?: UsedForShownBilling;
  /** Specific accounts to write when retrying accounts refused for changed billing terms. */
  profileIds?: readonly string[];
}

export type SetAccountChatResult =
  | boolean
  | {
      ok: boolean;
      refused?: AccountChatRefusal[];
    };

export interface AlsoUsedAutomaticallyProps {
  /** Every connected chat model (`models.list`). */
  models: readonly ChatModelRow[];
  /** The accounts (`onboard.status`), for each provider's verdict for chat and its kind. */
  accounts?: readonly ProviderMeta[];
  /** The models in the default order, left out here so a model is on the page once. */
  defaultOrderKeys: ReadonlySet<string>;
  switches: ChatSwitches;
  /** Models the router skips because the operator ignored them (`routing.get`'s flags). */
  ignored?: ReadonlySet<string>;
  /** Write one model's switch; resolves true when written. */
  onSetSwitch: SetChatModelSwitch;
  /** Write a provider's accounts' place for chat: used automatically, or only when picked. */
  onSetAccountChat?: (
    provider: string,
    on: boolean,
    options?: SetAccountChatOptions,
  ) => Promise<SetAccountChatResult>;
  /** Given, each model has a grip: dragged, it goes into the default order; tapped, its menu adds it at the end. */
  drag?: DragIntoOrder;
  onAddToOrder?: (model: ChatModelRow) => void;
  /** A row of the default order is being dragged over this section: a drop takes it out of the order. */
  dropTarget?: boolean;
  disabled?: boolean;
}

/** Up to three names, then how many more. */
function namesLine(names: string[]): string {
  if (names.length <= 3) return names.join(", ");
  return `${names.slice(0, 3).join(", ")} and ${names.length - 3} more`;
}

function modelsWord(count: number): string {
  return count === 1 ? "model" : "models";
}

/** What a model's line says beside its switch: who decided, when it was the operator or nothing can change it. */
function entryNote(entry: ChatModelEntry, keptOut: boolean): string | undefined {
  if (entry.level === "blocked") return "Only when you pick it (set by you)";
  if (entry.level === "allowed" && keptOut) return "Allowed by you";
  if (entry.level === "off") {
    const chip = availabilityPresentation(entry.model.availability, Date.now())?.chip;
    return chip ? `${chip.text}: ${chip.title}` : `You've ignored ${displayModelName(entry.model)}.`;
  }
  return undefined;
}

/**
 * The models a group lists: every one while its account is used automatically, else only those allowed from it,
 * including one allowed on an account that bills and was never allowed for chat, which waits for the operator's OK.
 */
function shownEntries(group: ChatModelGroup): ChatModelEntry[] {
  if (group.notUsedInArc) return [];
  return group.keptOut ? group.entries.filter((entry) => entry.on || entry.needsOk) : group.entries;
}

/**
 * "Also used automatically" on Agent Models' Default tab (the routing
 * experience, section 05; frame 6 of the mockups): what Auto, a pick by need
 * and a fallback may choose besides the default order. Every chat model,
 * grouped by its provider's accounts. A group's header has the account's own
 * switch for chat; while it is on, each model has its own switch too. An
 * account used only when picked is one quiet row, listed last. A model is in
 * one place: here, or in the default order above, and its grip drags it up
 * there (Frank, 2026-11-14).
 */
export const AlsoUsedAutomatically = forwardRef<HTMLElement, AlsoUsedAutomaticallyProps>(function AlsoUsedAutomatically(
  { models, accounts, defaultOrderKeys, switches, ignored, onSetSwitch, onSetAccountChat, drag, onAddToOrder, dropTarget, disabled = false },
  ref,
) {
  const headingId = useId();
  const groups = useMemo(
    () => chatModelGroups(models, { accounts, switches, exclude: defaultOrderKeys, ignored }),
    [models, accounts, switches, defaultOrderKeys, ignored],
  );
  const providerRows = useMemo(() => collapseProviderRows(accounts as ProviderMeta[]), [accounts]);
  // A group the operator opened or closed; the first one is open until they choose.
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [writing, setWriting] = useState<string | null>(null);
  const confirmingAccountAskIdRef = useRef<number | null>(null);
  const nextAskIdRef = useRef(1);
  const [askQueue, setAskQueue] = useState<
    Array<{
      id: number;
      group: ChatModelGroup;
      phrase: Extract<BillingPhrase, "pay_per_use" | "plan_can_cost_extra">;
      profileIds?: string[];
      askingAgain: boolean;
      autoOpened: boolean;
    }>
  >([]);
  const asking = useSwitchAsking(async (key, value, asked) => {
    setWriting(key);
    try {
      return await (asked ? onSetSwitch(key, value, asked) : onSetSwitch(key, value));
    } finally {
      setWriting(null);
    }
  });

  const shown = groups.flatMap(shownEntries);
  const on = shown.filter((entry) => entry.on).length;

  const flip = (entry: ChatModelEntry, group: ChatModelGroup, next: boolean) => {
    // A model that waits for its own yes is allowed by its own switch, though its account is on.
    const byModel = group.keptOut || (next && chatModelWaits(entry.model));
    const value = switchWrite(entry.level, next, byModel, chatModelBilling(entry.model));
    if (value !== undefined) asking.run(entry.model, value, undefined, next);
  };

  // Allow on a held model: its switch written again after the same ask-once dialog, which the runtime takes as the
  // account's yes for chat too and places the account (4.0.34), so the model is used automatically as allowed.
  const allowHeld = (entry: ChatModelEntry) => asking.run(entry.model, "always", undefined, true);

  const writeAccount = async (group: ChatModelGroup, next: boolean, options?: SetAccountChatOptions) => {
    if (!onSetAccountChat) return;
    setWriting(group.provider);
    try {
      const result = await onSetAccountChat(group.provider, next, options);
      const refused = typeof result === "boolean" ? [] : (result.refused ?? []);
      if (next && refused.length > 0) {
        const byPhrase = new Map<Extract<BillingPhrase, "pay_per_use" | "plan_can_cost_extra">, string[]>();
        for (const item of refused) {
          const dialogPhrase: Extract<BillingPhrase, "pay_per_use" | "plan_can_cost_extra"> =
            item.phrase === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use";
          const bucket = byPhrase.get(dialogPhrase);
          if (bucket) bucket.push(item.profileId);
          else byPhrase.set(dialogPhrase, [item.profileId]);
        }
        const hadEarlierQuestion = options?.shown !== undefined && options.shown !== "not_asked";
        const followUps = Array.from(byPhrase.entries()).map(([phrase, ids]) => ({
          id: nextAskIdRef.current++,
          group,
          phrase,
          profileIds: ids,
          askingAgain: hadEarlierQuestion,
          autoOpened: true,
        }));
        setAskQueue((prev) => [...prev, ...followUps]);
      }
    } finally {
      setWriting(null);
    }
  };

  // Using an account for chat by itself asks first when any model in it can bill; keeping it for when it is picked writes at once.
  const flipAccount = (group: ChatModelGroup, next: boolean) => {
    if (next && group.canBill) {
      const phrase: Extract<BillingPhrase, "pay_per_use" | "plan_can_cost_extra"> =
        group.billing === "plan_can_cost_extra" ? "plan_can_cost_extra" : "pay_per_use";
      setAskQueue((prev) => [
        ...prev,
        { id: nextAskIdRef.current++, group, phrase, askingAgain: false, autoOpened: false },
      ]);
    } else {
      void writeAccount(group, next, next ? { shown: "not_asked" } : undefined);
    }
  };

  const activeAccountAsk = askQueue[0] ?? null;

  return (
    <section
      ref={ref}
      aria-labelledby={headingId}
      data-also-automatic
      data-drop-target={dropTarget || undefined}
      className={cn("relative space-y-2 rounded-2xl transition-shadow", dropTarget && "ring-2 ring-primary/40 ring-offset-4 ring-offset-background")}
    >
      <div className="min-w-0">
        <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold text-foreground">
          <span id={headingId}>Also used automatically</span>
          <span className="text-xs font-normal tabular-nums text-muted-foreground" data-also-count>
            {on} of {shown.length} {modelsWord(shown.length)}
          </span>
        </h3>
        <p className="text-xs text-muted-foreground">
          {dropTarget ? "Drop here to take it out of the default order." : "Auto and fallbacks may use these. Switch one off to use it only when you pick it."}
        </p>
      </div>
      {groups.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-muted-foreground/40 px-4 py-6 text-center text-sm text-muted-foreground">
          Every connected model is in the default order.
        </p>
      ) : (
        <div role="list" aria-labelledby={headingId} className="rounded-2xl bg-card shadow-surface">
          {groups.map((group, index) => {
            const open = toggled.get(group.provider) ?? (index === 0 && !group.keptOut);
            return (
              <GroupView
                key={group.provider}
                group={group}
                open={open}
                accountKind={accountKindFor(providerRow(providerRows, group.provider))}
                canSetAccount={Boolean(onSetAccountChat) && providerProfileIds(group.provider, accounts).length > 0}
                onToggle={() => setToggled((prev) => new Map(prev).set(group.provider, !open))}
                onFlipAccount={(next) => flipAccount(group, next)}
                writing={writing}
                disabled={disabled || asking.writing}
                onFlip={(entry, next) => flip(entry, group, next)}
                onAllow={allowHeld}
                renderGrip={
                  drag && onAddToOrder
                    ? (entry) => <OrderGrip entry={entry} drag={drag} onAdd={() => onAddToOrder(entry.model)} disabled={disabled} />
                    : undefined
                }
              />
            );
          })}
        </div>
      )}
      {asking.dialog}
      <BillingConfirmDialog
        key={activeAccountAsk?.id ?? "closed"}
        open={activeAccountAsk !== null}
        onOpenChange={(open) => {
          if (!open) {
            const closingId = activeAccountAsk?.id ?? null;
            if (closingId !== null && confirmingAccountAskIdRef.current === closingId) {
              confirmingAccountAskIdRef.current = null;
              return;
            }
            setAskQueue((prev) => prev.slice(1));
          }
        }}
        biller={activeAccountAsk ? resolveProviderFamily(activeAccountAsk.group.provider).label : ""}
        phrase={activeAccountAsk?.phrase ?? "pay_per_use"}
        uses={[{ label: "models for chat, by themselves and as fallbacks", count: activeAccountAsk?.group.entries.length ?? 0 }]}
        confirmLabel="Allow for chat"
        copy={activeAccountAsk?.askingAgain ? { lead: BILLING_ASKING_AGAIN_LEAD } : undefined}
        autoOpened={activeAccountAsk?.autoOpened}
        onConfirm={() => {
          const current = activeAccountAsk;
          confirmingAccountAskIdRef.current = current?.id ?? null;
          setAskQueue((prev) => prev.slice(1));
          if (current) {
            void writeAccount(current.group, true, {
              shown: current.phrase,
              ...(current.profileIds ? { profileIds: current.profileIds } : {}),
            });
          }
        }}
      />
    </section>
  );
});

function GroupView({
  group,
  open,
  accountKind,
  canSetAccount,
  onToggle,
  onFlipAccount,
  writing,
  disabled,
  onFlip,
  onAllow,
  renderGrip,
}: {
  group: ChatModelGroup;
  open: boolean;
  accountKind: ReturnType<typeof accountKindFor>;
  canSetAccount: boolean;
  onToggle: () => void;
  onFlipAccount: (next: boolean) => void;
  writing: string | null;
  disabled: boolean;
  onFlip: (entry: ChatModelEntry, next: boolean) => void;
  onAllow: (entry: ChatModelEntry) => void;
  renderGrip?: (entry: ChatModelEntry) => ReactNode;
}) {
  const panelId = useId();
  const switchId = useId();
  const inRouter = useInRouterContext();
  const label = resolveProviderFamily(group.provider).label;
  const entries = shownEntries(group);
  // An account used only when picked lists nothing unless a model was allowed from it; off in Arc lists nothing.
  const expandable = !group.notUsedInArc && entries.length > 0;
  const expanded = open && expandable;
  const onEntries = entries.filter((entry) => !entry.needsOk);
  const allowed = onEntries.map((entry) => displayModelName(entry.model));
  const hasDefaultOn = onEntries.some((entry) => entry.level === "nothing");
  const held = entries.filter((entry) => entry.needsOk).map((entry) => displayModelName(entry.model));
  const heldLine = held.length > 0 ? ` Needs your OK: ${namesLine(held)}.` : "";
  const summary = group.notUsedInArc
    ? "Not used in Arc"
    : group.keptOut
      ? allowed.length > 0
        ? `Only when picked, ${hasDefaultOn ? "except" : "but allowed by you"}: ${namesLine(allowed)}.${heldLine}`
        : held.length > 0
          ? `Only when picked.${heldLine}`
          : "Only when picked"
      : `${group.onCount} of ${group.entries.length} ${modelsWord(group.entries.length)}${heldLine ? `.${heldLine}` : ""}`;
  const heading = (
    <>
      {expandable ? (
        <ChevronRight
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", expanded && "rotate-90")}
          aria-hidden="true"
        />
      ) : (
        <span className="size-4 shrink-0" aria-hidden="true" />
      )}
      <ProviderLogo providerId={group.provider} name={label} className="size-9 rounded-lg border border-border" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-sm font-medium text-foreground">{label}</span>
          <AccountKindLabel kind={accountKind} />
        </span>
        {/* How it bills sits with the count, so a phone keeps the account's name whole (frame 6, phone). */}
        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-xs text-muted-foreground" data-group-count>
            {summary}
          </span>
          {group.mixedBilling ? (
            <span
              data-billing="mixed"
              title="Models on this connection have different billing settings."
              className={cn(CHIP_BASE, group.canBill ? CHIP_WARN : CHIP_NEUTRAL, "shrink-0")}
            >
              Mixed billing
            </span>
          ) : (
            <BillingChip phrase={group.billing} className="shrink-0" />
          )}
        </span>
      </span>
    </>
  );
  return (
    <div
      role="listitem"
      data-chat-group={group.provider}
      data-account-on={!group.keptOut}
      data-not-used-in-arc={group.notUsedInArc ? "" : undefined}
      className={cn(
        "first:rounded-t-2xl last:rounded-b-2xl",
        MODEL_ROW_DIVIDER,
        group.notUsedInArc && UNAVAILABLE_CONFIG_ROW_CLASSES,
      )}
    >
      <div className="flex items-center gap-2 pr-3">
        {expandable ? (
          <button
            type="button"
            data-group-toggle
            aria-expanded={expanded}
            aria-controls={panelId}
            onClick={onToggle}
            className={cn(
              "flex min-w-0 flex-1 items-center gap-2.5 rounded-2xl py-2.5 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
              MODEL_ROW_HOVER_FILL,
            )}
          >
            {heading}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-2.5 py-2.5 pl-3">{heading}</div>
        )}
        {group.notUsedInArc ? (
          inRouter ? (
            <Link
              to="/admin/accounts"
              data-open-account-link
              className="shrink-0 text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline"
            >
              Open account
            </Link>
          ) : (
            <a
              href="/admin/accounts"
              data-open-account-link
              className="shrink-0 text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline"
            >
              Open account
            </a>
          )
        ) : null}
        {/* The switch's 44 px reach is the label round it. */}
        <label htmlFor={switchId} data-account-switch className="flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center">
          <Switch
            id={switchId}
            checked={!group.keptOut && !group.notUsedInArc}
            disabled={group.notUsedInArc || !canSetAccount || disabled || writing === group.provider}
            onCheckedChange={onFlipAccount}
            aria-label={`Use ${label} for chat by itself`}
            title={
              group.notUsedInArc
                ? "Not used in Arc. Turn on Use in Arc on the Accounts page."
                : canSetAccount
                  ? undefined
                  : `Set ${label} on the Accounts page`
            }
          />
        </label>
      </div>
      {expanded ? (
        <div id={panelId} role="group" aria-label={`${label} models`} className="pb-1.5">
          {entries.map((entry) => (
            <EntryRow
              key={entry.key}
              entry={entry}
              note={entryNote(entry, group.keptOut)}
              busy={writing === entry.key}
              disabled={disabled}
              onFlip={(next) => onFlip(entry, next)}
              onAllow={() => onAllow(entry)}
              grip={renderGrip?.(entry)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** A model's grip: a drag carries it into the default order; a tap, or Enter, opens its one-item menu. */
function OrderGrip({ entry, drag, onAdd, disabled }: { entry: ChatModelEntry; drag: DragIntoOrder; onAdd: () => void; disabled: boolean }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const name = displayModelName(entry.model);
  const dragging = drag.drag?.key === entry.key;
  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild disabled={disabled}>
        <button
          type="button"
          {...drag.gripProps(entry.key, name, () => setMenuOpen(true))}
          aria-label={`Move ${name}, or press for options`}
          title="Drag into the default order, or click for options"
          data-order-grip={entry.key}
          className={cn(
            "flex h-9 w-7 shrink-0 cursor-grab items-center justify-center rounded-lg text-muted-foreground/50 outline-none transition-colors hover:text-muted-foreground focus-visible:ring-2 focus-visible:ring-brand-icon/50 active:cursor-grabbing aria-expanded:text-foreground [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11",
            dragging && "text-foreground",
          )}
        >
          <GripVertical className="size-4" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuItem onSelect={onAdd}>Add to the default order</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function EntryRow({
  entry,
  note,
  busy,
  disabled,
  onFlip,
  onAllow,
  grip,
}: {
  entry: ChatModelEntry;
  note: string | undefined;
  busy: boolean;
  disabled: boolean;
  onFlip: (next: boolean) => void;
  onAllow: () => void;
  grip?: ReactNode;
}) {
  const id = useId();
  const name = displayModelName(entry.model);
  const off = entry.level === "off";
  // An ignored model's note is long: its first words show, and the rest is the tooltip.
  const [shortNote, longNote] = note?.includes(": ") ? [note.split(": ")[0], note] : [note, undefined];
  return (
    <div
      data-chat-model={entry.key}
      className={cn("flex min-h-11 items-center gap-3 py-1 pr-3 transition-colors", grip ? "pl-3" : "pl-[3.25rem]", MODEL_ROW_HOVER_FILL)}
    >
      {grip}
      <label htmlFor={id} className={cn("flex min-w-0 flex-1 cursor-pointer flex-wrap items-baseline gap-x-3", off && "cursor-default")}>
        <span className={cn("truncate text-sm", off ? "text-muted-foreground" : "text-foreground")}>{name}</span>
        <BillingChip phrase={chatModelBilling(entry.model)} className="shrink-0" />
        {shortNote ? (
          <span id={`${id}-note`} title={longNote} className="text-xs text-muted-foreground">
            {shortNote}
          </span>
        ) : null}
        {entry.needsOk ? (
          <span className="flex w-full flex-wrap items-center gap-x-2 text-xs text-muted-foreground" data-needs-ok-reason>
            <NeedsOkBadge />
            <span>{needsOkReason("chat", Boolean(entry.model.allowAccounts?.length))}</span>
          </span>
        ) : null}
      </label>
      {entry.needsOk ? (
        <button
          type="button"
          data-needs-ok-allow
          className="shrink-0 text-xs font-medium text-foreground underline underline-offset-2 hover:no-underline [@media(pointer:coarse)]:min-h-11"
          disabled={busy || disabled}
          onClick={onAllow}
        >
          Allow
        </button>
      ) : null}
      <Switch id={id} checked={entry.on} disabled={off || busy || disabled} onCheckedChange={(next) => onFlip(next)} />
    </div>
  );
}
