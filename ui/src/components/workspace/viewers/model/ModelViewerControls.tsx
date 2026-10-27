import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { Box, FileOutput, Minus, Plus, Rotate3d, Sun } from "lucide-react";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { MODEL_EXPORT_FORMATS, type ModelExportId } from "./model-export";
import { O3DV_ENVIRONMENTS } from "./o3dv-assets";
import {
  MAX_BRIGHTNESS,
  MIN_BRIGHTNESS,
  STANDARD_VIEWS,
  type ModelViewSettings,
  type StandardViewId,
} from "./model-scene";

/**
 * The 3D viewer's controls: lighting, edges, view and export. On the panel band when the viewer is in a tab (the
 * band's controls slot, first among the file's own controls), else on the viewer's own top right corner (the Sidekick
 * viewer window). `slot` is `null` while the tab is hidden, and then nothing is drawn.
 */
interface ModelViewerControlsProps {
  slot: HTMLElement | null | undefined;
  settings: ModelViewSettings;
  onChange: (next: ModelViewSettings) => void;
  onFit: () => void;
  onView: (id: StandardViewId) => void;
  onExport: (id: ModelExportId) => void;
  exporting: boolean;
}

/** The band's menus hang from their trigger by the nub, as the file's own menu does. */
const MENU_PROPS = { align: "end", arrow: true, arrowPadding: 14 } as const;

const BRIGHTNESS_STEP = 0.25;

function stepBrightness(value: number, direction: 1 | -1): number {
  const next = Math.round((value + direction * BRIGHTNESS_STEP) / BRIGHTNESS_STEP) * BRIGHTNESS_STEP;
  return Math.min(MAX_BRIGHTNESS, Math.max(MIN_BRIGHTNESS, next));
}

export function ModelViewerControls({ slot, settings, onChange, onFit, onView, onExport, exporting }: ModelViewerControlsProps) {
  if (slot === null) return null;
  const set = (patch: Partial<ModelViewSettings>) => onChange({ ...settings, ...patch });
  // Brightness steps keep the menu open: each press is one more look at the model.
  const keepOpen = (event: Event) => event.preventDefault();

  const controls = (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={PANEL_BAND_BUTTON} title="Lighting" aria-label="Lighting">
            <Sun className="h-4 w-4" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent {...MENU_PROPS} className="w-60">
          <DropdownMenuLabel>Environment</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={settings.environment}
            onValueChange={(value) => set({ environment: value as ModelViewSettings["environment"] })}
          >
            <DropdownMenuRadioItem value="none">None</DropdownMenuRadioItem>
            {O3DV_ENVIRONMENTS.map((environment) => (
              <DropdownMenuRadioItem key={environment.id} value={environment.id}>
                {environment.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
          <DropdownMenuCheckboxItem
            checked={settings.environmentBackground}
            disabled={settings.environment === "none"}
            onCheckedChange={(checked) => set({ environmentBackground: checked === true })}
            onSelect={keepOpen}
          >
            Show behind the model
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>Brightness {Math.round(settings.brightness * 100)}%</DropdownMenuLabel>
          <div className="flex items-center gap-1 px-1 pb-1">
            <DropdownMenuItem
              className="flex-1 justify-center"
              disabled={settings.brightness <= MIN_BRIGHTNESS}
              onSelect={(event) => {
                keepOpen(event);
                set({ brightness: stepBrightness(settings.brightness, -1) });
              }}
              aria-label="Darker"
            >
              <Minus className="h-4 w-4" aria-hidden="true" />
            </DropdownMenuItem>
            <DropdownMenuItem
              className="flex-1 justify-center"
              onSelect={(event) => {
                keepOpen(event);
                set({ brightness: 1 });
              }}
            >
              Reset
            </DropdownMenuItem>
            <DropdownMenuItem
              className="flex-1 justify-center"
              disabled={settings.brightness >= MAX_BRIGHTNESS}
              onSelect={(event) => {
                keepOpen(event);
                set({ brightness: stepBrightness(settings.brightness, 1) });
              }}
              aria-label="Brighter"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
            </DropdownMenuItem>
          </div>
          <p className="px-2 pb-1 text-[10px] leading-snug text-muted-foreground">
            The environment lights glTF and FBX materials. Maps by Emil Persson (Humus), CC BY 3.0.
          </p>
        </DropdownMenuContent>
      </DropdownMenu>
      <button
        type="button"
        onClick={() => set({ edges: !settings.edges })}
        className={PANEL_BAND_BUTTON}
        title={settings.edges ? "Hide edges" : "Show edges"}
        aria-label="Edges"
        aria-pressed={settings.edges}
      >
        <Box className={cn("h-4 w-4", settings.edges && "text-foreground")} aria-hidden="true" />
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={PANEL_BAND_BUTTON} title="View" aria-label="View">
            <Rotate3d className="h-4 w-4" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent {...MENU_PROPS} className="w-48">
          <DropdownMenuItem onSelect={onFit}>Fit to view</DropdownMenuItem>
          <DropdownMenuSeparator />
          {STANDARD_VIEWS.map((view) => (
            <DropdownMenuItem key={view.id} onSelect={() => onView(view.id)}>
              {view.label}
            </DropdownMenuItem>
          ))}
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup
            value={settings.projection}
            onValueChange={(value) => set({ projection: value === "orthographic" ? "orthographic" : "perspective" })}
          >
            <DropdownMenuRadioItem value="perspective">Perspective</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="orthographic">Orthographic</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className={PANEL_BAND_BUTTON} title="Export" aria-label="Export" disabled={exporting}>
            <FileOutput className="h-4 w-4" aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent {...MENU_PROPS} className="w-48">
          <DropdownMenuLabel>Download as</DropdownMenuLabel>
          {MODEL_EXPORT_FORMATS.map((format) => (
            <DropdownMenuItem key={format.id} onSelect={() => onExport(format.id)}>
              {format.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );

  if (slot === undefined) {
    return (
      <div className="absolute right-3 top-3 z-10 flex items-center gap-1 rounded-full bg-card p-1 shadow-floating">{controls}</div>
    );
  }
  return createPortal(<BandGroup>{controls}</BandGroup>, slot);
}

/** First on the band, before the file's own controls, with a hairline between the two groups. */
function BandGroup({ children }: { children: ReactNode }) {
  return (
    <div data-model-viewer-controls="" className="order-first flex items-center gap-1">
      {children}
      <span aria-hidden="true" className="mx-1 h-4 w-px bg-border" />
    </div>
  );
}
