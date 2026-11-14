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
import { cn } from "@/lib/utils";

/** The model a provider uses for a voice job: its saved pick, else the catalogue's default. */
function voiceModelInUse(provider: PurposeProvider): PurposeRow | undefined {
  const id = provider.current?.row ?? provider.default;
  return provider.rows.find((row) => row.id === id) ?? provider.rows[0];
}

/**
 * One provider's model for a voice job, chosen on its row (the routing
 * experience, frame 5: "Voice model: [gpt-4o-mini-tts >]"). A quiet chip that
 * opens a menu of the provider's models, the catalogue's default marked; a
 * choice saves at once, as the effort button does. Choosing the default goes
 * back to following the catalogue (the page writes that).
 */
export function VoiceModelButton({
  label,
  providerName,
  provider,
  saving,
  onPick,
}: {
  /** What the model does here: "Voice model", "Listens with". */
  label: string;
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
            "h-8 min-w-0 max-w-full gap-1 rounded-full px-3 text-xs text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-60 aria-expanded:bg-accent [@media(pointer:coarse)]:min-h-11",
          )}
        >
          <span className="shrink-0 text-muted-foreground">{label}</span>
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
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
