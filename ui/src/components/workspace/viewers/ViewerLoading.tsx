import { PlayerOneLoader } from "@/components/PlayerOneLoader";

/**
 * A file viewer's loading state: the brand loader, centred in the pane, with
 * the label read out to a screen reader. It replaces the small spinner and
 * "Loading image..." line that sat in the top-left corner (operator,
 * 2026-10-16).
 */
export function ViewerLoading({ label }: { label: string }) {
  return (
    <div className="flex h-full min-h-40 w-full items-center justify-center py-16">
      <PlayerOneLoader size="2.5rem" label={label} />
    </div>
  );
}
