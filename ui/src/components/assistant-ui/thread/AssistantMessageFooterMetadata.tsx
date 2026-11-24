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
        // A name too long for a phone's footer is cut with an ellipsis rather
        // than left out; the tooltip and the label above carry it whole. The
        // pixel of end padding, taken back by the margin, keeps the last
        // glyph's antialiased edge inside the clip.
        className="-mr-px min-w-0 cursor-help truncate rounded-sm pr-px outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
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
  /** Cache reads as a whole percentage of all prompt tokens (`input`); 0 when nothing was read from the cache. */
  cachedPercent: number;
  /** Model calls folded into this reply (1 for a plain answer). */
  calls: number;
  /** The prompt the model last saw (the final call's input + cache read +
   *  cache write); null when the reply was one call, where `input` says it. */
  lastPrompt: number | null;
  /** Of that last prompt, what came from the cache. */
  lastCacheRead: number;
}

function resolveUsage(usage: AssistantMessageUsage): ResolvedUsage {
  const uncachedInput = tokenValue(usage.input);
  const output = tokenValue(usage.output);
  const cacheRead = tokenValue(usage.cacheRead);
  const cacheWrite = tokenValue(usage.cacheWrite);
  const input = uncachedInput + cacheRead + cacheWrite;
  const calls = Math.max(1, Math.floor(tokenValue(usage.calls)) || 1);
  const last = usage.last;
  const lastPrompt =
    calls > 1 && last
      ? tokenValue(last.input) + tokenValue(last.cacheRead) + tokenValue(last.cacheWrite)
      : null;
  return {
    input,
    directInput: uncachedInput,
    newInput: uncachedInput + cacheWrite,
    output,
    cacheRead,
    cacheWrite,
    total: input + output,
    cachedPercent: input > 0 && cacheRead > 0 ? Math.round((cacheRead / input) * 100) : 0,
    calls,
    lastPrompt,
    lastCacheRead: last ? tokenValue(last.cacheRead) : 0,
  };
}

function UsageBreakdown({
  usage,
  showCachedShare = false,
}: {
  usage: ResolvedUsage;
  /** The reply's own breakdown says what its "% cached" is a share of; the running total has no such figure. */
  showCachedShare?: boolean;
}) {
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
        {showCachedShare && usage.cacheRead > 0 ? (
          <>
            <dt className="text-popover-foreground/60">Cached</dt>
            <dd className="text-right font-medium text-popover-foreground">
              {usage.cachedPercent}% of {exactTokenFormatter.format(usage.input)} prompt tokens
            </dd>
          </>
        ) : null}
        {usage.calls > 1 ? (
          <>
            <dt className="text-popover-foreground/60">Model calls</dt>
            <dd className="text-right font-medium text-popover-foreground">{usage.calls}</dd>
          </>
        ) : null}
        {usage.lastPrompt != null ? (
          <>
            <dt className="text-popover-foreground/60">Last prompt</dt>
            <dd className="text-right font-medium text-popover-foreground">
              {formatExactTokens(usage.lastPrompt)}
              {usage.lastCacheRead > 0 ? ` (${formatExactTokens(usage.lastCacheRead)} cached)` : ""}
            </dd>
          </>
        ) : null}
      </dl>
    </>
  );
}

/** "· 5 calls" on the chip when a reply folded several model calls, so a
 *  summed input never reads as one prompt of that size. */
function CallsChip({ calls }: { calls: number }) {
  if (calls <= 1) return null;
  return (
    <>
      <span aria-hidden="true">·</span>
      <span>{calls} calls</span>
    </>
  );
}

function callsClause(calls: number): string {
  return calls > 1 ? `, across ${calls} model calls` : "";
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

  const cacheSummary = turn.cacheRead > 0 ? `${turn.cachedPercent}% cached` : null;
  const details = (
    <div className="space-y-2.5">
      <UsageBreakdown usage={turn} showCachedShare />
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
        aria-label={`Token usage: ${formatExactTokens(turn.newInput)} input and ${formatExactTokens(turn.output)} output${cacheSummary ? `, ${cacheSummary}` : ""}${callsClause(turn.calls)}`}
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
        <CallsChip calls={turn.calls} />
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

  const cacheSummary = turn.cacheRead > 0 ? `${turn.cachedPercent}% cached` : null;
  const turnHasCacheRead = turn.cacheRead > 0;
  const details = (
    <div className="space-y-2.5">
      <section aria-label="This reply">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          This reply
        </h3>
        <UsageBreakdown usage={turn} showCachedShare />
      </section>
      <section aria-label="Since last compaction" className="border-t border-border/70 pt-2">
        <h3 className="text-[10px] font-semibold uppercase tracking-wide text-popover-foreground/70">
          Since last compaction
        </h3>
        <UsageBreakdown usage={cumulative} />
      </section>
      <p className="border-t border-border/70 pt-2">
        Input is direct input plus cache writes
        {turn.calls > 1 ? `, summed over the reply's ${turn.calls} model calls` : ""}. Cache
        writes and reads use provider-specific rates; reads are usually cheaper. The first reply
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
        aria-label={`Token usage: ${formatExactTokens(turn.newInput)} input and ${formatExactTokens(turn.output)} output this reply${cacheSummary ? `, ${cacheSummary}` : ""}${callsClause(turn.calls)}; ${formatExactTokens(cumulative.newInput)} input and ${formatExactTokens(cumulative.output)} output since last compaction`}
        // Two columns of the footer line (.footer-meta-usage): the input, which
        // always shows, then the rest in whatever the line has left, as a line
        // of whole pieces (.fit-line). Its pixel of end padding, taken back by
        // the margin, keeps the last glyph's antialiased edge inside its clip.
        className="footer-meta-usage cursor-help rounded-sm tabular-nums outline-none transition-colors hover:text-foreground focus-visible:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        <FooterPiece>{formatTokenCount(turn.newInput)} in</FooterPiece>
        <span className="fit-line fit-line-after -mr-px h-4 pr-px">
          <FooterPiece>{formatTokenCount(turn.output)} out</FooterPiece>
          {cacheSummary ? <FooterPiece>{cacheSummary}</FooterPiece> : null}
          {turn.calls > 1 ? <FooterPiece>{turn.calls} calls</FooterPiece> : null}
        </span>
      </span>
    </ComposerActionTooltip>
  );
}

/** One piece of the reply footer's line with the separator before it, so the
 *  line can leave the piece out whole, separator and all (`.fit-line`). */
function FooterPiece({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      <span aria-hidden="true">·</span>
      <span>{children}</span>
    </span>
  );
}

/**
 * The model and token usage at the end of a reply's footer. On a narrow
 * screen they do not all fit beside the time, the steps and the actions menu
 * (DECISIONS 97). The line (.footer-meta) keeps both tooltips in reach: the
 * input always shows, the model's name takes what is left beside it and is cut
 * with an ellipsis when that is not enough, and the output, the cached share
 * and the calls follow in what the whole name leaves, each shown whole or left
 * out; the usage tooltip still holds every number. It shrinks before anything
 * else on the footer, so the menu after it always stays on screen. Its 2 px of
 * end padding, taken back by the margin, keeps a focus ring at its edge
 * visible.
 */
export function AssistantMessageFooterMetadata({
  model,
  alsoModels,
  provider,
  usage,
  usageAccounting,
}: {
  model?: string;
  /** A turn's footer: the models that answered before `model`, named in a tooltip. */
  alsoModels?: readonly string[];
  provider?: string;
  usage?: AssistantMessageUsage;
  usageAccounting?: AssistantMessageUsageAccounting;
}) {
  // The running total can be above zero while this reply's own usage is none (a coding harness's turn that made no
  // model call of Arc's): the footer then names the model alone, not "0 in, 0 out".
  const hasUsage =
    usage &&
    usageAccounting?.version === 1 &&
    resolveUsage(usage).total > 0 &&
    resolveUsage(usageAccounting.sinceCompaction).total > 0;
  if (!model && !hasUsage) return null;

  return (
    <span data-reply-footer-meta className="footer-meta -mr-0.5 h-5 pr-0.5">
      {model ? (
        // Its own column, which gives way to the input; the gap after it is
        // its margin, so a footer with no usage ends on the name.
        <span className={hasUsage ? "footer-meta-model mr-1" : "footer-meta-model"}>
          <span aria-hidden="true">·</span>
          <ModelDetails model={model} provider={provider} />
          {alsoModels && alsoModels.length > 0 ? (
            <span className="shrink-0" title={`Also answered: ${alsoModels.join(", ")}`} data-turn-models>
              +{alsoModels.length}
            </span>
          ) : null}
        </span>
      ) : null}
      {hasUsage && usage && usageAccounting ? (
        <UsageDetails usage={usage} accounting={usageAccounting} />
      ) : null}
    </span>
  );
}
