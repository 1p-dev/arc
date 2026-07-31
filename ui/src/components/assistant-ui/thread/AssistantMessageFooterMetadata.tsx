import type { ReactNode } from "react";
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
  directInput: number;
  newInput: number;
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
    directInput: uncachedInput,
    newInput: uncachedInput + cacheWrite,
    output,
    cacheRead,
    cacheWrite,
    total: input + output,
  };
}

function UsageBreakdown({ usage }: { usage: ResolvedUsage }) {
  return (
    <>
      <dl className="mt-1 grid grid-cols-[auto_1fr_auto_1fr] items-baseline gap-x-2 tabular-nums">
        <dt>Input</dt>
        <dd className="text-right font-semibold text-popover-foreground">
          {formatExactTokens(usage.newInput)}
        </dd>
        <dt className="border-l border-border/70 pl-2">Output</dt>
        <dd className="text-right font-semibold text-popover-foreground">
          {formatExactTokens(usage.output)}
        </dd>
      </dl>
      <dl className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 border-t border-border/70 pt-1.5 tabular-nums">
        <dt className="text-popover-foreground/60">Direct input</dt>
        <dd className="text-right font-medium text-popover-foreground">
          {formatExactTokens(usage.directInput)}
        </dd>
        {usage.cacheWrite > 0 ? (
          <>
            <dt className="text-popover-foreground/60">Cache write</dt>
            <dd className="text-right font-medium text-popover-foreground">
              {formatExactTokens(usage.cacheWrite)}
            </dd>
          </>
        ) : null}
        {usage.cacheRead > 0 ? (
          <>
            <dt className="text-popover-foreground/60">Cache read</dt>
            <dd className="text-right font-medium text-popover-foreground">
              {formatExactTokens(usage.cacheRead)}
            </dd>
          </>
        ) : null}
      </dl>
    </>
  );
}

/**
 * Compact usage line for activity/tool info bars, matching the assistant
 * footer's format: paid input (direct + cache writes), output, and the cache
 * hit rate, with the full per-turn breakdown in a tooltip. Activity bars have
 * no since-compaction accounting, so only the turn section is shown.
 */
export function InlineTurnUsage({ usage }: { usage: AssistantMessageUsage }) {
  const turn = resolveUsage(usage);
  if (turn.total <= 0) return null;

  const cacheRate = turn.input > 0 && turn.cacheRead > 0
    ? Math.round((turn.cacheRead / turn.input) * 100)
    : 0;
  const cacheSummary = turn.cacheRead > 0 ? `${cacheRate}% cached` : null;
  const details = (
    <div className="space-y-2.5">
      <UsageBreakdown usage={turn} />
      <p className="border-t border-border/70 pt-2">
        Input is direct input plus cache writes. Cache writes and reads use provider-specific
        rates; reads are usually cheaper.
      </p>
    </div>
  );

  return (
    <ComposerActionTooltip
      icon={<Gauge className="h-4 w-4" />}
      title="Token usage"
      description={details}
      badge={turn.cacheRead > 0 ? "Cache hit" : turn.cacheWrite > 0 ? "Cache write" : undefined}
      panelClassName="w-80"
      descriptionBelowHeader
    >
      <span
        tabIndex={0}
        aria-label={`Token usage: ${formatExactTokens(turn.newInput)} input and ${formatExactTokens(turn.output)} output${cacheSummary ? `, ${cacheSummary}` : ""}`}
        className="inline-flex cursor-help items-center gap-1 rounded-sm tabular-nums outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span>{formatTokenCount(turn.newInput)} in</span>
        <span aria-hidden="true">·</span>
        <span>{formatTokenCount(turn.output)} out</span>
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

  const cacheRate = turn.input > 0 && turn.cacheRead > 0
    ? Math.round((turn.cacheRead / turn.input) * 100)
    : 0;
  const cacheSummary = turn.cacheRead > 0
    ? `${cacheRate}% cached`
    : null;
  const turnHasCacheRead = turn.cacheRead > 0;
  const details = (
    <div className="space-y-2.5">
      <section aria-label="This reply">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          This reply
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
        Input is direct input plus cache writes. Cache writes and reads use provider-specific
        rates; reads are usually cheaper. The first reply includes the base system and tool
        prompt.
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
        aria-label={`Token usage: ${formatExactTokens(turn.newInput)} input and ${formatExactTokens(turn.output)} output this reply${cacheSummary ? `, ${cacheSummary}` : ""}; ${formatExactTokens(cumulative.newInput)} input and ${formatExactTokens(cumulative.output)} output since last compaction`}
        className="inline-flex cursor-help items-center gap-1 rounded-sm tabular-nums outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span>{formatTokenCount(turn.newInput)} in</span>
        <span aria-hidden="true">·</span>
        <span>{formatTokenCount(turn.output)} out</span>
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
  afterModel,
}: {
  model?: string;
  provider?: string;
  usage?: AssistantMessageUsage;
  usageAccounting?: AssistantMessageUsageAccounting;
  afterModel?: ReactNode;
}) {
  const hasUsage = usage && usageAccounting?.version === 1 &&
    resolveUsage(usageAccounting.sinceCompaction).total > 0;
  if (!model && !hasUsage && !afterModel) return null;

  return (
    <>
      {model ? (
        <>
          <span aria-hidden="true">·</span>
          <ModelDetails model={model} provider={provider} />
        </>
      ) : null}
      {afterModel}
      {hasUsage && usage && usageAccounting ? (
        <>
          <span aria-hidden="true">·</span>
          <UsageDetails usage={usage} accounting={usageAccounting} />
        </>
      ) : null}
    </>
  );
}
