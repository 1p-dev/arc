import { Link } from "react-router-dom";
import { Layers } from "lucide-react";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { TOUCH_REACH, WARN_TEXT } from "@/components/chat/model-picker/pickerStyles";
import { DEFAULT_POOL_ID, DEFAULT_POOL_NAME, useAccountPools } from "@/gateway/accountPools";
import {
  useEffectiveHarnessPool,
  type EffectiveHarnessPoolResponse,
  type EffectivePoolSource,
} from "@/gateway/harnessManager";
import { useHarnessPool } from "@/gateway/harnessPool";
import { acpHarnessDisplayName } from "@/lib/acp-harness";
import { cn } from "@/lib/utils";
import { CODERS_TAB_PATH, harnessPath } from "@/pages/admin/harnesses/model";

function harnessSourceTag(source: EffectivePoolSource): string | null {
  switch (source) {
    case "session":
      return "Chat";
    case "project":
      return "Project";
    case "agent":
      return "Coder";
    case "harness":
    case "legacy":
      return null;
  }
}

function harnessSourcePhrase(source: EffectivePoolSource): string {
  switch (source) {
    case "session":
      return "from this chat";
    case "project":
      return "from this project";
    case "agent":
      return "from this coder";
    case "harness":
    case "legacy":
      return "harness default";
  }
}

function unreadableWhere(source: EffectivePoolSource, harnessName: string): string {
  switch (source) {
    case "session":
      return "this chat";
    case "project":
      return "this chat's project";
    case "agent":
      return "this coder";
    case "harness":
    case "legacy":
      return harnessName;
  }
}

function effectiveDescription(
  effective: EffectiveHarnessPoolResponse,
  name: string,
  harnessName: string,
): string {
  if (effective.unreadable) {
    const where = unreadableWhere(effective.source, harnessName);
    const idNote = effective.poolId ? ` (${effective.poolId})` : "";
    return `The account pool set on ${where}${idNote} could not be read, so runs stop rather than falling through. Fix it on Admin › Harnesses.`;
  }
  switch (effective.source) {
    case "session":
      return `${name} is in force for this chat. Manage pools on Admin › Harnesses.`;
    case "project":
      return `${name} is in force: set by this chat's project. Manage pools on Admin › Harnesses.`;
    case "agent":
      return `${name} is in force: set on this coder. Manage pools on Admin › Harnesses.`;
    case "harness":
    case "legacy":
      return `${name} is in force: ${harnessName}'s fallback pool. Change it on Admin › Harnesses.`;
  }
}

/**
 * The composer's account pool chip on a coding harness's chat: read-only icon. Reads the chat's effective pool via
 * `harnesses.pool.effective` (session -> project -> coder -> harness fallback, fail-closed when unreadable) and falls
 * back to the harness's bound pool when the chat has not started yet or on older gateways. Hidden when only one pool
 * exists (unless the effective pool is unreadable), or when the harness runs on its own sign-in.
 */
export function HarnessPoolChip({
  harness,
  sessionKey,
}: {
  harness: string;
  sessionKey?: string | null;
}) {
  const { pools, supported } = useAccountPools();
  const { view } = useHarnessPool(harness);
  const { effective, supported: effectiveSupported } = useEffectiveHarnessPool(harness, sessionKey);
  const unreadable = effectiveSupported && effective?.unreadable === true;

  if (!supported || view?.transportMode === "machine-signed-in") return null;
  if (pools.length <= 1 && !unreadable) return null;

  const harnessName = acpHarnessDisplayName(harness);

  let poolId: string;
  let name: string;
  let tag: string | null = null;
  let quiet = true;
  let title: string;
  let description: string;
  let sourceAttr: EffectivePoolSource | undefined;
  let to = harnessPath(harness);

  if (effectiveSupported && effective) {
    sourceAttr = effective.source;
    if (effective.unreadable) {
      poolId = effective.poolId?.trim() || "unreadable";
      name = effective.poolId?.trim() || "Unavailable";
      tag = "Unavailable";
      quiet = false;
      title = "Pays with: unavailable";
      description = effectiveDescription(effective, name, harnessName);
      to = effective.source === "harness" || effective.source === "legacy" ? harnessPath(harness) : CODERS_TAB_PATH;
    } else {
      poolId = effective.poolId?.trim() || view?.poolId?.trim() || DEFAULT_POOL_ID;
      const pool = pools.find((entry) => entry.id === poolId);
      name =
        pool?.name ??
        effective.poolName ??
        (effective.source === "legacy" ? view?.poolName : undefined) ??
        (poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : poolId);
      tag = harnessSourceTag(effective.source);
      quiet = effective.source === "harness" || effective.source === "legacy";
      title = `Pays with: ${name} · ${harnessSourcePhrase(effective.source)}`;
      description = effectiveDescription(effective, name, harnessName);
      to = quiet ? harnessPath(harness) : CODERS_TAB_PATH;
    }
  } else {
    poolId = view?.poolId?.trim() || DEFAULT_POOL_ID;
    const pool = pools.find((entry) => entry.id === poolId);
    name = view ? (pool?.name ?? view.poolName ?? (poolId === DEFAULT_POOL_ID ? DEFAULT_POOL_NAME : poolId)) : "Default";
    title = `Pays with: ${name} · harness default`;
    description = `${name} is in force: ${harnessName}'s fallback pool. A chat, project or coder pool overrides it. Change it on Admin › Harnesses.`;
  }

  return (
    <>
      <span aria-hidden className="mx-0.5 h-4 w-px shrink-0 bg-border" />
      <ComposerActionTooltip icon={<Layers className="h-4 w-4" />} title={title} description={description}>
        <Link
          to={to}
          data-composer-pool-trigger
          data-composer-pool-readonly={poolId}
          data-pool-source={sourceAttr}
          data-pool-quiet={quiet ? "true" : undefined}
          data-pool-name={name}
          className={cn(
            "relative inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] transition-colors",
            "hover:bg-accent hover:text-foreground dark:hover:bg-sidebar-primary",
            unreadable ? WARN_TEXT : quiet ? "text-muted-foreground" : "text-foreground",
          )}
        >
          <span aria-hidden className={cn(TOUCH_REACH, "-inset-2")} />
          <span className="sr-only">
            Account pool: {name}
            {tag ? `, ${tag}` : ""}
          </span>
          <Layers className="h-4 w-4 shrink-0" aria-hidden />
        </Link>
      </ComposerActionTooltip>
    </>
  );
}
