import { useCallback, useEffect, useId, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, RefreshCw, Smartphone } from "lucide-react";

import { StatusBarStyleLook } from "@/components/settings/StatusBarStyleLook";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { copyText } from "@/lib/copy-text";
import { readViewportFacts, type ViewportFacts } from "@/lib/viewport-facts";
import { formatViewportFacts, px, viewportFactGroups } from "@/lib/viewport-facts-text";

/**
 * The facts, read before the first paint and again whenever the screen can
 * have changed: a resize, a turn, the keyboard or the browser's bars (the
 * visual viewport), the display mode or the phone's light or dark setting, and
 * the app's theme class on `<html>`. Measures once per frame at most.
 */
function useViewportFacts(): [ViewportFacts | null, () => void] {
  const [facts, setFacts] = useState<ViewportFacts | null>(null);
  const measure = useCallback(() => setFacts(readViewportFacts()), []);

  useLayoutEffect(() => measure(), [measure]);

  useEffect(() => {
    let frame = 0;
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const vv = window.visualViewport;
    window.addEventListener("resize", schedule);
    window.addEventListener("orientationchange", schedule);
    vv?.addEventListener("resize", schedule);
    vv?.addEventListener("scroll", schedule);
    const queries = ["(display-mode: standalone)", "(prefers-color-scheme: dark)"].map((query) => window.matchMedia(query));
    queries.forEach((query) => query.addEventListener?.("change", schedule));
    const observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    // Once more after the page has laid out around the card.
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("orientationchange", schedule);
      vv?.removeEventListener("resize", schedule);
      vv?.removeEventListener("scroll", schedule);
      queries.forEach((query) => query.removeEventListener?.("change", schedule));
      observer.disconnect();
    };
  }, [measure]);

  return [facts, measure];
}

/**
 * For a screenshot: a red line round a fixed `inset: 0` box, so the picture
 * shows where the page's box ends against the screen's own edges, and dashed
 * lines at the measured safe-area insets. Drawn over everything, the strip
 * under the clock included, and it takes no presses.
 */
function EdgeMarks({ insets }: { insets: ViewportFacts["insets"] }) {
  return createPortal(
    <div
      aria-hidden="true"
      data-viewport-edge-marks
      className="pointer-events-none fixed inset-0 z-[2147483647] outline outline-2 -outline-offset-2 outline-destructive"
    >
      <div className="absolute inset-x-0 border-b border-dashed border-destructive" style={{ top: insets.top }} />
      <div className="absolute inset-x-0 border-t border-dashed border-destructive" style={{ bottom: insets.bottom }} />
      <span
        className="absolute left-1/2 -translate-x-1/2 whitespace-nowrap rounded bg-background px-1.5 text-[10px] font-medium text-destructive"
        style={{ bottom: insets.bottom + 4 }}
      >
        Red: a fixed inset: 0 box. Dashed: the insets, top {px(insets.top)}, bottom {px(insets.bottom)}
      </span>
    </div>,
    document.body,
  );
}

/**
 * The Viewport card on Development Testing: what this screen reports about its
 * size, its safe areas and how the page runs, for reading on a real phone
 * (private-repo/1p/plans/mobile-shell/, phase 1). The numbers decide where
 * the phone's frame takes its height; the look under them decides the iPhone's
 * status-bar style.
 */
export function ViewportFactsCard() {
  const edgesId = useId();
  const [facts, measure] = useViewportFacts();
  const [edges, setEdges] = useState(false);

  return (
    <Card data-viewport-facts>
      <CardHeader>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Smartphone className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              Viewport
            </CardTitle>
            <CardDescription className="mt-1 max-w-2xl">
              What this screen reports about its size, its safe areas and how the page runs, read live. Open it on the phone.
            </CardDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={measure}>
              <RefreshCw aria-hidden="true" />
              Measure again
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={!facts}
              onClick={() => facts && copyText(formatViewportFacts(facts), "Viewport facts")}
            >
              <Copy aria-hidden="true" />
              Copy
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex items-center gap-3">
          <Switch id={edgesId} checked={edges} onCheckedChange={setEdges} />
          <Label htmlFor={edgesId}>Mark the edges</Label>
        </div>
        {facts ? (
          <div className="grid gap-x-8 gap-y-5 sm:grid-cols-2">
            {viewportFactGroups(facts).map((group) => (
              <section key={group.title} aria-label={group.title}>
                <h3 className="text-xs font-medium text-muted-foreground">{group.title}</h3>
                <dl className="mt-1.5">
                  {group.rows.map((row) => (
                    <div key={row.label} className="flex items-baseline justify-between gap-4 border-t border-border py-1.5 first:border-t-0">
                      <dt className="text-sm text-muted-foreground">{row.label}</dt>
                      <dd className="min-w-0 break-words text-right text-sm font-medium tabular-nums text-foreground">{row.value}</dd>
                    </div>
                  ))}
                </dl>
              </section>
            ))}
          </div>
        ) : null}
        {facts ? <p className="break-all text-xs text-muted-foreground">{facts.userAgent}</p> : null}
        <StatusBarStyleLook address={facts?.address ?? ""} onChange={measure} />
      </CardContent>
      {edges && facts ? <EdgeMarks insets={facts.insets} /> : null}
    </Card>
  );
}
