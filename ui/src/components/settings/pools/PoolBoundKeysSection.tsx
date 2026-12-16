import { Link, useInRouterContext } from "react-router-dom";
import { ArrowRight, KeyRound } from "lucide-react";
import { SectionCount } from "@/components/SectionHeader";
import type { AccountPool } from "@/gateway/accountPools";
import { summarizeAllowedModels, type ApiKeyRecord } from "@/pages/api-keys/key-format";

const MAX_SHOWN_KEYS = 5;

function ApiKeysLink({
  className,
  children,
}: {
  className: string;
  children: React.ReactNode;
}) {
  const inRouter = useInRouterContext();
  if (inRouter) {
    return (
      <Link to="/admin/api-keys" className={className}>
        {children}
      </Link>
    );
  }
  return (
    <a href="/admin/api-keys" className={className}>
      {children}
    </a>
  );
}

/**
 * Live LLM-endpoint API keys bound to the currently open pool on Admin > Accounts & Pools.
 * Hidden on single-pool installs when no key is bound to the pool so single-pool setups stay clutter-free.
 */
export function PoolBoundKeysSection({
  pool,
  poolsCount,
  keys,
}: {
  pool: AccountPool;
  poolsCount: number;
  keys: readonly ApiKeyRecord[];
}) {
  const effectiveCount = Math.max(pool.apiKeyCount ?? 0, keys.length);

  if (poolsCount <= 1 && effectiveCount === 0) {
    return null;
  }

  const shown = keys.slice(0, MAX_SHOWN_KEYS);
  const hiddenCount = Math.max(0, effectiveCount - shown.length);

  return (
    <section
      aria-labelledby="pool-bound-keys-heading"
      data-pool-bound-keys={pool.id}
      className="rounded-2xl bg-card shadow-surface"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3.5 sm:px-5">
        <div className="flex min-w-0 items-center gap-2">
          <KeyRound className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <h3 id="pool-bound-keys-heading" className="truncate text-sm font-semibold text-foreground">
            API keys bound to {pool.name}
          </h3>
          <SectionCount value={effectiveCount} label={effectiveCount === 1 ? "key" : "keys"} />
        </div>
        <ApiKeysLink className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [@media(pointer:coarse)]:min-h-11">
          Manage in API keys
          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
        </ApiKeysLink>
      </div>

      {shown.length > 0 ? (
        <div className="divide-y divide-border/60 border-t border-border/60">
          {shown.map((k) => {
            const models = Array.isArray(k.allowedModels) && k.allowedModels.length > 0 ? k.allowedModels : null;
            return (
              <div
                key={k.id}
                data-pool-bound-key={k.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-4 py-2.5 text-sm sm:px-5"
              >
                <div className="flex min-w-0 items-baseline gap-2">
                  <span className="truncate font-medium text-foreground">{k.name}</span>
                  <code className="shrink-0 font-mono text-xs text-muted-foreground">{k.keyPrefix}…</code>
                </div>
                <div className="min-w-0 text-xs text-muted-foreground">
                  {models ? (
                    <span className="inline-flex flex-wrap items-center justify-end gap-1" title={models.join(", ")}>
                      {models.slice(0, 2).map((modelId) => (
                        <code
                          key={modelId}
                          className="rounded-[6px] bg-[#f1f0ec] px-1.5 py-0.5 font-mono text-[11px] text-foreground dark:bg-sidebar-primary"
                        >
                          {modelId}
                        </code>
                      ))}
                      {models.length > 2 ? (
                        <span className="rounded-[6px] bg-[#f1f0ec] px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground dark:bg-sidebar-primary">
                          +{models.length - 2} more
                        </span>
                      ) : null}
                    </span>
                  ) : (
                    <span>{summarizeAllowedModels(null)}</span>
                  )}
                </div>
              </div>
            );
          })}
          {hiddenCount > 0 ? (
            <div className="px-4 py-2.5 text-xs text-muted-foreground sm:px-5">
              And {hiddenCount} more in{" "}
              <ApiKeysLink className="font-medium text-foreground underline underline-offset-2">
                API keys
              </ApiKeysLink>
              .
            </div>
          ) : null}
        </div>
      ) : (
        <div className="border-t border-border/60 px-4 py-3 text-xs text-muted-foreground sm:px-5">
          {effectiveCount > 0
            ? `${effectiveCount} ${effectiveCount === 1 ? "API key is" : "API keys are"} bound to this pool.`
            : "No API keys are bound to this pool yet."}
        </div>
      )}
    </section>
  );
}
