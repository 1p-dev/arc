import { useCallback, useState } from "react";
import { Check, Copy, Loader2, Sparkles } from "lucide-react";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import type { CompactionCompletion } from "@/lib/compaction-episode";
import { formatExactTokens, type CompactionReport } from "@/lib/compaction-report";

/**
 * The expanded result of a compaction: the reduction figures off the completed
 * lifecycle entry and the durable history report, with its copy action. The
 * loading and the matching live in `lib/compaction-report.ts`; the boundary
 * divider and the episode component both render this body.
 */

function describeHistoryStatus(completion: CompactionCompletion): string | null {
  if (completion.reportStatus === "reportless") return "Not recorded";
  if (completion.reportStatus !== "persisted") return null;
  if (completion.reportIndexed === true) return "Saved and searchable";
  if (completion.reportIndexed === false) return "Saved; search indexing not confirmed";
  return "Saved";
}

export function CompactionReportBody({
  completion,
  loading,
  error,
  data,
}: {
  completion?: CompactionCompletion;
  loading: boolean;
  error: string | null;
  data: CompactionReport | null;
}) {
  const [copied, setCopied] = useState(false);
  const copySummary = useCallback(() => {
    if (!data?.summary) return;
    navigator.clipboard.writeText(data.summary);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [data]);

  const reduction = completion?.reduction;
  const historyStatus = completion ? describeHistoryStatus(completion) : null;
  const hasResultDetails = Boolean(reduction || historyStatus);

  return (
    <div className="w-full max-w-[680px] rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
      {hasResultDetails && (
        <section
          aria-label="Compaction result"
          className="mb-2 border-b border-border/70 pb-2"
        >
          <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            Compaction result
          </div>
          <dl className="mt-1.5 grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-3">
            {reduction && (
              <>
                <div>
                  <dt className="text-muted-foreground">Older context</dt>
                  <dd className="font-medium tabular-nums text-foreground">
                    {`~${formatExactTokens(reduction.sourcePrefixTokens)} → ~${formatExactTokens(reduction.replacementTokens)} tokens`}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">Saved</dt>
                  <dd className="font-medium tabular-nums text-foreground">
                    ~{formatExactTokens(reduction.savingsTokens)} tokens
                  </dd>
                </div>
              </>
            )}
            {historyStatus && (
              <div>
                <dt className="text-muted-foreground">History summary</dt>
                <dd className="font-medium text-foreground">{historyStatus}</dd>
              </div>
            )}
          </dl>
          {reduction && (
            <p className="mt-1.5 text-[11px] leading-relaxed text-muted-foreground">
              Estimated figures compare only the older context replaced by the continuation
              checkpoint. The retained recent conversation and base prompt are outside this
              comparison.
            </p>
          )}
        </section>
      )}
      {loading && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3 w-3 animate-spin" /> Loading compaction history…
        </div>
      )}
      {error && !loading && (
        <div className="text-xs text-[hsl(var(--status-warn))]">{error}</div>
      )}
      {data && !loading && !error && (
        <>
          <div className="mb-1.5 flex items-center justify-between gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <span className="flex items-center gap-1.5">
              <Sparkles className="h-3 w-3" />
              Compaction history
            </span>
            {data.summary && (
              <button
                type="button"
                onClick={copySummary}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 normal-case tracking-normal
                           text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                title="Copy history summary"
              >
                {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                {copied ? "Copied" : "Copy"}
              </button>
            )}
          </div>
          {data.summary ? (
            // The shared markdown component renders at `prose-base` (16 px),
            // which is two steps above everything around it here. One step
            // down, scoped to this panel: the size alone, so the prose keeps
            // its own relaxed leading and its own heading scale.
            <div className="max-h-[420px] overflow-y-auto pr-1 [&_.prose]:text-[0.875rem]">
              <MarkdownText text={data.summary} />
            </div>
          ) : (
            <div className="text-xs text-muted-foreground">
              No compaction history is recorded for this compaction.
            </div>
          )}
        </>
      )}
    </div>
  );
}
