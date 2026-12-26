import { useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Check, ChevronDown, ExternalLink, Layers, Plus, TriangleAlert } from "lucide-react";
import {
  CHIP_AGENTIC,
  CHIP_BASE,
  CHIP_NEUTRAL,
  CHIP_WARN,
  OK_TEXT,
  ROW_BASE,
  ROW_CURRENT,
  ROW_HOVER,
  TEXT_11,
  WARN_TEXT,
} from "@/components/chat/model-picker/pickerStyles";
import { Notice, NoticeText } from "@/components/ui/notice";
import { ResponsivePopover } from "@/components/ui/responsive-popover";
import { Switch } from "@/components/ui/switch";
import { DEFAULT_POOL_NAME, type AccountPool } from "@/gateway/accountPools";
import {
  isActivePoolUnreadable,
  type ActivePoolInfo,
  type PoolFallback,
  type ProjectPoolPolicy,
} from "@/gateway/poolContext";
import { cn } from "@/lib/utils";
import {
  buildPoolRows,
  chipPresentation,
  inForceSentence,
  inheritTargetName,
  IN_FORCE_LABEL,
  poolCountWords,
  poolHarnessRefusal,
  sourceLabel,
  type PoolRow,
} from "./pool-chooser-model";

const NO_PICK = (): void => undefined;

/** Where "Manage pools" goes: Admin, Accounts & Pools. */
export const MANAGE_POOLS_PATH = "/admin/accounts";

export type AccountPoolChooserVariant = "popover" | "inline" | "dropdown" | "readonly-link";

export type AccountPoolChooserProps = {
  /**
   * How it is drawn. `popover` is the list for a floating panel (the composer chip's), `inline` the same list on a
   * settings page, `dropdown` a field that opens the list, and `readonly-link` a line that names a pool set elsewhere.
   */
  variant: AccountPoolChooserVariant;
  pools: readonly AccountPool[];
  /** The pool this setting holds itself; null is none, which inherits. */
  value: string | null;
  /** A pick, handed to the caller to write; a `readonly-link` has none. */
  onChange?: (poolId: string | null) => void;
  /** Offer "Inherit", always naming where it lands so clearing is never blind. */
  allowInherit?: boolean;
  /** Custom label and detail for the unset (`null`) option when `allowInherit` is true (e.g. API keys). */
  unsetOption?: { label: string; detail: string; chip?: string };
  /** Custom trigger label when `danglingPoolId` is set and the pool no longer exists. */
  danglingLabel?: string;
  /** What became of the pool `danglingPoolId` names, as the notice in the list says it. */
  danglingFate?: string;
  /** What Inherit lands on now. */
  inheritTarget?: PoolFallback | null;
  /** The pool in force and why, where the setting is a chat's: drives the summary and the "In force" mark. */
  active?: ActivePoolInfo | null;
  /** The chat's project: marks the pools outside what it allows without asking. */
  policy?: ProjectPoolPolicy | null;
  /** A pool id this setting holds that no longer exists. */
  danglingPoolId?: string | null;
  disabled?: boolean;
  /** The name the list and the field are known by to a screen reader ("Account pool for this chat"). */
  label: string;
  /** Adds a "+ Create pool…" row. */
  onCreatePool?: () => void;
  /** Shown under the list (the popover's "Chat settings…" link). */
  footer?: ReactNode;
  /** The switch under the list: whether helpers started from the chat run on its pool too. */
  coversChildren?: { value: boolean; onChange: (next: boolean) => void };
  /** `readonly-link`: where the pool is set. */
  linkTo?: string;
  linkLabel?: string;
  /** Offer pools with Chat switched off as selectable choices (used when placing accounts into pools). */
  includeChatOff?: boolean;
  /** The coding harness the chat runs on: a pool that doesn't allow it is not offered. None on Arc itself. */
  harness?: string | null;
  /** `dropdown`: the field's id, for its label. */
  id?: string;
  /** `dropdown`: `data-*` marks for the field, for the page's own tests and specs. */
  triggerData?: Record<`data-${string}`, string | true>;
  className?: string;
};

function Chip({
  tone,
  children,
  testId,
  shrinks = false,
}: {
  tone: "neutral" | "ok" | "warn";
  children: ReactNode;
  testId?: string;
  /** Give way and cut the words when the row is too narrow, in place of running out of it. */
  shrinks?: boolean;
}) {
  return (
    <span
      data-pool-chip={testId}
      className={cn(
        CHIP_BASE,
        tone === "ok" ? CHIP_AGENTIC : tone === "warn" ? CHIP_WARN : CHIP_NEUTRAL,
        shrinks && "min-w-0 shrink",
      )}
    >
      {/* A line as tall as the text's descenders: the chip's own `leading-none` would clip them once it cuts. */}
      {shrinks ? <span className="truncate leading-4">{children}</span> : children}
    </span>
  );
}

/** The summary: what is in force, and why, and whether it is outside the project. */
function ActiveSummary({
  active,
  policy,
  outsideProject,
  pool,
  manage,
}: {
  active: ActivePoolInfo;
  policy: ProjectPoolPolicy | null | undefined;
  outsideProject: boolean;
  pool: AccountPool | undefined;
  manage: boolean;
}) {
  const unreadable = isActivePoolUnreadable(active);
  const presented = unreadable ? chipPresentation(active) : null;
  const source = sourceLabel(active.source);
  const projectNamed = active.source === "project" && policy?.projectName ? ` · ${policy.projectName}` : "";
  return (
    <div data-pool-summary className="flex min-w-0 items-start justify-between gap-3 px-3 py-2.5">
      <div className="min-w-0">
        <p className={cn(TEXT_11, "text-muted-foreground")}>Account pool in force</p>
        <p className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5">
          <span data-pool-summary-name className="truncate text-sm font-medium text-foreground">
            {presented ? presented.name : active.name}
          </span>
          {presented ? (
            presented.tag ? (
              <Chip tone="warn" testId="source">
                {presented.tag}
              </Chip>
            ) : null
          ) : (
            <Chip tone="neutral" testId="source">
              {source}
              {projectNamed}
            </Chip>
          )}
        </p>
        {!unreadable && pool ? (
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {poolCountWords(pool)}
            {outsideProject ? " · Outside this project's allowed pools" : ""}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        {!unreadable && outsideProject ? <Chip tone="warn" testId="outside-project">Outside project</Chip> : null}
        {manage ? (
          <Link
            to={MANAGE_POOLS_PATH}
            className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            Manage pools
            <ExternalLink className="h-3 w-3" aria-hidden />
          </Link>
        ) : null}
      </div>
    </div>
  );
}

const OPTION_CLASS = cn(
  ROW_BASE,
  // Two lines (name, detail): the row grows past the 32px floor and a finger gets 44px.
  "items-start py-2 [@media(pointer:coarse)]:min-h-11",
);

function OptionRow({
  selected,
  disabled,
  dim,
  onPick,
  tabbable,
  testId,
  children,
}: {
  selected: boolean;
  disabled?: boolean;
  /** Not offered, so it reads muted. */
  dim?: boolean;
  onPick: () => void;
  tabbable: boolean;
  testId: string;
  children: ReactNode;
}) {
  const blocked = Boolean(disabled || dim);
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      aria-disabled={blocked ? true : undefined}
      tabIndex={tabbable ? 0 : -1}
      data-pool-option={testId}
      data-selected={selected ? "true" : undefined}
      className={cn(
        OPTION_CLASS,
        !blocked && ROW_HOVER,
        selected && ROW_CURRENT,
        blocked && "cursor-not-allowed opacity-60",
      )}
      onClick={() => {
        if (!blocked) onPick();
      }}
    >
      <span aria-hidden className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
        {selected ? <Check className={cn("h-4 w-4", OK_TEXT)} /> : null}
      </span>
      <span className="min-w-0 flex-1">{children}</span>
    </button>
  );
}

function RowText({ name, chips, detail, detailWarn }: { name: string; chips?: ReactNode; detail: string; detailWarn?: boolean }) {
  return (
    <>
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <span className="truncate text-sm font-medium text-foreground">{name}</span>
        {chips}
      </span>
      <span className={cn("mt-0.5 block text-xs leading-[1.45] text-muted-foreground tabular-nums", detailWarn && WARN_TEXT)}>
        {detail}
      </span>
    </>
  );
}

/** Arrow keys, Home and End move between the offered rows; Enter or Space on a row picks it. */
function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
  const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!keys.includes(event.key)) return;
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]'));
  if (rows.length === 0) return;
  const at = rows.findIndex((row) => row === document.activeElement);
  let next = at;
  if (event.key === "ArrowDown") next = at < 0 ? 0 : Math.min(rows.length - 1, at + 1);
  else if (event.key === "ArrowUp") next = at < 0 ? rows.length - 1 : Math.max(0, at - 1);
  else if (event.key === "Home") next = 0;
  else next = rows.length - 1;
  event.preventDefault();
  rows[next]?.focus();
}

function PoolList({
  rows,
  value,
  allowInherit,
  unsetOption,
  inheritTarget,
  disabled,
  onChange,
  onCreatePool,
  onlyDefault,
  inheritRefusal,
  includeChatOff,
  label,
}: {
  rows: PoolRow[];
  value: string | null;
  allowInherit: boolean;
  unsetOption?: { label: string; detail: string; chip?: string };
  inheritTarget: PoolFallback | null | undefined;
  disabled: boolean;
  onChange: (poolId: string | null) => void;
  onCreatePool?: () => void;
  /** The Default Pool is the only one on offer. */
  onlyDefault: boolean;
  /** Why the chat could not run on what Inherit lands on; null when it can. */
  inheritRefusal: string | null;
  /** Allow selecting pools whose Chat capability is off. */
  includeChatOff: boolean;
  label: string;
}) {
  // One row is the tab stop (the chosen one, else the first), the arrows move within the list.
  const chosenId = value === null ? (allowInherit ? "__inherit__" : null) : value;
  const tabStop = chosenId ?? rows[0]?.id ?? null;
  return (
    <div className="px-1.5 py-1">
      <div role="listbox" aria-label={label} data-pool-list className="flex flex-col gap-px" onKeyDown={moveFocus}>
        {allowInherit ? (
          <OptionRow
            selected={value === null}
            disabled={disabled}
            dim={!unsetOption && inheritRefusal !== null && value !== null}
            tabbable={tabStop === "__inherit__"}
            testId="inherit"
            onPick={() => onChange(null)}
          >
            {unsetOption ? (
              <RowText
                name={unsetOption.label}
                chips={unsetOption.chip ? <Chip tone="neutral">{unsetOption.chip}</Chip> : null}
                detail={unsetOption.detail}
              />
            ) : (
              <RowText
                name="Inherit"
                chips={<Chip tone="neutral">{inheritTargetName(inheritTarget)}</Chip>}
                detail={
                  inheritRefusal
                    ? `${inheritTargetName(inheritTarget)} · ${inheritRefusal}`
                    : `Set no pool here · ${inheritTargetName(inheritTarget)}`
                }
                detailWarn={inheritRefusal !== null}
              />
            )}
          </OptionRow>
        ) : null}
        {rows.map((row) => (
          <OptionRow
            key={row.id}
            selected={value === row.id}
            disabled={disabled}
            dim={(row.chatOff && !includeChatOff) || row.harnessRefusal !== null}
            tabbable={tabStop === row.id}
            testId={row.id}
            onPick={() => onChange(row.id)}
          >
            <RowText
              name={row.name}
              // The row's own line says "Outside project"; the amber badge is the summary's, for the pool in force.
              chips={row.inForce ? <Chip tone="ok" testId="in-force">{IN_FORCE_LABEL}</Chip> : null}
              detail={row.detail}
              detailWarn={(row.chatOff && !includeChatOff) || row.harnessRefusal !== null || row.empty}
            />
          </OptionRow>
        ))}
      </div>
      {onlyDefault ? (
        <p data-pool-only-default className="px-2 pb-1 pt-2 text-xs leading-[1.45] text-muted-foreground">
          Only the Default Pool is available for chat. Another pool is offered here once it has Chat switched on, in{" "}
          <Link to={MANAGE_POOLS_PATH} className="font-medium text-foreground underline underline-offset-2">
            Accounts &amp; Pools
          </Link>
          .
        </p>
      ) : null}
      {onCreatePool ? (
        <button
          type="button"
          disabled={disabled}
          data-pool-create
          onClick={onCreatePool}
          className={cn(ROW_BASE, ROW_HOVER, "mt-px items-center font-medium text-foreground [@media(pointer:coarse)]:min-h-11")}
        >
          <span aria-hidden className="flex h-4 w-4 shrink-0 items-center justify-center">
            <Plus className="h-3.5 w-3.5" />
          </span>
          Create pool…
        </button>
      ) : null}
    </div>
  );
}

function DanglingNotice({ poolId, fate = "was deleted" }: { poolId: string; fate?: string }) {
  return (
    <Notice role="alert" tone="warning" accent compact data-pool-dangling className="mx-3 my-2">
      <TriangleAlert aria-hidden />
      <NoticeText>
        The pool set here ({poolId}) {fate}, so nothing runs on it. Choose another pool
        {" "}to carry on.
      </NoticeText>
    </Notice>
  );
}

function UnreadableNotice({ active }: { active: ActivePoolInfo }) {
  return (
    <Notice role="alert" tone="warning" accent compact data-pool-unreadable className="mx-3 my-2">
      <TriangleAlert aria-hidden />
      <NoticeText>{`${inForceSentence(active)} You can't change the pool until then.`}</NoticeText>
    </Notice>
  );
}

function CoversChildrenRow({
  poolName,
  value,
  onChange,
  disabled,
}: {
  poolName: string;
  value: boolean;
  onChange: (next: boolean) => void;
  disabled: boolean;
}) {
  const titleId = useId();
  return (
    <div data-pool-covers-children className="flex items-center justify-between gap-4 px-3 py-3">
      <div className="min-w-0">
        <p id={titleId} className="text-sm font-medium text-foreground">
          Helpers inherit this pool
        </p>
        <p className="mt-0.5 text-xs leading-[1.45] text-muted-foreground">
          Subagents and delegated chats started here run on {poolName} too.
        </p>
      </div>
      <Switch checked={value} onCheckedChange={onChange} disabled={disabled} aria-labelledby={titleId} />
    </div>
  );
}

/**
 * The one account pool chooser: the same list, the same words and the same marks wherever a pool is picked (the chat
 * chip's popover, Chat settings, an agent's Models, a project's Advanced, Admin > Harnesses). It holds no state of its
 * own about who pays: the pools and the pool in force come from the runtime (`pools.list`, `routing.test`), a pick is
 * handed to the caller, and the caller writes it, asking first when the pick is outside the project's allowed pools
 * (`CrossPayerPoolDialog`).
 */
export function AccountPoolChooser(props: AccountPoolChooserProps) {
  const {
    variant,
    pools,
    value,
    onChange = NO_PICK,
    allowInherit = false,
    unsetOption,
    danglingLabel,
    danglingFate,
    inheritTarget,
    active,
    policy,
    danglingPoolId,
    disabled = false,
    label,
    onCreatePool,
    footer,
    coversChildren,
    linkTo,
    linkLabel,
    includeChatOff = false,
    harness,
    id,
    triggerData,
    className,
  } = props;
  const unreadable = isActivePoolUnreadable(active);
  // A pool with Chat off is not offered for chat settings, unless this setting holds it or runs on it (see `buildPoolRows`).
  const rows = buildPoolRows({
    pools,
    inForceId: unreadable ? null : (active?.id ?? null),
    policy,
    keepIds: [value, unreadable ? null : active?.id, danglingPoolId],
    includeChatOff,
    harness,
  });
  // Nothing but the Default Pool to choose: say so, so a short list is not mistaken for a broken one.
  // Not where a pool is left out for the chat's harness: the words are about Chat being off.
  const onlyDefault =
    !unreadable &&
    rows.length === 1 &&
    rows[0].isDefault &&
    !pools.some((pool) => poolHarnessRefusal(pool, harness) !== null);
  // Inherit lands on a pool that cannot run chat: it is not offered either (it still names the pool, for a setting on it).
  const inheritPool = inheritTarget ? pools.find((pool) => pool.id === inheritTarget.id) : undefined;
  // Where the words name two pools, the one with Chat off is named: "it" would mean both.
  const inheritChatOff = inheritPool?.disabledKinds?.chat === true;
  const inheritRefusal = inheritChatOff
    ? `Chat is off in ${inheritPool.name === inheritTarget?.name ? "it" : inheritPool.name}`
    : poolHarnessRefusal(inheritPool, harness);
  const activePool = active ? pools.find((pool) => pool.id === active.id) : undefined;
  const activeOutside = active ? (rows.find((row) => row.id === active.id)?.outsideProject ?? false) : false;
  const dangling = unreadable ? null : (danglingPoolId ?? (active && !active.exists ? active.id : null));
  const statusNotice =
    unreadable && active ? <UnreadableNotice active={active} /> : dangling ? <DanglingNotice poolId={dangling} fate={danglingFate} /> : null;

  if (variant === "readonly-link") {
    const pool = pools.find((entry) => entry.id === value);
    return (
      <div data-pool-readonly className={cn("flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-1", className)}>
        <span className="flex min-w-0 items-center gap-2 text-sm text-foreground">
          <Layers className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate font-medium" data-pool-readonly-name>
            {pool?.name ?? value ?? DEFAULT_POOL_NAME}
          </span>
          {pool ? <Chip tone="neutral">{poolCountWords(pool)}</Chip> : null}
        </span>
        {linkTo ? (
          <Link to={linkTo} className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
            {linkLabel ?? "Set where it runs"}
            <ExternalLink className="h-3 w-3" aria-hidden />
          </Link>
        ) : null}
      </div>
    );
  }

  const listDisabled = disabled || unreadable;
  const list = (
    <PoolList
      rows={rows}
      value={value}
      allowInherit={allowInherit}
      unsetOption={unsetOption}
      inheritTarget={inheritTarget}
      disabled={listDisabled}
      onChange={onChange}
      onCreatePool={onCreatePool}
      onlyDefault={onlyDefault}
      inheritRefusal={inheritRefusal}
      includeChatOff={includeChatOff}
      label={label}
    />
  );

  if (variant === "dropdown") {
    return (
      <DropdownChooser
        id={id}
        triggerData={triggerData}
        label={label}
        disabled={disabled}
        className={className}
        rows={rows}
        value={value}
        allowInherit={allowInherit}
        unsetOption={unsetOption}
        danglingLabel={danglingLabel}
        inheritTarget={inheritTarget}
        dangling={dangling}
        list={(close) => (
          <PoolList
            rows={rows}
            value={value}
            allowInherit={allowInherit}
            unsetOption={unsetOption}
            inheritTarget={inheritTarget}
            disabled={listDisabled}
            onChange={(next) => {
              close();
              onChange(next);
            }}
            onCreatePool={
              onCreatePool
                ? () => {
                    close();
                    onCreatePool();
                  }
                : undefined
            }
            onlyDefault={onlyDefault}
            inheritRefusal={inheritRefusal}
            includeChatOff={includeChatOff}
            label={label}
          />
        )}
        dangleNotice={dangling ? <DanglingNotice poolId={dangling} fate={danglingFate} /> : null}
        footer={footer}
      />
    );
  }

  const inline = variant === "inline";
  const popover = variant === "popover";
  return (
    <div
      data-pool-chooser={variant}
      className={cn("min-w-0", popover && "flex min-h-0 flex-1 flex-col", className)}
    >
      {active ? (
        <div className={popover ? "shrink-0" : undefined}>
          <ActiveSummary active={active} policy={policy} outsideProject={activeOutside} pool={activePool} manage={inline} />
          <div aria-hidden className="mx-3 h-px bg-border" />
        </div>
      ) : null}
      {popover ? (
        <div data-pool-scroll className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {statusNotice}
          {list}
        </div>
      ) : (
        <>
          {statusNotice}
          {list}
        </>
      )}
      {coversChildren ? (
        <div className={popover ? "shrink-0" : undefined}>
          <div aria-hidden className="mx-3 h-px bg-border" />
          <CoversChildrenRow
            poolName={active?.name ?? pools.find((pool) => pool.id === value)?.name ?? DEFAULT_POOL_NAME}
            value={coversChildren.value}
            onChange={coversChildren.onChange}
            disabled={disabled || unreadable || value === null}
          />
        </div>
      ) : null}
      {footer ? (
        <div className={popover ? "shrink-0" : undefined}>
          <div aria-hidden className="mx-3 h-px bg-border" />
          <div className="flex items-center justify-between gap-3 px-3 py-2 text-xs text-muted-foreground">{footer}</div>
        </div>
      ) : null}
    </div>
  );
}

/** The field that opens the list (an agent's Models, a project's Advanced, Admin > Harnesses). */
function DropdownChooser({
  id,
  triggerData,
  label,
  disabled,
  className,
  rows,
  value,
  allowInherit,
  unsetOption,
  danglingLabel,
  inheritTarget,
  dangling,
  list,
  dangleNotice,
  footer,
}: {
  id?: string;
  triggerData?: Record<`data-${string}`, string | true>;
  label: string;
  disabled: boolean;
  className?: string;
  rows: PoolRow[];
  value: string | null;
  allowInherit: boolean;
  unsetOption?: { label: string; detail: string; chip?: string };
  danglingLabel?: string;
  inheritTarget: PoolFallback | null | undefined;
  dangling: string | null;
  list: (close: () => void) => ReactNode;
  dangleNotice: ReactNode;
  footer?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const row = value === null ? undefined : rows.find((entry) => entry.id === value);
  const shownName =
    value === null
      ? allowInherit
        ? (unsetOption?.label ?? "Inherit")
        : "Choose a pool…"
      : (row?.name ?? (dangling ? (danglingLabel ?? "Choose a pool…") : value));
  const chip =
    value === null && allowInherit
      ? unsetOption
        ? (unsetOption.chip ?? null)
        : inheritTargetName(inheritTarget)
      : row
        ? row.chatOff
          ? "Chat off"
          : row.readyCount !== undefined
            ? `${row.readyCount} ready`
            : null
        : null;
  // "Inherit" says little without where it lands, and that name can be long: the name gives way, "Inherit" stays whole.
  const namesInheritTarget = value === null && allowInherit && !unsetOption;
  return (
    <ResponsivePopover
      open={open}
      onOpenChange={setOpen}
      title={label}
      titleHidden
      popover={{
        align: "start",
        side: "bottom",
        sideOffset: 6,
        collisionPadding: 12,
        "aria-label": label,
        // Cap to the room Radix leaves on the chosen side so long pool lists scroll inside any viewport.
        className: "flex max-h-[min(24rem,var(--radix-popover-content-available-height,calc(100dvh-24px)))] w-[min(22rem,calc(100vw-24px))] flex-col overflow-hidden rounded-[14px] p-0",
      }}
      trigger={
        <button
          id={id}
          type="button"
          disabled={disabled}
          aria-label={`${label}: ${shownName}`}
          title={chip ? `${shownName} · ${chip}` : shownName}
          aria-haspopup="listbox"
          data-pool-dropdown
          {...triggerData}
          className={cn(
            "group flex h-9 w-full min-w-0 max-w-sm items-center gap-2 rounded-[10px] bg-card px-3 text-left text-sm text-foreground shadow-[inset_0_0_0_1px_hsl(var(--input))] transition-colors hover:bg-accent aria-expanded:bg-accent disabled:cursor-not-allowed disabled:opacity-50 [@media(pointer:coarse)]:h-11",
            dangling && "shadow-[inset_0_0_0_1px_hsl(var(--tone-warning))]",
            className,
          )}
        >
          <Layers className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className={cn(namesInheritTarget ? "shrink-0" : "min-w-0 truncate", dangling && WARN_TEXT)}>
            {shownName}
          </span>
          {chip ? (
            <Chip
              tone="neutral"
              shrinks={namesInheritTarget}
              testId={namesInheritTarget ? "inherit-target" : undefined}
            >
              {chip}
            </Chip>
          ) : null}
          <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        </button>
      }
    >
      {() => (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <div data-pool-scroll className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            {dangleNotice}
            {list(() => setOpen(false))}
          </div>
          {footer ? (
            <div className="flex shrink-0 items-center justify-between gap-3 border-t border-border px-3 py-2 text-xs text-muted-foreground">
              {footer}
            </div>
          ) : null}
        </div>
      )}
    </ResponsivePopover>
  );
}
