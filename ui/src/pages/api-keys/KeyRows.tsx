import type { ReactNode } from "react";
import { Layers } from "lucide-react";
import { StateTag } from "@/components/api-keys/StateTag";
import { KEYS_ACTION_BUTTON_CLASS, KEYS_META_CLASS, KEYS_ROW_CLASS } from "@/components/api-keys/page-classes";
import { Button } from "@/components/ui/button";
import type { AccountPool } from "@/gateway/accountPools";
import type { ApiKeyUsageTotals } from "@/lib/api-key-usage";
import { formatCost, formatTokens } from "@/lib/format-usage";
import { cn } from "@/lib/utils";
import {
  formatDate,
  fullTime,
  isPlainCompletionsKey,
  keyScopeLabel,
  keyStatus,
  POOLS_LOAD_FAILED_MESSAGE,
  relTime,
  resolveKeyPool,
  type ApiKeyRecord,
  type KeyStatus,
} from "./key-format";

/** Trailing window for the spend column. Long enough to be useful at a glance,
 *  short enough that the figure still describes what the key is doing now. */
export const SPEND_WINDOW_DAYS = 30;

/**
 * Requests and billed calls deliberately disagree, and the gap confuses people
 * who assume one is wrong. A request is counted whenever the key authenticates,
 * which includes asking for the model list and calls the provider then refused;
 * a billed call is one that actually reached a model and cost something.
 */
const REQUESTS_HINT =
  "Every time this key was accepted, including model listings, calls that failed, and keys that " +
  "read history rather than calling models at all. Calls that actually cost money are counted under Spend.";

/** Only a key that can call models can spend anything. */
const MODEL_SCOPE = "completions";

const NO_MODEL_ACCESS_HINT =
  "This key cannot call models, so it never costs anything. Its requests are reads of other kinds.";

/** A key that is no longer live says so beside its name: expired arrived on its own, revoked was chosen and is done. */
export function KeyStatusTag({ status }: { status: KeyStatus }) {
  if (status === "expired") return <StateTag tone="automatic">Expired</StateTag>;
  if (status === "revoked") return <StateTag>Revoked</StateTag>;
  return null;
}

/** A row's name, with what decides whether it works beside it. */
export function KeyName({ live, children, tag }: { live: boolean; children: ReactNode; tag?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <h3 className={cn("min-w-0 break-words text-sm font-semibold", live ? "text-foreground" : "text-muted-foreground")}>
        {children}
      </h3>
      {tag}
    </div>
  );
}

/** The row's one action, the same size on every key list. */
export function RevokeButton({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className={cn(KEYS_ACTION_BUTTON_CLASS, "hover:border-destructive/40 hover:text-destructive")}
      onClick={onClick}
      aria-label={label}
      title={label}
    >
      Revoke
    </Button>
  );
}

function Created({ k }: { k: Pick<ApiKeyRecord, "createdAt"> }) {
  return <span title={fullTime(k.createdAt)}>created {relTime(k.createdAt)}</span>;
}

function Expiry({ k, status }: { k: Pick<ApiKeyRecord, "expiresAt">; status: KeyStatus }) {
  if (k.expiresAt === null) return null;
  return (
    <span title={fullTime(k.expiresAt)}>
      {status === "expired" ? "expired" : "expires"} {formatDate(k.expiresAt)}
    </span>
  );
}

/** What a model key has spent over the window, or why it shows nothing. */
function Spend({ spend, canSpend }: { spend?: ApiKeyUsageTotals; canSpend: boolean }) {
  if (spend && spend.calls > 0) {
    return (
      <>
        <div className="text-sm font-medium tabular-nums text-foreground">{formatCost(spend.costUsd)}</div>
        <div className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
          {formatTokens(spend.totalTokens)} tokens · {spend.calls} call{spend.calls === 1 ? "" : "s"}
        </div>
      </>
    );
  }
  if (canSpend) {
    // Could spend, has not yet.
    return (
      <>
        <div className="text-sm text-muted-foreground">—</div>
        <div className="text-xs text-muted-foreground">nothing in {SPEND_WINDOW_DAYS} days</div>
      </>
    );
  }
  // Cannot spend at all: a history reader can rack up hundreds of thousands of
  // requests and still cost nothing, which reads as a bug without this.
  return (
    <div className="text-xs text-muted-foreground" title={NO_MODEL_ACCESS_HINT}>
      No model access
    </div>
  );
}

/**
 * One model key: its name and state, then its prefix, what it may call, its
 * dates and requests; its spend and Revoke at the right. Spend and Revoke sit
 * in fixed columns so they line up from row to row, and under the facts on a
 * phone.
 */
export function ModelKeyRow({
  k,
  pools = [],
  poolsLoading = false,
  poolsError = null,
  spend,
  onSettings,
  onRevoke,
}: {
  k: ApiKeyRecord;
  pools?: readonly AccountPool[];
  poolsLoading?: boolean;
  poolsError?: string | null;
  spend?: ApiKeyUsageTotals;
  onSettings?: () => void;
  onRevoke: () => void;
}) {
  const status = keyStatus(k);
  const plainModelKey = isPlainCompletionsKey(k);
  const poolState = plainModelKey
    ? resolveKeyPool(k, pools, { loading: poolsLoading, error: poolsError })
    : ({ kind: "unbound" } as const);
  const allowedModels = plainModelKey && Array.isArray(k.allowedModels) && k.allowedModels.length > 0 ? k.allowedModels : null;
  const multiPool = pools.length > 1;
  // Single-pool installs with an unbound, unrestricted key stay completely clutter-free.
  const showScopeLine =
    plainModelKey && (multiPool || (poolState.kind !== "unbound" && poolState.kind !== "loading") || allowedModels !== null);

  const statusTag =
    status !== "active" ? (
      <KeyStatusTag status={status} />
    ) : poolState.kind === "deleted" ? (
      <StateTag
        tone="intent"
        title="The pool this key was bound to was deleted. Calls with this key are blocked until you choose another pool or revoke it."
      >
        Blocked: pool deleted
      </StateTag>
    ) : poolState.kind === "unavailable" ? (
      <StateTag tone="automatic" title={POOLS_LOAD_FAILED_MESSAGE}>
        Pool not loaded
      </StateTag>
    ) : poolState.kind === "bound" && poolState.chatOff ? (
      <StateTag
        tone="automatic"
        title={`Chat is switched off in ${poolState.pool.name}. Model calls with this key will be refused.`}
      >
        Chat off in pool
      </StateTag>
    ) : null;

  return (
    <article
      data-key-id={k.id}
      className={cn(
        KEYS_ROW_CLASS,
        "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,1fr)_11rem_auto]",
      )}
    >
      <div className="col-span-2 min-w-0 space-y-1.5 sm:col-span-1">
        <KeyName live={status === "active"} tag={statusTag}>
          {k.name}
        </KeyName>
        {showScopeLine ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" data-key-scope>
            {poolState.kind === "bound" ? (
              <span
                data-key-pool={poolState.pool.id}
                className={cn(
                  "inline-flex items-center gap-1 rounded-[6px] px-1.5 py-0.5 font-medium",
                  poolState.chatOff
                    ? "bg-[#fdf3e2] text-[hsl(var(--tone-warning-fg))] dark:bg-[#3a2f1c] dark:text-[#f0b45a]"
                    : "bg-[#f1f0ec] text-foreground dark:bg-sidebar-primary",
                )}
              >
                <Layers className="h-3 w-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                {poolState.pool.name}
              </span>
            ) : poolState.kind === "deleted" ? (
              <span className="text-destructive" data-key-pool-deleted>
                Pool deleted. Open Settings to choose another pool or revoke this key.
              </span>
            ) : poolState.kind === "unavailable" ? (
              <span className="text-muted-foreground" data-key-pool-unavailable>
                {POOLS_LOAD_FAILED_MESSAGE}
              </span>
            ) : poolState.kind === "loading" ? null : (
              <span className="text-muted-foreground" data-key-pool-unbound>
                Default behaviour
              </span>
            )}

            {allowedModels ? (
              <span className="inline-flex flex-wrap items-center gap-1" data-key-allowed-models title={allowedModels.join(", ")}>
                {allowedModels.slice(0, 2).map((modelId) => (
                  <code
                    key={modelId}
                    className="rounded-[6px] bg-[#f1f0ec] px-1.5 py-0.5 font-mono text-[11px] text-foreground dark:bg-sidebar-primary"
                  >
                    {modelId}
                  </code>
                ))}
                {allowedModels.length > 2 ? (
                  <span className="rounded-[6px] bg-[#f1f0ec] px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground dark:bg-sidebar-primary">
                    +{allowedModels.length - 2} more
                  </span>
                ) : null}
              </span>
            ) : poolState.kind !== "deleted" && poolState.kind !== "unavailable" && poolState.kind !== "loading" ? (
              <span className="text-muted-foreground" data-key-all-models>
                {poolState.kind === "bound" ? "All models in pool" : "All models"}
              </span>
            ) : null}
          </div>
        ) : null}
        <p className={KEYS_META_CLASS}>
          <code className="font-mono">{k.keyPrefix}…</code>
          <span>{k.scopes.map(keyScopeLabel).join(", ")}</span>
          <Created k={k} />
          <Expiry k={k} status={status} />
          <span title={REQUESTS_HINT}>
            {k.useCount.toLocaleString()} request{k.useCount === 1 ? "" : "s"}
          </span>
          {k.lastUsedAt !== null ? <span title={fullTime(k.lastUsedAt)}>last used {relTime(k.lastUsedAt)}</span> : null}
        </p>
      </div>
      <div className="min-w-0 space-y-0.5 sm:text-right" data-key-spend>
        <Spend spend={spend} canSpend={k.scopes.includes(MODEL_SCOPE)} />
      </div>
      <div className="flex justify-end gap-2">
        {status === "active" && onSettings ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={KEYS_ACTION_BUTTON_CLASS}
            onClick={onSettings}
            aria-label={`Settings for ${k.name}`}
            title={`Settings for ${k.name}`}
          >
            Settings
          </Button>
        ) : null}
        {status !== "revoked" ? <RevokeButton label={`Revoke ${k.name}`} onClick={onRevoke} /> : null}
      </div>
    </article>
  );
}

/** One harness key: its name and state, then its prefix, what it may do, its dates and last use, and Revoke. */
export function HarnessKeyRow({ k, onRevoke }: { k: ApiKeyRecord; onRevoke: () => void }) {
  const status = keyStatus(k);
  return (
    <article
      data-harness-key-id={k.id}
      className={cn(KEYS_ROW_CLASS, "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 sm:grid-cols-[minmax(0,1fr)_6rem]")}
    >
      <div className="min-w-0 space-y-1">
        <KeyName live={status === "active"} tag={<KeyStatusTag status={status} />}>
          {k.name}
        </KeyName>
        <p className={KEYS_META_CLASS}>
          <code className="font-mono">{k.keyPrefix}…</code>
          <span>{k.scopes.map(keyScopeLabel).join(", ")}</span>
          <Created k={k} />
          <Expiry k={k} status={status} />
          {k.lastUsedAt !== null ? (
            <span title={fullTime(k.lastUsedAt)}>last used {relTime(k.lastUsedAt)}</span>
          ) : (
            <span>never used</span>
          )}
        </p>
      </div>
      <div className="flex justify-end">
        {status !== "revoked" ? <RevokeButton label={`Revoke ${k.name}`} onClick={onRevoke} /> : null}
      </div>
    </article>
  );
}
