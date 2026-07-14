import { useCallback, useId, useState } from "react";
import { FoldVertical, ChevronDown, Loader2, Sparkles, Copy, Check } from "lucide-react";
import { useGateway } from "@/gateway/hooks";
import { useChatComposer } from "@/components/assistant-ui/AgentRuntimeProvider";
import { MarkdownText } from "@/components/assistant-ui/thread/markdown";

interface CompactionDividerProps {
  /** Compaction entry id from the gateway marker; used to fetch its summary. */
  entryId?: string;
  animateEntrance?: boolean;
}

interface CompactionData {
  summary: string;
  tokensBefore: number | null;
  auto: boolean;
}

/** Format a token count compactly: 195835 -> "196k", 4100 -> "4.1k". */
function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** A thin repeating sine wave that fills its container width. Shared by the
 *  compaction and model-switch dividers. */
export function Squiggle({ animate = false }: { animate?: boolean }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg
      className={`h-2 flex-1 text-border ${animate ? "squiggle-zoom-in" : ""}`}
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <pattern id={id} width="12" height="8" patternUnits="userSpaceOnUse">
          <path
            d="M0 4 Q 3 0 6 4 T 12 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.25"
          />
        </pattern>
      </defs>
      <rect width="100%" height="8" fill={`url(#${id})`} />
    </svg>
  );
}

/**
 * Visual divider drawn where the gateway compacted the conversation. The
 * gateway emits a lightweight `__openclaw.kind:"compaction"` marker (entry id
 * only); the summary is fetched lazily via the `compaction.summary` plugin RPC
 * when the user expands the divider, so we never bloat chat.history with the
 * (often 10k+ char) summary text.
 */
export function CompactionDivider({ entryId, animateEntrance = false }: CompactionDividerProps) {
  const gw = useGateway();
  const { sessionKey } = useChatComposer();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<CompactionData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const copySummary = useCallback(() => {
    if (!data?.summary) return;
    navigator.clipboard.writeText(data.summary);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }, [data]);

  const fetchSummary = useCallback(async () => {
    if (data || loading) return;
    setLoading(true);
    setError(null);
    try {
      const res = await gw.request("compaction.summary", { sessionKey, entryId });
      if (res.ok) {
        const p = res.payload as Partial<CompactionData>;
        setData({
          summary: typeof p.summary === "string" ? p.summary : "",
          tokensBefore: typeof p.tokensBefore === "number" ? p.tokensBefore : null,
          auto: p.auto === true,
        });
      } else {
        const p = res.payload as { error?: string } | undefined;
        setError(p?.error ?? "Could not load summary");
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load summary");
    } finally {
      setLoading(false);
    }
  }, [gw, sessionKey, entryId, data, loading]);

  const toggle = useCallback(() => {
    setExpanded((prev) => {
      const next = !prev;
      if (next) void fetchSummary();
      return next;
    });
  }, [fetchSummary]);

  const tokenLabel =
    data?.tokensBefore != null ? `${formatTokens(data.tokensBefore)} tokens summarised` : null;

  return (
    <div className="flex w-full flex-col items-center gap-1.5 py-1">
      <div className="flex w-full items-center gap-2 text-muted-foreground/50">
        <Squiggle animate={animateEntrance} />
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border
                     bg-card px-2.5 py-1 text-[11px] font-medium text-muted-foreground
                     transition-colors hover:bg-accent hover:text-foreground"
          title="Conversation history was compacted here"
        >
          <FoldVertical className="h-3 w-3" />
          <span>Context compacted</span>
          {data?.auto && (
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[9px] uppercase tracking-wide opacity-70">
              auto
            </span>
          )}
          {tokenLabel && <span className="opacity-70">· {tokenLabel}</span>}
          <ChevronDown
            className={`h-3 w-3 transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </button>
        <Squiggle animate={animateEntrance} />
      </div>

      {expanded && (
        <div className="w-full max-w-[680px] rounded-lg border border-border bg-muted/30 px-3 py-2 text-sm">
          {loading && (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-3 w-3 animate-spin" /> Loading summary…
            </div>
          )}
          {error && !loading && (
            <div className="text-xs text-[hsl(var(--status-warn))]">{error}</div>
          )}
          {data && !loading && !error && (
            <>
              <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                <span className="flex items-center gap-1.5">
                  <Sparkles className="h-3 w-3" />
                  Compaction summary
                </span>
                {data.summary && (
                  <button
                    type="button"
                    onClick={copySummary}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 normal-case tracking-normal
                               text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    title="Copy summary"
                  >
                    {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    {copied ? "Copied" : "Copy"}
                  </button>
                )}
              </div>
              {data.summary ? (
                <div className="max-h-[420px] overflow-y-auto pr-1">
                  <MarkdownText text={data.summary} />
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">No summary recorded for this compaction.</div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
