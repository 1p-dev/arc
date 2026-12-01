/**
 * The face of one tile in the provider panel's strip (private-repo/1p/plans/ui-shell/ B61, redrawn 2026-11-14,
 * `provider-tiles-mock.html`): three rows, centred. The logo and the account's name, with a mark only for an
 * exception (the unread alert dot, or the crossed speaker when the alerts are muted for good); the state as one
 * value ("42%", "Paused", "Idle", "Signed out"); and under it the most-used limit's meter, or the small line a state
 * needs ("back in 1d 18h", "last 24 hours"). The tile itself (the strip's trigger) lays the rows out and carries the
 * alert red, which the value takes; the name and the small line keep their own tones, so the red is a red value and
 * a red meter, never a red box.
 */
import type { ReactNode } from "react";
import { VolumeX } from "lucide-react";
import { ProviderLogo } from "@/components/ProviderLogo";
import { usageBarColor } from "@/components/UsageBar";
import { AnthropicBurst, OpenAISwirl } from "@/components/icons/ProviderIcons";
import type { ProviderUsageSnapshot } from "@/gateway/jobsApi";
import type { ProviderAlertMuteMode } from "@/lib/provider-alert-mutes";
import { PROVIDER_LOGOS } from "@/lib/providerLogos";
import { cn } from "@/lib/utils";
import { headerChipProviderId, type HeaderChip, type HeaderStatusTab } from "./header-chips";
import { tileCaptionText, tileValueIsQuiet, tileValueText, type HeaderTileState } from "./tile-state";

function companyGlyph(company: string, fallbackName: string): ReactNode {
  const id = company.toLowerCase();
  if (id === "anthropic") {
    return <AnthropicBurst className="h-3.5 w-3.5 shrink-0 text-[#D97757]" />;
  }
  if (id === "openai") {
    return <OpenAISwirl className="h-3.5 w-3.5 shrink-0" />;
  }
  if (id === "google") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-white ring-1 ring-border/70">
        <img src="/google-logo.png" alt="" aria-hidden className="h-3 w-3 object-contain" />
      </span>
    );
  }
  if (id === "xai") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-neutral-950">
        <img src="/grok-logo.png" alt="" aria-hidden className="h-3.5 w-3.5 object-contain" />
      </span>
    );
  }
  if (id === "moonshot" || id === "kimi") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-neutral-950">
        <img src="/provider-logos/kimi.svg" alt="" aria-hidden className="h-3.5 w-3.5 object-contain" />
      </span>
    );
  }
  return <ProviderLogo providerId={company} name={fallbackName} className="h-3.5 w-3.5 rounded-sm text-[7px]" />;
}

export function ProviderStatusGlyph({
  family,
  providerId,
  usageKind,
  company,
}: {
  family: HeaderChip["family"];
  providerId?: string;
  usageKind?: ProviderUsageSnapshot["usageKind"];
  company?: string;
}) {
  if (family === "Router" || usageKind === "router-accounts") {
    if (company) {
      return companyGlyph(company, family || company);
    }
    // A router's own logo from the shared brand map (CLIProxyAPI's), else its initials.
    return (
      <ProviderLogo
        providerId={providerId}
        name={providerId ?? "Router"}
        className="h-3.5 w-3.5 rounded-sm text-[7px]"
      />
    );
  }
  if (usageKind === "cpa-key-billing") {
    const logo = providerId ? PROVIDER_LOGOS[providerId] : undefined;
    if (logo) {
      // Keep the bare brand image without adding a white plate/ring around full-bleed marks (e.g. Player One).
      return (
        <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm">
          <img src={logo.src} alt="" aria-hidden className="h-3.5 w-3.5 object-contain" />
        </span>
      );
    }
    return (
      <ProviderLogo
        providerId={providerId}
        name={family || providerId || "Provider"}
        className="h-3.5 w-3.5 rounded-sm text-[7px]"
      />
    );
  }
  if (family === "Claude") {
    return <AnthropicBurst className="h-3.5 w-3.5 shrink-0 text-[#D97757]" />;
  }
  if (family === "ChatGPT") {
    return <OpenAISwirl className="h-3.5 w-3.5 shrink-0" />;
  }
  if (family === "Ollama") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-white ring-1 ring-border/70">
        <img src="/ollama-logo.png" alt="" aria-hidden className="h-3 w-3 object-contain" />
      </span>
    );
  }
  if (family === "Google") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-white ring-1 ring-border/70">
        <img src="/google-logo.png" alt="" aria-hidden className="h-3 w-3 object-contain" />
      </span>
    );
  }
  if (family === "Kimi Code" || family === "Kimi API") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-neutral-950">
        <img src="/provider-logos/kimi.svg" alt="" aria-hidden className="h-3.5 w-3.5 object-contain" />
      </span>
    );
  }
  if (family === "Grok") {
    return (
      <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-neutral-950">
        <img src="/grok-logo.png" alt="" aria-hidden className="h-3.5 w-3.5 object-contain" />
      </span>
    );
  }
  return (
    <ProviderLogo
      providerId={providerId}
      name={family || providerId || "Provider"}
      className="h-3.5 w-3.5 rounded-sm text-[7px]"
    />
  );
}

/**
 * The three rows every tile shares, Background services' included, so every value sits on one line whatever the
 * tile holds. `bottom` is the third row's content (a meter, a small line, or nothing), always 12px tall.
 */
export function StatusTileRows({
  glyph,
  name,
  via,
  selected,
  mark,
  value,
  quiet = false,
  bottom,
}: {
  glyph: ReactNode;
  name: string;
  /** Optional quiet origin line under the name (e.g. "via CLIProxyAPI" on a router family tile). */
  via?: string;
  selected: boolean;
  mark?: ReactNode;
  value: string;
  quiet?: boolean;
  bottom?: ReactNode;
}) {
  return (
    <>
      {via ? (
        <span className="flex max-w-full flex-col items-center">
          <span className="flex h-[15px] max-w-full items-center justify-center gap-1">
            {glyph}
            <span
              className={cn(
                "min-w-0 truncate text-[11.5px] font-medium leading-[15px]",
                selected ? "text-foreground" : "text-muted-foreground",
              )}
            >
              {name}
            </span>
            {mark}
          </span>
          <span
            data-tile-via
            className="max-w-full truncate text-[9.5px] leading-[11px] text-muted-foreground"
          >
            {via}
          </span>
        </span>
      ) : (
        <span className="flex h-4 max-w-full items-center justify-center gap-1">
          {glyph}
          <span
            className={cn(
              "min-w-0 truncate text-[11.5px] font-medium leading-4",
              selected ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {name}
          </span>
          {mark}
        </span>
      )}
      <span
        data-tile-value
        className={cn(
          "max-w-full truncate whitespace-nowrap text-[13px] font-semibold leading-4 tabular-nums tracking-[-0.01em]",
          quiet && "font-medium text-muted-foreground",
        )}
      >
        {value}
      </span>
      <span aria-hidden className="flex h-3 w-full max-w-full items-center justify-center">
        {bottom}
      </span>
    </>
  );
}

/**
 * The most-used limit as one short bar. Its fill is UsageBar's colour, so the tile and the bars in its detail never
 * disagree. On the light hover tone the hairline groove would vanish, so it takes the page tone there.
 */
function TileMeter({
  percent,
  reads = "used",
  selected,
}: {
  percent: number;
  reads?: "used" | "left";
  selected: boolean;
}) {
  const used = Math.max(0, Math.min(100, percent));
  const width = reads === "left" ? 100 - used : used;
  return (
    <span
      data-tile-meter
      className={cn(
        "relative h-[3px] w-14 overflow-hidden rounded-full bg-input [corner-shape:round]",
        !selected && "group-hover/tile:bg-background dark:group-hover/tile:bg-input",
      )}
    >
      <span
        className={cn("absolute inset-y-0 left-0 rounded-full [corner-shape:round]", usageBarColor(used))}
        style={{ width: `${width}%` }}
      />
    </span>
  );
}

/**
 * A provider tile's face. The mark is keyed on the alert, so the dot pulses three times when an alert arrives and
 * never again for a change of selection.
 */
export function ProviderStatusTileFace({
  tab,
  state,
  now,
  selected,
  alertStateKey,
  muteMode,
}: {
  tab: HeaderStatusTab;
  state: HeaderTileState;
  now: number;
  selected: boolean;
  alertStateKey: string | null;
  muteMode: ProviderAlertMuteMode;
}) {
  const caption = tileCaptionText(state, now);
  const mark =
    muteMode === "forever" ? (
      <VolumeX className="h-3 w-3 shrink-0 text-muted-foreground" strokeWidth={2.25} aria-hidden />
    ) : muteMode === "none" && alertStateKey ? (
      <span
        key={alertStateKey}
        aria-label="Alert"
        data-alert-dot=""
        className="alert-dot-pulse h-1.5 w-1.5 shrink-0 rounded-full bg-red-700 [corner-shape:round] dark:bg-red-400"
      />
    ) : null;
  const viaRouter = tab.chip.routerFamily?.routerLabel ?? tab.chip.routerAccount?.routerLabel;
  return (
    <StatusTileRows
      glyph={
        <ProviderStatusGlyph
          family={tab.chip.family}
          providerId={tab.chip.provider?.provider ?? headerChipProviderId(tab.chip)}
          usageKind={tab.chip.provider?.usageKind ?? tab.chip.usageKind}
          company={tab.chip.routerFamily?.company ?? tab.chip.routerAccount?.company}
        />
      }
      name={tab.label}
      via={viaRouter ? `via ${viaRouter}` : undefined}
      selected={selected}
      mark={mark}
      value={tileValueText(state)}
      quiet={tileValueIsQuiet(state)}
      bottom={
        state.kind === "meter" ? (
          <TileMeter percent={state.percent} reads={state.reads} selected={selected} />
        ) : caption ? (
          <span className="max-w-full truncate text-[11px] leading-3 text-muted-foreground">{caption}</span>
        ) : null
      }
    />
  );
}
