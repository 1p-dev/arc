import { History } from "lucide-react";
import { PanelBandControls, PANEL_BAND_BUTTON, usePanelControlsSlot } from "@/components/panels/panel-controls-slot";
import { PeerText } from "./PeerText";

/**
 * A shared file's controls on its tab's band: "Shared by <installation>" on a
 * member's copy, and Sends, which opens the sends list. Portalled into the
 * visible tab's band; a hidden tab's slot is inert.
 */
export function FileTabBandControls({ sharedBy, onSends }: { sharedBy: string | null; onSends: () => void }) {
  const slot = usePanelControlsSlot();
  return (
    <PanelBandControls slot={slot ?? null}>
      {sharedBy ? (
        <span data-share-shared-by className="max-w-[12rem] truncate px-1 text-xs text-muted-foreground">
          Shared by <PeerText value={sharedBy} />
        </span>
      ) : null}
      <button type="button" onClick={onSends} className={PANEL_BAND_BUTTON} title="Sends" aria-label="Sends">
        <History className="h-4 w-4" aria-hidden="true" />
      </button>
    </PanelBandControls>
  );
}

