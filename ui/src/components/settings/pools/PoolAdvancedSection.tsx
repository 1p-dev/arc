import { useRef, useState, type ReactNode } from "react";
import { Link, useInRouterContext } from "react-router-dom";
import { AlertTriangle, ChevronDown, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Notice, NoticeText, NoticeTitle } from "@/components/ui/notice";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import type {
  AccountPool,
  AccountPoolPlacement,
  AccountPoolStrategy,
} from "@/gateway/accountPools";
import type { RoutingProfile } from "@/gateway/routingProfiles";
import { summarizePoolPlacement, summarizePoolStrategy } from "@/lib/accountPoolDisplay";
import {
  isPoolDeleteRefusal,
  poolDeleteRefusalHeadline,
  type PoolDeleteRefusal,
} from "@/lib/pool-delete-refusal";
import { ROUTING_KINDS, ROUTING_KIND_LABELS, type RoutingKind } from "@/lib/provider-kinds";
import { cn } from "@/lib/utils";
import type { ApiKeyRecord } from "@/pages/api-keys/key-format";
import { PoolDeleteRefusalList } from "./PoolDeleteRefusalContent";

export type PoolAdvancedPatch = {
  name?: string;
  strategy?: AccountPoolStrategy;
  placement?: AccountPoolPlacement | null;
  disabledKinds?: Partial<Record<RoutingKind, true>>;
};

function formatNameList(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * One collapsed Advanced line folding pool rename (non-default), routing strategy,
 * account placement, the 13 capability switches, and delete (non-default).
 *
 * Replaces the Pool Settings pop-up without dropping any setting. Flat on the page
 * with zero nested cards or bordered capability tiles.
 */
export function PoolAdvancedSection({
  pool,
  multiPool,
  profiles,
  boundKeys,
  boundKeyCount,
  busy = false,
  defaultOpen = false,
  sharedProjectsLine,
  onSavePatch,
  onPrepareDeletePool,
  onDeletePool,
  onSelectProject,
  onOpenAccount,
}: {
  pool: AccountPool;
  multiPool: boolean;
  profiles: readonly Pick<RoutingProfile, "id" | "label">[];
  boundKeys: readonly ApiKeyRecord[];
  boundKeyCount?: number;
  busy?: boolean;
  defaultOpen?: boolean;
  /** Names the projects sharing the pool, above the settings: they save on a click. */
  sharedProjectsLine?: ReactNode;
  onSavePatch: (patch: PoolAdvancedPatch) => Promise<void> | void;
  onPrepareDeletePool?: (poolId: string) => Promise<boolean> | boolean;
  onDeletePool?: (poolId: string) => Promise<PoolDeleteRefusal | void> | PoolDeleteRefusal | void;
  onSelectProject?: (projectId: string) => void;
  onOpenAccount?: (accountId: string) => void;
}) {
  const inRouter = useInRouterContext();
  const [open, setOpen] = useState(defaultOpen);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [preparingDelete, setPreparingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteRefusal, setDeleteRefusal] = useState<PoolDeleteRefusal | null>(null);
  const [nameDraft, setNameDraft] = useState(pool.name);
  const [seededPoolId, setSeededPoolId] = useState(pool.id);
  const [seededPoolKey, setSeededPoolKey] = useState(`${pool.id}:${pool.name}`);
  const poolIdRef = useRef(pool.id);
  poolIdRef.current = pool.id;
  const prepareGenRef = useRef(0);

  if (seededPoolId !== pool.id) {
    setSeededPoolId(pool.id);
    setConfirmDelete(false);
    setPreparingDelete(false);
    setDeleting(false);
    setDeleteRefusal(null);
  }
  if (seededPoolKey !== `${pool.id}:${pool.name}`) {
    setSeededPoolKey(`${pool.id}:${pool.name}`);
    setNameDraft(pool.name);
  }

  const disabledKinds = pool.disabledKinds ?? {};
  const effectiveDisabledKindsRef = useRef<Partial<Record<RoutingKind, true>>>(disabledKinds);
  effectiveDisabledKindsRef.current = disabledKinds;
  const disabledCount = (Object.keys(disabledKinds) as RoutingKind[]).filter(
    (k) => disabledKinds[k],
  ).length;

  // In Default Pool only mode, hide Advanced unless something is customised so a
  // fresh single-pool page stays quiet and free of pool jargon.
  const hasCustomAdvanced =
    pool.strategy.kind !== "inherit" || Boolean(pool.placement) || disabledCount > 0;
  if (!multiPool && !hasCustomAdvanced) return null;

  const summaryParts: string[] = [];
  if (pool.strategy.kind !== "inherit")
    summaryParts.push(summarizePoolStrategy(pool.strategy, profiles));
  if (pool.placement) summaryParts.push(summarizePoolPlacement(pool.placement));
  if (disabledCount > 0)
    summaryParts.push(
      `${disabledCount} ${disabledCount === 1 ? "capability" : "capabilities"} off`,
    );
  const summaryText =
    summaryParts.length > 0 ? summaryParts.join(" · ") : "Placement, routing, capabilities";

  const strategyKind = pool.strategy.kind;
  const profileId =
    pool.strategy.kind === "profile" ? pool.strategy.profileId : (profiles[0]?.id ?? "");
  const placementValue = pool.placement ?? "inherit";
  const effectiveBoundKeyCount = Math.max(
    boundKeyCount ?? 0,
    pool.apiKeyCount ?? 0,
    boundKeys.length,
  );
  const boundKeyNames = boundKeys.map((k) => k.name);
  const currentAccountCount = Math.max(pool.accountCount, pool.accountOrder.length);

  const openDeleteConfirm = () => {
    if (busy || preparingDelete) return;
    setDeleteRefusal(null);
    if (!onPrepareDeletePool) {
      setConfirmDelete(true);
      return;
    }
    const targetPoolId = pool.id;
    const gen = ++prepareGenRef.current;
    setPreparingDelete(true);
    void Promise.resolve(onPrepareDeletePool(targetPoolId))
      .then((ready) => {
        if (prepareGenRef.current !== gen || poolIdRef.current !== targetPoolId) return;
        setPreparingDelete(false);
        if (ready) setConfirmDelete(true);
      })
      .catch(() => {
        if (prepareGenRef.current !== gen || poolIdRef.current !== targetPoolId) return;
        setPreparingDelete(false);
      });
  };

  const handleConfirmDelete = async () => {
    if (!onDeletePool || deleting) return;
    setDeleting(true);
    try {
      const result = await onDeletePool(pool.id);
      if (isPoolDeleteRefusal(result)) {
        setDeleteRefusal(result);
        return;
      }
      setConfirmDelete(false);
      setDeleteRefusal(null);
    } finally {
      setDeleting(false);
    }
  };

  const nameToSave = nameDraft.trim().length > 0 && nameDraft.trim() !== pool.name;
  const commitName = () => {
    const trimmed = nameDraft.trim();
    if (!trimmed || trimmed === pool.name || pool.isDefault || busy) {
      setNameDraft(pool.name);
      return;
    }
    void onSavePatch({ name: trimmed });
  };

  const handleStrategyChange = (nextKind: "inherit" | "profile" | "auto") => {
    if (busy) return;
    if (nextKind === "profile") {
      const chosen = profileId || profiles[0]?.id;
      if (!chosen) {
        toast.error("Create a routing profile first, or choose Follow default routing.");
        return;
      }
      void onSavePatch({ strategy: { kind: "profile", profileId: chosen } });
    } else if (nextKind === "auto") {
      void onSavePatch({ strategy: { kind: "auto" } });
    } else {
      void onSavePatch({ strategy: { kind: "inherit" } });
    }
  };

  const toggleKind = (kind: RoutingKind, enabled: boolean) => {
    if (busy) return;
    const next: Partial<Record<RoutingKind, true>> = { ...effectiveDisabledKindsRef.current };
    if (enabled) delete next[kind];
    else next[kind] = true;
    effectiveDisabledKindsRef.current = next;
    void onSavePatch({ disabledKinds: next });
  };

  return (
    <>
      <section
        aria-labelledby="pool-advanced-heading"
        className="border-t border-border pt-4"
        data-pool-advanced={pool.id}
      >
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              aria-expanded={open}
              data-pool-advanced-trigger
              className="flex w-full items-center justify-between gap-3 rounded-lg py-1 text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
            >
              <h3 id="pool-advanced-heading" className="text-sm font-semibold text-foreground">
                Advanced
              </h3>
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate text-xs text-muted-foreground" data-pool-advanced-summary>
                  {summaryText}
                </span>
                <ChevronDown
                  className={cn(
                    "h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
                    open && "rotate-180",
                  )}
                  aria-hidden="true"
                />
              </span>
            </button>
          </CollapsibleTrigger>

          <CollapsibleContent className="pt-2">
            {sharedProjectsLine}
            <div className="divide-y divide-border/60">
              {/* Pool name */}
              {!pool.isDefault ? (
                <div className="space-y-2 py-4">
                  <Label htmlFor={`pool-name-${pool.id}`} className="block text-xs font-medium">
                    Pool name
                  </Label>
                  {/* One line, with the button's place always kept: leaving the field saves the name, and if the row
                      changed height then, a press on a control below would be released on something else. */}
                  <div className="flex items-center gap-2">
                    <Input
                      id={`pool-name-${pool.id}`}
                      value={nameDraft}
                      disabled={busy}
                      onChange={(event) => setNameDraft(event.target.value)}
                      onBlur={commitName}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          commitName();
                        }
                      }}
                      className="h-9 min-w-0 max-w-xs text-sm [@media(pointer:coarse)]:min-h-11"
                      data-pool-advanced-name
                    />
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy || !nameToSave}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={commitName}
                      data-pool-advanced-name-save
                      className={cn(
                        "h-9 shrink-0 text-xs [@media(pointer:coarse)]:min-h-11",
                        !nameToSave && "invisible",
                      )}
                    >
                      Save name
                    </Button>
                  </div>
                </div>
              ) : null}

              {/* Routing strategy */}
              <div className="space-y-2.5 py-4">
                <Label htmlFor={`pool-strategy-${pool.id}`} className="block text-xs font-medium">
                  Routing strategy
                </Label>
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    value={strategyKind}
                    disabled={busy}
                    onValueChange={(value) =>
                      handleStrategyChange(value as "inherit" | "profile" | "auto")
                    }
                  >
                    <SelectTrigger
                      id={`pool-strategy-${pool.id}`}
                      className="flex h-9 max-w-sm text-sm [@media(pointer:coarse)]:min-h-11"
                      data-pool-strategy-select
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="inherit">Follow default routing</SelectItem>
                      <SelectItem value="profile">Use a routing profile</SelectItem>
                      <SelectItem value="auto">Auto (choose best model in this pool)</SelectItem>
                    </SelectContent>
                  </Select>

                  {strategyKind === "profile" && profiles.length > 0 ? (
                    <Select
                      value={profileId}
                      disabled={busy}
                      onValueChange={(nextId) =>
                        void onSavePatch({ strategy: { kind: "profile", profileId: nextId } })
                      }
                    >
                      <SelectTrigger
                        className="flex h-9 max-w-xs text-sm [@media(pointer:coarse)]:min-h-11"
                        data-pool-profile-select
                      >
                        <SelectValue placeholder="Choose a routing profile" />
                      </SelectTrigger>
                      <SelectContent>
                        {profiles.map((profile) => (
                          <SelectItem key={profile.id} value={profile.id}>
                            {profile.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : null}
                </div>
                {profiles.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No routing profiles yet.{" "}
                    {inRouter ? (
                      <Link
                        to="/admin/routing/profiles"
                        className="font-medium text-foreground underline underline-offset-2"
                      >
                        Manage profiles
                      </Link>
                    ) : (
                      <a
                        href="/admin/routing/profiles"
                        className="font-medium text-foreground underline underline-offset-2"
                      >
                        Manage profiles
                      </a>
                    )}
                  </p>
                ) : null}
                {strategyKind === "auto" ? (
                  <p className="text-xs text-muted-foreground">
                    Auto chooses only from models served by accounts in this pool and never switches
                    pools.
                  </p>
                ) : null}
              </div>

              {/* Account placement */}
              <div className="space-y-2.5 py-4">
                <Label htmlFor={`pool-placement-${pool.id}`} className="block text-xs font-medium">
                  Account placement
                </Label>
                <Select
                  value={placementValue}
                  disabled={busy}
                  onValueChange={(value) =>
                    void onSavePatch({
                      placement: value === "inherit" ? null : (value as AccountPoolPlacement),
                    })
                  }
                >
                  <SelectTrigger
                    id={`pool-placement-${pool.id}`}
                    className="flex h-9 max-w-sm text-sm [@media(pointer:coarse)]:min-h-11"
                    data-pool-placement-select
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="inherit">Inherit install setting</SelectItem>
                    <SelectItem value="spread">Spread (balance across accounts)</SelectItem>
                    <SelectItem value="fill">Fill (use order first)</SelectItem>
                    <SelectItem value="reserve">Reserve (uses install reserved account)</SelectItem>
                    <SelectItem value="soonest-refill">Soonest refill first</SelectItem>
                  </SelectContent>
                </Select>
                {placementValue === "fill" ? (
                  <p className="text-xs text-muted-foreground">
                    New sessions use the first account in order until it hits a limit or cools down,
                    then move to the next.
                  </p>
                ) : null}
                {placementValue === "reserve" ? (
                  <p className="text-xs text-muted-foreground">
                    Keeps the install-wide reserved account for managers; acts as spread if none is
                    set or it is outside this pool.
                  </p>
                ) : null}
                {placementValue === "soonest-refill" ? (
                  <p className="text-xs text-muted-foreground">
                    Set per pool: new work goes to the account whose weekly or monthly window
                    refills soonest, skipping accounts at or near their 5-hour limit.
                  </p>
                ) : null}
              </div>

              {/* Capabilities (flat 2-column list, no nested bordered boxes) */}
              <div className="space-y-2.5 py-4">
                <div>
                  <Label className="block text-xs font-medium">
                    Capabilities enabled for this pool
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    Switch off any capability this pool should never run, even when its accounts
                    support it.
                  </p>
                </div>
                <div
                  className="grid grid-cols-1 gap-x-8 gap-y-1 sm:grid-cols-2"
                  data-pool-capabilities-grid
                >
                  {ROUTING_KINDS.map((kind) => {
                    const enabled = disabledKinds[kind] !== true;
                    return (
                      <label
                        key={kind}
                        className="flex cursor-pointer items-center justify-between gap-2 border-b border-border/50 py-2 [@media(pointer:coarse)]:min-h-11"
                      >
                        <span className="truncate text-xs font-medium text-foreground">
                          {ROUTING_KIND_LABELS[kind]}
                        </span>
                        <Switch
                          checked={enabled}
                          disabled={busy}
                          onCheckedChange={(next) => toggleKind(kind, next)}
                          aria-label={`${ROUTING_KIND_LABELS[kind]} enabled in ${pool.name}`}
                          data-pool-kind-switch={kind}
                        />
                      </label>
                    );
                  })}
                </div>
              </div>

              {/* Delete pool (non-default only) */}
              {!pool.isDefault && onDeletePool ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 py-4"
                  data-pool-delete-row
                >
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-foreground">Delete {pool.name}</p>
                    <p className="text-xs text-muted-foreground" data-pool-delete-row-description>
                      Arc refuses while anything still uses it.
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy || preparingDelete}
                    onClick={openDeleteConfirm}
                    data-pool-delete-trigger
                    className="h-8 gap-1.5 px-3 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive [@media(pointer:coarse)]:min-h-11"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    {preparingDelete ? "Checking pool…" : "Delete pool"}
                  </Button>
                </div>
              ) : null}
            </div>
          </CollapsibleContent>
        </Collapsible>
      </section>

      {!pool.isDefault && onDeletePool ? (
        <AlertDialog
          open={confirmDelete}
          onOpenChange={(nextOpen) => {
            if (deleting) return;
            setConfirmDelete(nextOpen);
            if (!nextOpen) setDeleteRefusal(null);
          }}
        >
          <AlertDialogContent
            className={cn(
              "w-[calc(100vw-2rem)] rounded-2xl",
              deleteRefusal && "flex max-h-[min(85dvh,640px)] flex-col overflow-hidden",
            )}
            data-pool-delete-confirm
            data-pool-delete-refused={deleteRefusal ? "true" : undefined}
          >
            {deleteRefusal ? (
              <>
                <AlertDialogHeader className="shrink-0 text-left">
                  <AlertDialogTitle>Can&apos;t delete {deleteRefusal.poolName}</AlertDialogTitle>
                  <AlertDialogDescription
                    className="text-sm text-muted-foreground"
                    data-pool-delete-refusal-message
                  >
                    {poolDeleteRefusalHeadline(deleteRefusal)}
                  </AlertDialogDescription>
                </AlertDialogHeader>
                {deleteRefusal.users.length > 0 ? (
                  <div
                    className="-mx-2 min-h-0 flex-1 overflow-y-auto border-y border-border/60 py-2"
                    data-pool-delete-refusal-scroll
                  >
                    <PoolDeleteRefusalList
                      refusal={deleteRefusal}
                      onSelectProject={onSelectProject}
                      onOpenAccount={onOpenAccount}
                      onNavigate={() => {
                        setConfirmDelete(false);
                        setDeleteRefusal(null);
                      }}
                    />
                  </div>
                ) : null}
                <AlertDialogFooter className="shrink-0">
                  <AlertDialogCancel className="[@media(pointer:coarse)]:min-h-11">
                    Cancel
                  </AlertDialogCancel>
                </AlertDialogFooter>
              </>
            ) : (
              <>
                <AlertDialogHeader className="text-left">
                  <AlertDialogTitle>Delete {pool.name}?</AlertDialogTitle>
                  <AlertDialogDescription asChild>
                    <div className="space-y-3 text-sm text-muted-foreground">
                      <p data-pool-delete-account-count>
                        {currentAccountCount === 0
                          ? `${pool.name} currently has no accounts.`
                          : `${pool.name} currently has ${currentAccountCount} ${currentAccountCount === 1 ? "account" : "accounts"}.`}
                      </p>
                      <p>
                        Arc refuses if any project, agent, harness, session or API key still uses{" "}
                        {pool.name}, or if an account is only in this pool.
                      </p>
                      {effectiveBoundKeyCount > 0 ? (
                        <Notice tone="danger" accent role="alert" data-pool-delete-keys-warning>
                          <AlertTriangle aria-hidden="true" />
                          <NoticeTitle>
                            {effectiveBoundKeyCount} API{" "}
                            {effectiveBoundKeyCount === 1 ? "key is" : "keys are"} bound to{" "}
                            {pool.name}
                          </NoticeTitle>
                          <NoticeText>
                            {boundKeyNames.length > 0 && boundKeyNames.length <= 3
                              ? `Arc refuses to delete ${pool.name} while ${formatNameList(boundKeyNames)} ${effectiveBoundKeyCount === 1 ? "is" : "are"} bound to it. Move ${effectiveBoundKeyCount === 1 ? "it" : "them"} to another pool or revoke ${effectiveBoundKeyCount === 1 ? "it" : "them"} in API keys first.`
                              : `Arc refuses to delete ${pool.name} while ${effectiveBoundKeyCount === 1 ? "this key is" : "these keys are"} bound to it. Move ${effectiveBoundKeyCount === 1 ? "it" : "them"} to another pool or revoke ${effectiveBoundKeyCount === 1 ? "it" : "them"} in API keys first.`}
                          </NoticeText>
                        </Notice>
                      ) : null}
                    </div>
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel
                    disabled={deleting}
                    className="[@media(pointer:coarse)]:min-h-11"
                  >
                    Cancel
                  </AlertDialogCancel>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={deleting}
                    data-pool-delete-confirm-action
                    className="[@media(pointer:coarse)]:min-h-11"
                    onClick={() => {
                      void handleConfirmDelete();
                    }}
                  >
                    {deleting ? "Deleting…" : "Delete pool"}
                  </Button>
                </AlertDialogFooter>
              </>
            )}
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </>
  );
}
