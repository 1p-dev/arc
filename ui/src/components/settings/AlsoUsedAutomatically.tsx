import { useId, useMemo, useState } from "react";
import { ChevronRight } from "lucide-react";
import { AccountKindLabel } from "@/components/AccountKindLabel";
import { MODEL_ROW_DIVIDER, MODEL_ROW_HOVER_FILL } from "@/components/model-row-surface";
import { collapseProviderRows, displayModelName, providerRow, resolveProviderFamily } from "@/components/modelProviders";
import { ProviderLogo } from "@/components/ProviderLogo";
import { BillingChip } from "@/components/routing-list/BillingChip";
import { BillingConfirmDialog } from "@/components/routing-list/BillingConfirmDialog";
import { Switch } from "@/components/ui/switch";
import type { BillingPhrase } from "@/lib/billingPhrase";
import {
  chatModelGroups,
  switchAsks,
  switchWrite,
  type ChatModelEntry,
  type ChatModelGroup,
  type ChatModelRow,
  type ChatModelSwitch,
  type ChatSwitches,
} from "@/lib/chatModelSwitches";
import { availabilityPresentation } from "@/lib/modelAvailability";
import { accountKindFor } from "@/lib/providerAccountKind";
import { cn } from "@/lib/utils";
import type { ProviderMeta } from "@/monitors/hooks";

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
  onSetSwitch: (modelKey: string, value: ChatModelSwitch) => Promise<boolean>;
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
  if (entry.level === "blocked") return "Switched off by you";
  if (entry.level === "allowed" && keptOut) return "Allowed by you";
  if (entry.level === "off") {
    const chip = availabilityPresentation(entry.model.availability, Date.now())?.chip;
    return chip ? `${chip.text}: ${chip.title}` : "Ignored: you ignored this model, so it serves nothing until you take that back.";
  }
  return undefined;
}

/**
 * "Also used automatically" on Agent Models' Default tab (the routing
 * experience, section 05; frame 6 of the mockups): what Auto, a pick by need
 * and a fallback may choose besides the default order. Every chat model,
 * grouped by its provider's accounts, each with its one switch. An account
 * kept out for chat is listed last, with the models allowed from it. It
 * replaces the old Not routable list, so a model is in one place: here, or in
 * the default order above.
 */
export function AlsoUsedAutomatically({
  models,
  accounts,
  defaultOrderKeys,
  switches,
  ignored,
  onSetSwitch,
  disabled = false,
}: AlsoUsedAutomaticallyProps) {
  const headingId = useId();
  const groups = useMemo(
    () => chatModelGroups(models, { accounts, switches, exclude: defaultOrderKeys, ignored }),
    [models, accounts, switches, defaultOrderKeys, ignored],
  );
  const providerRows = useMemo(() => collapseProviderRows(accounts as ProviderMeta[]), [accounts]);
  // A group the operator opened or closed; the first one is open until they choose.
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [writing, setWriting] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ entry: ChatModelEntry; group: ChatModelGroup } | null>(null);

  const total = groups.reduce((sum, group) => sum + group.entries.length, 0);
  const on = groups.reduce((sum, group) => sum + group.onCount, 0);

  const write = async (key: string, value: ChatModelSwitch) => {
    setWriting(key);
    try {
      await onSetSwitch(key, value);
    } finally {
      setWriting(null);
    }
  };

  const flip = (entry: ChatModelEntry, group: ChatModelGroup, next: boolean) => {
    const value = switchWrite(entry.level, next, group.keptOut);
    if (value === undefined) return;
    if (switchAsks(value, entry.model.billing)) {
      setAsking({ entry, group });
      return;
    }
    void write(entry.key, value);
  };

  return (
    <section aria-labelledby={headingId} data-also-automatic className="space-y-2">
      <div className="min-w-0">
        <h3 className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold text-foreground">
          <span id={headingId}>Also used automatically</span>
          <span className="text-xs font-normal tabular-nums text-muted-foreground" data-also-count>
            {on} of {total} {modelsWord(total)}
          </span>
        </h3>
        <p className="text-xs text-muted-foreground">
          What Auto, a pick by need and a fallback may choose. Every model of an account used automatically for chat;
          switch one off to keep it for when you pick it.
        </p>
      </div>
      {groups.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-muted-foreground/40 px-4 py-6 text-center text-sm text-muted-foreground">
          Every connected model is in the default order.
        </p>
      ) : (
        <div role="list" aria-labelledby={headingId} className="rounded-2xl bg-card shadow-surface">
          {groups.map((group, index) => {
            const open = toggled.get(group.provider) ?? index === 0;
            return (
              <GroupView
                key={group.provider}
                group={group}
                open={open}
                accountKind={accountKindFor(providerRow(providerRows, group.provider))}
                onToggle={() => setToggled((prev) => new Map(prev).set(group.provider, !open))}
                writing={writing}
                disabled={disabled}
                onFlip={(entry, next) => flip(entry, group, next)}
              />
            );
          })}
        </div>
      )}
      <BillingConfirmDialog
        open={asking !== null}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
        biller={asking ? resolveProviderFamily(asking.group.provider).label : ""}
        phrase={asking?.entry.model.billing === "plan_extra" ? "plan_extra" : "per_use"}
        uses={[{ label: asking ? `${displayModelName(asking.entry.model)} for chat, by itself and as a fallback` : "" }]}
        confirmLabel="Allow for chat"
        onConfirm={() => {
          const pending = asking;
          setAsking(null);
          if (pending) void write(pending.entry.key, "always");
        }}
      />
    </section>
  );
}

function GroupView({
  group,
  open,
  accountKind,
  onToggle,
  writing,
  disabled,
  onFlip,
}: {
  group: ChatModelGroup;
  open: boolean;
  accountKind: ReturnType<typeof accountKindFor>;
  onToggle: () => void;
  writing: string | null;
  disabled: boolean;
  onFlip: (entry: ChatModelEntry, next: boolean) => void;
}) {
  const panelId = useId();
  const label = resolveProviderFamily(group.provider).label;
  const count = group.entries.length;
  const allowed = group.entries.filter((entry) => entry.on).map((entry) => displayModelName(entry.model));
  const summary = group.keptOut
    ? `${group.onCount} of ${count} ${modelsWord(count)}${allowed.length > 0 ? `, allowed by you: ${namesLine(allowed)}.` : ""}`
    : `${group.onCount} of ${count} ${modelsWord(count)}`;
  return (
    <div role="listitem" data-chat-group={group.provider} className={cn("first:rounded-t-2xl last:rounded-b-2xl", MODEL_ROW_DIVIDER)}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={onToggle}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-2xl px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          MODEL_ROW_HOVER_FILL,
        )}
      >
        <ChevronRight
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none", open && "rotate-90")}
          aria-hidden="true"
        />
        <ProviderLogo providerId={group.provider} name={label} className="size-9 rounded-lg border border-border" />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-medium text-foreground">{label}</span>
            <AccountKindLabel kind={accountKind} />
          </span>
          <span className="block text-xs text-muted-foreground" data-group-count>
            {summary}
          </span>
          {group.keptOut ? (
            <span className="block text-xs text-muted-foreground">Its account is used for chat only when you pick it.</span>
          ) : null}
        </span>
        <BillingChip phrase={group.billing as BillingPhrase | undefined} className="shrink-0" />
      </button>
      {open ? (
        <div id={panelId} role="group" aria-label={`${label} models`} className="pb-1.5">
          {group.entries.map((entry) => (
            <EntryRow
              key={entry.key}
              entry={entry}
              note={entryNote(entry, group.keptOut)}
              busy={writing === entry.key}
              disabled={disabled}
              onFlip={(next) => onFlip(entry, next)}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function EntryRow({
  entry,
  note,
  busy,
  disabled,
  onFlip,
}: {
  entry: ChatModelEntry;
  note: string | undefined;
  busy: boolean;
  disabled: boolean;
  onFlip: (next: boolean) => void;
}) {
  const id = useId();
  const name = displayModelName(entry.model);
  const off = entry.level === "off";
  // An ignored model's note is long: its first words show, and the rest is the tooltip.
  const [shortNote, longNote] = note?.includes(": ") ? [note.split(": ")[0], note] : [note, undefined];
  return (
    <div
      data-chat-model={entry.key}
      className="flex min-h-11 items-center gap-3 rounded-lg py-1 pl-[3.25rem] pr-3 transition-colors hover:bg-muted/50"
    >
      <label htmlFor={id} className={cn("flex min-w-0 flex-1 cursor-pointer flex-wrap items-baseline gap-x-3", off && "cursor-default")}>
        <span className={cn("truncate text-sm", off ? "text-muted-foreground" : "text-foreground")}>{name}</span>
        {shortNote ? (
          <span id={`${id}-note`} title={longNote} className="text-xs text-muted-foreground">
            {shortNote}
          </span>
        ) : null}
      </label>
      <Switch
        id={id}
        checked={entry.on}
        disabled={off || busy || disabled}
        onCheckedChange={(next) => onFlip(next)}
      />
    </div>
  );
}
