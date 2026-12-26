import { ChevronDown } from "lucide-react";
import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { PurposeProvider, PurposeRow } from "@/gateway/modelPurposesApi";
import { speaksOnLiveCalls, voiceModelInUse } from "@/components/settings/model-lists/voice-model-rows";
import { cn } from "@/lib/utils";

/**
 * One provider's model for a voice job, chosen on its row: a quiet chip that opens a menu of the provider's models, the
 * catalogue's default marked; a choice saves at once. Choosing the default goes back to following the catalogue (the
 * page writes that). A spoken-reply model a live call cannot speak with says so in the menu.
 */
export function VoiceModelButton({
  label,
  showLabel = false,
  providerName,
  provider,
  saving,
  onPick,
}: {
  /** What the model does here: "Voice model", "Listens with". */
  label: string;
  /**
   * Draws the label on the chip, where the model's name alone would not say what it is for. A phone's row has room for the
   * name only; the button's accessible name keeps the label.
   */
  showLabel?: boolean;
  /** The provider's name, for the button's accessible name. */
  providerName: string;
  provider: PurposeProvider;
  saving?: boolean;
  onPick: (row: PurposeRow) => void;
}) {
  const inUse = voiceModelInUse(provider);
  if (!inUse) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={saving}
          aria-label={`${label} for ${providerName}: ${inUse.name}`}
          data-voice-model={inUse.id}
          className={cn(
            CHIP_BASE,
            CHIP_NEUTRAL,
            "h-8 min-w-0 max-w-full shrink gap-1 rounded-full px-3 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 aria-expanded:bg-accent [@media(pointer:coarse)]:min-h-11",
          )}
        >
          {showLabel ? <span className="hidden shrink-0 text-muted-foreground sm:inline">{label}</span> : null}
          <span className="truncate font-semibold">{inUse.name}</span>
          <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 w-72 overflow-y-auto">
        <DropdownMenuLabel>
          {label}, {providerName}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={inUse.id}
          onValueChange={(id) => {
            const row = provider.rows.find((entry) => entry.id === id);
            if (row && row.id !== inUse.id) onPick(row);
          }}
        >
          {provider.rows.map((row) => (
            <DropdownMenuRadioItem key={row.id} value={row.id} className="flex-col items-start gap-0">
              <span className="flex w-full items-center gap-2">
                <span className="truncate">{row.name}</span>
                {row.id === provider.default ? <span className="ml-auto text-[11px] text-muted-foreground">Default</span> : null}
              </span>
              {row.tagline ? <span className="text-xs text-muted-foreground">{row.tagline}</span> : null}
              {speaksOnLiveCalls(row) ? null : (
                <span className="text-xs text-muted-foreground">Replies only: a live call cannot stream it</span>
              )}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
