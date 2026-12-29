import { useCallback, useId, useState, type ReactNode } from "react";
import { Check, Copy, Loader2, Sparkles } from "lucide-react";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";
import { Button } from "@/components/ui/button";
import { noticeClassName } from "@/components/ui/notice";
import { cn } from "@/lib/utils";
import type { CompactionCompletion } from "@/lib/compaction-episode";
import type { CompactionReport } from "@/lib/compaction-report";
import { formatExactTokens } from "@/lib/exact-tokens";

/**
 * The expanded result of a compaction: the reduction figures off the completed
 * lifecycle entry and the durable history report, with its copy action. The
 * loading and the matching live in `lib/compaction-report.ts`; the boundary
 * divider and the episode component both render this body.
 *
 * It is one card on the common notice surface (the surface tier's shadow, no
 * grey fill and no border), with its two sections set apart by a hairline and
 * spacing, never by a box of their own.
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
  startedBy,
  loading,
  error,
  data,
}: {
  completion?: CompactionCompletion;
  /** What started the compaction, in words (`lib/compaction-starter.ts`); nothing when no one says. */
  startedBy?: string | null;
  loading: boolean;
  error: string | null;
  data: CompactionReport | null;
}) {
  const [copied, setCopied] = useState(false);
  const resultHeadingId = useId();
  const historyHeadingId = useId();
  const copySummary = useCallback(() => {
    if (!data?.summary) return;
    navigator.clipboard.writeText(data.summary);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [data]);

  const reduction = completion?.reduction;
  const historyStatus = completion ? describeHistoryStatus(completion) : null;
  const hasResultDetails = Boolean(reduction || historyStatus || startedBy);

  return (
    <div className={cn(noticeClassName(undefined, false), "compaction-card flex w-full max-w-[680px] flex-col gap-3 px-3.5 py-3 text-xs")}>
      {hasResultDetails && (
        <section aria-labelledby={resultHeadingId}>
          <PanelHeading id={resultHeadingId}>Compaction result</PanelHeading>
          <dl className="mt-2 grid gap-x-4 gap-y-2 sm:grid-cols-3">
            {startedBy && (
              <div data-compaction-started-by>
                <dt className="text-muted-foreground">What started it</dt>
                <dd className="font-medium text-foreground">{startedBy}</dd>
              </div>
            )}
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
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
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
        <div className="text-xs text-[hsl(var(--tone-warning-fg))]">{error}</div>
      )}
      {data && !loading && !error && (
        <section
          aria-labelledby={historyHeadingId}
          className={cn(hasResultDetails && "border-t border-border pt-3")}
        >
          <PanelHeading
            id={historyHeadingId}
            icon={<Sparkles className="h-3 w-3" />}
            action={
              data.summary && (
                <Button
                  type="button"
                  variant="ghost"
                  onClick={copySummary}
                  title="Copy history summary"
                  className="-my-1 -mr-1.5 h-7 gap-1.5 px-2 text-xs font-medium normal-case tracking-normal text-muted-foreground hover:text-foreground"
                >
                  {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                  {copied ? "Copied" : "Copy"}
                </Button>
              )
            }
          >
            Compaction history
          </PanelHeading>
          {data.summary ? (
            // The shared markdown component renders at `prose-base` (16 px),
            // which is two steps above everything around it here, and its
            // headings at 24 px, louder than the panel's own. Scoped to this
            // panel: the body one step down and the headings to 16 px with
            // room above, so the summary reads under the section heading
            // rather than over it.
            <div
              className="mt-2 max-h-[420px] overflow-y-auto pr-1 [&_.prose]:text-[0.875rem]
                         [&_.prose_:is(h1,h2,h3)]:mt-4 [&_.prose_:is(h1,h2,h3)]:text-base [&_.prose_:is(h1,h2,h3):first-child]:mt-0"
            >
              <MarkdownText text={data.summary} />
            </div>
          ) : (
            <div className="mt-2 text-xs text-muted-foreground">
              No compaction history is recorded for this compaction.
            </div>
          )}
        </section>
      )}
    </div>
  );
}

/** The small-caps line that heads a section of the panel, with an optional icon and an action at the right. */
function PanelHeading({
  id,
  children,
  icon,
  action,
}: {
  id: string;
  children: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex min-h-5 items-center justify-between gap-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
      <h3 id={id} className="flex items-center gap-1.5">
        {icon}
        {children}
      </h3>
      {action}
    </div>
  );
}
