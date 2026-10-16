import { PlayerOneLoader } from "@/components/PlayerOneLoader";
import { useDelayedTrue } from "@/hooks/useDelayedTrue";

/**
 * How long a load must last before its loader appears. A file that loads
 * faster never shows one, so the pane does not blink (operator, 2026-10-16).
 */
export const VIEWER_LOADER_DELAY_MS = 300;

/**
 * The brand loader for a file viewer's load: nothing for the first
 * {@link VIEWER_LOADER_DELAY_MS}, then a quick fade in (`.viewer-loader-reveal`).
 * Mount it for exactly as long as the load lasts.
 */
export function DelayedViewerLoader({ size, label }: { size: string; label: string }) {
  const shown = useDelayedTrue(true, VIEWER_LOADER_DELAY_MS);
  return shown ? <PlayerOneLoader size={size} label={label} className="viewer-loader-reveal" /> : null;
}

/**
 * A file viewer's loading state: the brand loader, centred in the pane, with
 * the label read out to a screen reader. It replaces the small spinner and
 * "Loading image..." line that sat in the top-left corner (operator,
 * 2026-10-16). The pane keeps its size while the loader waits to appear.
 */
export function ViewerLoading({ label }: { label: string }) {
  return (
    <div className="flex h-full min-h-40 w-full items-center justify-center py-16">
      <DelayedViewerLoader size="2.5rem" label={label} />
    </div>
  );
}
