import { Button } from "@/components/ui/button";
import { useDelayedTrue } from "@/hooks/useDelayedTrue";
import { DelayedViewerLoader, VIEWER_LOADER_DELAY_MS } from "./ViewerLoading";

/**
 * What stands where the wave will be while an audio file loads: the viewers' own loader, with how much has arrived when
 * the size is known. A long recording is downloaded whole and decoded before it can play, and an empty wave over greyed
 * buttons did not say so.
 */
export function AudioLoading({ percent }: { percent: number | null }) {
  const shown = useDelayedTrue(true, VIEWER_LOADER_DELAY_MS);
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-4">
      <DelayedViewerLoader size="2.5rem" label="Loading audio" />
      {shown ? (
        <p className="viewer-loader-reveal text-sm tabular-nums text-muted-foreground">
          {percent === null ? "Loading audio…" : `Loading audio… ${percent}%`}
        </p>
      ) : null}
    </div>
  );
}

/** The audio could not be downloaded or decoded: said in the wave's place, with a way to try again. */
export function AudioLoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <p className="text-sm text-destructive">The audio couldn't be loaded.</p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </div>
  );
}
