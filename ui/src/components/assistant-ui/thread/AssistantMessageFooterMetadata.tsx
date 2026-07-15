import { Cpu, Gauge } from "lucide-react";

import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { displayModelName, resolveProviderFamily } from "@/components/modelProviders";
import type {
  AssistantUsageAccounting,
  AssistantUsageBuckets,
} from "@/lib/message-converter";
import { formatModelLabel, formatTokenCount } from "./utils";

export type AssistantMessageUsage = AssistantUsageBuckets;
export type AssistantMessageUsageAccounting = AssistantUsageAccounting;

interface ModelIdentity {
  friendlyName: string;
  providerDisplay: string;
  fullRef: string;
}

const exactTokenFormatter = new Intl.NumberFormat("en-GB");

function resolveModelIdentity(model: string, provider?: string): ModelIdentity {
  const trimmedModel = model.trim();
  const slashIndex = trimmedModel.indexOf("/");
  const embeddedProvider = slashIndex > 0 ? trimmedModel.slice(0, slashIndex) : undefined;
  const modelId = slashIndex > 0
    ? trimmedModel.slice(trimmedModel.lastIndexOf("/") + 1)
    : trimmedModel;
  const resolvedProvider = provider?.trim() || embeddedProvider;
  const family = resolvedProvider ? resolveProviderFamily(resolvedProvider) : null;
  const providerDisplay = resolvedProvider
    ? family && family.label !== resolvedProvider
      ? `${family.label} (${resolvedProvider})`
      : resolvedProvider
    : "Not recorded";
  const providerAlreadyPrefixed = embeddedProvider?.toLowerCase() === resolvedProvider?.toLowerCase();
  const fullRef = !resolvedProvider || providerAlreadyPrefixed
    ? trimmedModel
    : `${resolvedProvider}/${trimmedModel}`;
  const friendlyId = modelId.replace(/(\d)-(?=\d)/g, "$1.");

  return {
    friendlyName: displayModelName({ id: friendlyId, provider: resolvedProvider }),
    providerDisplay,
    fullRef,
  };
}

function tokenValue(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

function formatExactTokens(value: number): string {
  return `${exactTokenFormatter.format(value)} tokens`;
}

function ModelDetails({ model, provider }: { model: string; provider?: string }) {
  const identity = resolveModelIdentity(model, provider);
  const details = (
    <div>
      <section aria-label="Model details">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          Model details
        </h3>
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt>Provider</dt>
          <dd className="text-right font-medium text-popover-foreground">
            {identity.providerDisplay}
          </dd>
          <dt>Full name</dt>
          <dd className="text-right font-medium text-popover-foreground">
            {identity.friendlyName}
          </dd>
          <dt>Full ID</dt>
          <dd className="break-all text-right font-mono text-[10px] text-popover-foreground">
            {identity.fullRef}
          </dd>
        </dl>
      </section>
    </div>
  );

  return (
    <ComposerActionTooltip
      icon={<Cpu className="h-4 w-4" />}
      title={identity.friendlyName}
      description={details}
      panelClassName="w-80"
      descriptionBelowHeader
    >
      <span
        tabIndex={0}
        aria-label={`Model details: ${identity.friendlyName}, ${identity.providerDisplay}, ${identity.fullRef}`}
        className="cursor-help rounded-sm outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {formatModelLabel(model)}
      </span>
    </ComposerActionTooltip>
  );
}

interface ResolvedUsage {
  input: number;
  uncachedInput: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

function resolveUsage(usage: AssistantMessageUsage): ResolvedUsage {
  const uncachedInput = tokenValue(usage.input);
  const output = tokenValue(usage.output);
  const cacheRead = tokenValue(usage.cacheRead);
  const cacheWrite = tokenValue(usage.cacheWrite);
  const input = uncachedInput + cacheRead + cacheWrite;
  return {
    input,
    uncachedInput,
    output,
    cacheRead,
    cacheWrite,
    total: input + output,
  };
}

function UsageBreakdown({ usage }: { usage: ResolvedUsage }) {
  return (
    <dl className="mt-1 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 tabular-nums">
      <dt>Input</dt>
      <dd className="text-right font-medium text-popover-foreground">
        {formatExactTokens(usage.input)}
      </dd>
      <dt className="pl-2 text-popover-foreground/60">Uncached</dt>
      <dd className="text-right font-medium text-popover-foreground">
        {formatExactTokens(usage.uncachedInput)}
      </dd>
      {usage.cacheRead > 0 ? (
        <>
          <dt className="pl-2 text-popover-foreground/60">Cache read</dt>
          <dd className="text-right font-medium text-popover-foreground">
            {formatExactTokens(usage.cacheRead)}
          </dd>
        </>
      ) : null}
      {usage.cacheWrite > 0 ? (
        <>
          <dt className="pl-2 text-popover-foreground/60">Cache write</dt>
          <dd className="text-right font-medium text-popover-foreground">
            {formatExactTokens(usage.cacheWrite)}
          </dd>
        </>
      ) : null}
      <dt>Output</dt>
      <dd className="text-right font-medium text-popover-foreground">
        {formatExactTokens(usage.output)}
      </dd>
      <dt className="border-t border-border/70 pt-1">Total processed</dt>
      <dd className="border-t border-border/70 pt-1 text-right font-semibold text-popover-foreground">
        {formatExactTokens(usage.total)}
      </dd>
    </dl>
  );
}

function UsageDetails({
  usage,
  accounting,
}: {
  usage: AssistantMessageUsage;
  accounting: AssistantMessageUsageAccounting;
}) {
  const turn = resolveUsage(usage);
  const cumulative = resolveUsage(accounting.sinceCompaction);
  if (cumulative.total <= 0) return null;

  const cacheRate = cumulative.input > 0 && cumulative.cacheRead > 0
    ? Math.round((cumulative.cacheRead / cumulative.input) * 100)
    : 0;
  const cacheSummary = cumulative.cacheRead > 0
    ? `${cacheRate}% cached`
    : cumulative.cacheWrite > 0
      ? `${formatTokenCount(cumulative.cacheWrite)} cache write`
      : null;
  const turnHasCacheRead = turn.cacheRead > 0;
  const details = (
    <div className="space-y-2.5">
      <section aria-label="This prompt">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          This prompt
        </h3>
        <UsageBreakdown usage={turn} />
      </section>
      <section aria-label="Since last compaction" className="border-t border-border/70 pt-2">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          Since last compaction
        </h3>
        <UsageBreakdown usage={cumulative} />
      </section>
      <p className="border-t border-border/70 pt-2">
        Provider-reported usage. Cached tokens are included in Input; the first prompt also
        includes the base system and tool prompt.
      </p>
    </div>
  );

  return (
    <ComposerActionTooltip
      icon={<Gauge className="h-4 w-4" />}
      title="Token usage"
      description={details}
      badge={turnHasCacheRead ? "Cache hit" : turn.cacheWrite > 0 ? "Cache write" : undefined}
      panelClassName="w-80"
      descriptionBelowHeader
    >
      <span
        tabIndex={0}
        aria-label={`Token usage: ${formatExactTokens(cumulative.total)} since last compaction, ${formatExactTokens(turn.total)} this prompt${cacheSummary ? `, ${cacheSummary}` : ""}`}
        className="inline-flex cursor-help items-center gap-1 rounded-sm tabular-nums outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span>{formatTokenCount(cumulative.total)} tokens</span>
        {cacheSummary ? (
          <>
            <span aria-hidden="true">·</span>
            <span>{cacheSummary}</span>
          </>
        ) : null}
      </span>
    </ComposerActionTooltip>
  );
}

export function AssistantMessageFooterMetadata({
  model,
  provider,
  usage,
  usageAccounting,
}: {
  model?: string;
  provider?: string;
  usage?: AssistantMessageUsage;
  usageAccounting?: AssistantMessageUsageAccounting;
}) {
  const hasUsage = usage && usageAccounting?.version === 1 &&
    resolveUsage(usageAccounting.sinceCompaction).total > 0;
  if (!model && !hasUsage) return null;

  return (
    <>
      {model ? (
        <>
          <span aria-hidden="true">·</span>
          <ModelDetails model={model} provider={provider} />
        </>
      ) : null}
      {hasUsage && usage && usageAccounting ? (
        <>
          <span aria-hidden="true">·</span>
          <UsageDetails usage={usage} accounting={usageAccounting} />
        </>
      ) : null}
    </>
  );
}
