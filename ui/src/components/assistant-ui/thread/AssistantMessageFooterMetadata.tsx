import { Cpu, Gauge } from "lucide-react";

import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { displayModelName, resolveProviderFamily } from "@/components/modelProviders";
import { formatModelLabel, formatTokenCount } from "./utils";

export interface AssistantMessageUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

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
    <div className="mt-2">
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

function UsageDetails({ usage }: { usage: AssistantMessageUsage }) {
  const input = tokenValue(usage.input);
  const output = tokenValue(usage.output);
  const cacheRead = tokenValue(usage.cacheRead);
  const cacheWrite = tokenValue(usage.cacheWrite);
  const prompt = input + cacheRead + cacheWrite;
  const total = prompt + output;
  if (total <= 0) return null;

  const cacheRate = prompt > 0 && cacheRead > 0
    ? Math.round((cacheRead / prompt) * 100)
    : 0;
  const cacheSummary = cacheRead > 0
    ? `${cacheRate}% cached`
    : cacheWrite > 0
      ? `${formatTokenCount(cacheWrite)} cache write`
      : null;
  const details = (
    <div className="mt-2 space-y-2.5">
      <section aria-label="Token usage">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          Token usage
        </h3>
        <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 tabular-nums">
          <dt>Prompt</dt>
          <dd className="text-right font-medium text-popover-foreground">
            {formatExactTokens(prompt)}
          </dd>
          <dt>Uncached input</dt>
          <dd className="text-right font-medium text-popover-foreground">
            {formatExactTokens(input)}
          </dd>
          {cacheRead > 0 ? (
            <>
              <dt>Cache read</dt>
              <dd className="text-right font-medium text-popover-foreground">
                {formatExactTokens(cacheRead)}
              </dd>
            </>
          ) : null}
          {cacheWrite > 0 ? (
            <>
              <dt>Cache write</dt>
              <dd className="text-right font-medium text-popover-foreground">
                {formatExactTokens(cacheWrite)}
              </dd>
            </>
          ) : null}
          <dt>Output</dt>
          <dd className="text-right font-medium text-popover-foreground">
            {formatExactTokens(output)}
          </dd>
          <dt className="border-t border-border/70 pt-1">Total processed</dt>
          <dd className="border-t border-border/70 pt-1 text-right font-semibold text-popover-foreground">
            {formatExactTokens(total)}
          </dd>
          {cacheRead > 0 ? (
            <>
              <dt>Prompt cached</dt>
              <dd className="text-right font-medium text-popover-foreground">{cacheRate}%</dd>
            </>
          ) : null}
        </dl>
      </section>
      <p className="border-t border-border/70 pt-2">
        Provider-reported totals across all model calls folded into this reply.
      </p>
    </div>
  );

  return (
    <ComposerActionTooltip
      icon={<Gauge className="h-4 w-4" />}
      title="Token usage"
      description={details}
      badge={cacheRead > 0 ? "Cache hit" : cacheWrite > 0 ? "Cache write" : undefined}
      panelClassName="w-80"
    >
      <span
        tabIndex={0}
        aria-label={`Token usage: ${formatExactTokens(total)} total${cacheSummary ? `, ${cacheSummary}` : ""}`}
        className="inline-flex cursor-help items-center gap-1 rounded-sm tabular-nums outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <span>{formatTokenCount(total)} tokens</span>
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
}: {
  model?: string;
  provider?: string;
  usage?: AssistantMessageUsage;
}) {
  const hasUsage = usage && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite]
    .some((value) => tokenValue(value) > 0);
  if (!model && !hasUsage) return null;

  return (
    <>
      {model ? (
        <>
          <span aria-hidden="true">·</span>
          <ModelDetails model={model} provider={provider} />
        </>
      ) : null}
      {hasUsage && usage ? (
        <>
          <span aria-hidden="true">·</span>
          <UsageDetails usage={usage} />
        </>
      ) : null}
    </>
  );
}
