import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSystemResources } from "@/monitors/hooks";
import { isStale, pressureTone } from "@/monitors/system-resources";
import { SystemResourcesPanel } from "./SystemResourcesPanel";

/** Near-max threshold: a value at or beyond 90% of its ceiling blinks red. */
const NEAR_MAX_PCT = 90;

/** Compact byte figure for the chip readout: "400M", "3.2G". Deliberately
 *  terser than formatBytes -- the chip has ~3 characters of width. */
export function compactBytes(bytes: number): string {
  const GB = 1024 ** 3;
  if (bytes >= GB) {
    const g = bytes / GB;
    return `${g >= 10 ? Math.round(g) : g.toFixed(1)}G`;
  }
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))}M`;
}

/**
 * Topbar chip: memory (absolute, "400M") stacked over CPU ("30%") with a
 * short dash between -- text only, no icon, sized to line up with the other
 * topbar indicators (same button anatomy as ProviderUsageDropdown's trigger).
 * Each value blinks red INDIVIDUALLY when at/over 90% of its ceiling (memory
 * vs the container limit, CPU vs 100%); the memory value otherwise carries
 * the SERVER's pressure tone (never re-derived client-side).
 * Self-subscribing via useSystemResources(), which is capability-gated -- on
 * an older gateway there is no data and the chip renders nothing at all.
 *
 * Clicking toggles a portalled dropdown. The shell is a local copy of the
 * ProviderUsageDropdown behaviour in Layout.tsx (anchor to the header's
 * bottom edge on open, portal to body, outside-mousedown + Escape close)
 * rather than a new prop on that component -- see the phase-1 plan.
 */
export function SystemResourcesChip() {
  const { data } = useSystemResources();
  const [open, setOpen] = useState(false);
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLDivElement>(null);

  // Close on outside click
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (
        panelRef.current &&
        !panelRef.current.contains(e.target as Node) &&
        triggerRef.current &&
        !triggerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  // Close on Escape
  useEffect(() => {
    if (!open) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [open]);

  // No data (older gateway / not connected), monitor disabled on the server,
  // or no snapshot yet -- render nothing at all, keeping the topbar clean.
  const snapshot = data?.snapshot ?? null;
  if (!data || !data.available || !snapshot) return null;

  // Stale when EITHER side says so: the server's flag catches a wedged
  // sampler, the client comparison catches a dead poll/WS path. Recomputed on
  // every poll-driven re-render (the monitor emits change OR error each 15s
  // cycle), so no dedicated timer is needed in an always-mounted component.
  const stale =
    data.stale || isStale(data.lastReceivedAtMs, snapshot.sampleIntervalMs, Date.now());
  const tone = pressureTone(snapshot.state);

  const cpuPct = snapshot.cpu.percent;
  const memPct = snapshot.memory.fraction !== null ? snapshot.memory.fraction * 100 : null;
  const memNearMax = memPct !== null && memPct >= NEAR_MAX_PCT;
  const cpuNearMax = cpuPct !== null && cpuPct >= NEAR_MAX_PCT;

  const memStr = compactBytes(snapshot.memory.workingSetBytes);
  const cpuStr = cpuPct === null ? "–" : `${Math.round(cpuPct)}%`;

  // Each row blinks red on ITS OWN ceiling; otherwise the memory row carries
  // the server pressure tone and CPU stays in the neutral topbar tone.
  const memClass = memNearMax
    ? "text-destructive animate-pulse"
    : open
      ? "text-foreground"
      : tone === "bad"
        ? "text-destructive"
        : tone === "warn"
          ? "text-[hsl(var(--status-warn))]"
          : "text-[hsl(var(--topbar-icon-color))]";
  const cpuClass = cpuNearMax
    ? "text-destructive animate-pulse"
    : open
      ? "text-foreground"
      : "text-[hsl(var(--topbar-icon-color))]";

  const title = stale
    ? "System resources — readings are stale (no fresh sample from the gateway)"
    : `System resources — memory ${memStr}${memPct !== null ? ` (${Math.round(memPct)}% of limit)` : ""} · CPU ${cpuStr} (${snapshot.state})`;

  return (
    <div className="relative animate-in fade-in zoom-in-90 duration-200" ref={triggerRef}>
      <button
        type="button"
        className={`flex flex-col items-center justify-center cursor-pointer transition-opacity select-none px-2 pb-[2px] h-full ${open ? "bg-card text-foreground" : "hover:opacity-80"} ${stale ? "opacity-60" : ""}`}
        onClick={() => {
          const rect = triggerRef.current?.getBoundingClientRect();
          // Anchor to the header's border-box bottom (not the chip's rect):
          // the chip stretches to the header CONTENT box, so its own bottom
          // sits a pixel above the topbar border and leaves a seam.
          const headerBottom = triggerRef.current
            ?.closest("header")
            ?.getBoundingClientRect().bottom;
          setAnchor(
            rect
              ? { top: Math.round(headerBottom ?? rect.bottom), right: window.innerWidth - rect.right }
              : null,
          );
          setOpen((v) => !v);
        }}
        title={title}
        aria-label="System resources"
      >
        {/* Mirror the sibling indicators' vertical rhythm exactly: a 20px
            (h-5) top slot where their icons sit, the 6px (h-1.5) gap slot
            occupied by the divider dash, and the text-xs number row on the
            same baseline as their readouts. */}
        <span
          className={`h-5 flex items-center text-xs font-bold tabular-nums tracking-tight leading-none ${memClass}`}
        >
          {stale ? "·" : memStr}
        </span>
        {/* Divider dash: the mem row's h-5 slot already leaves ~4px of empty
            space under its centred text, so the dash carries NO top margin --
            slot space (4px) above, mb (4px) below reads symmetric. */}
        <span
          aria-hidden
          className={`w-2.5 mb-[4px] border-t ${
            open
              ? "border-[hsl(var(--foreground)/0.5)]"
              : "border-[hsl(var(--topbar-icon-color)/0.5)]"
          }`}
        />
        <span
          className={`text-xs font-bold tabular-nums tracking-tight leading-none ${cpuClass}`}
        >
          {stale ? "·" : cpuStr}
        </span>
      </button>

      {open &&
        createPortal(
          // Same stacking policy as the provider usage dropdowns: portalled to
          // body at z-[600] so the z-30 header stacking context can't clamp it
          // under the side chat; fixed position keeps the tucked-under-topbar
          // look.
          <div
            ref={panelRef}
            className="fixed w-72 bg-card border-x border-b border-border rounded-b-xl shadow-lg z-[600] overflow-hidden"
            style={anchor ? { top: anchor.top, right: anchor.right } : undefined}
          >
            <SystemResourcesPanel
              snapshot={snapshot}
              recent={data.recent}
              stale={stale}
              onClose={() => setOpen(false)}
            />
          </div>,
          document.body,
        )}
    </div>
  );
}
