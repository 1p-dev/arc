import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useSystemResources } from "@/monitors/hooks";
import { isStale, pressureTone } from "@/monitors/system-resources";
import { SystemResourcesPanel } from "./SystemResourcesPanel";

// Ring maths shared with ContextUsageIndicator: r=7 in a 16x16 viewBox, the
// progress stroke is a dasharray'd circle rotated -90° so it fills clockwise
// from 12 o'clock.
const R = 7;
const C = 2 * Math.PI * R;

function MiniRing({ pct, strokeClass }: { pct: number; strokeClass: string }) {
  const clamped = Math.min(100, Math.max(0, pct));
  const dashOffset = C - (clamped / 100) * C;
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      {/* Track: subtle ring in the border colour */}
      <circle cx="8" cy="8" r={R} fill="none" strokeWidth="2" className="stroke-border" />
      <circle
        cx="8"
        cy="8"
        r={R}
        fill="none"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={C}
        strokeDashoffset={dashOffset}
        transform="rotate(-90 8 8)"
        className={strokeClass}
        style={{ transition: "stroke-dashoffset 250ms ease-out" }}
      />
    </svg>
  );
}

/**
 * Topbar chip: two mini gauge rings (CPU / memory) with a "12-38" percent
 * readout, coloured by the SERVER's pressure state (never re-derived
 * client-side). Self-subscribing via useSystemResources(), which is
 * capability-gated -- on an older gateway there is no data and the chip
 * renders nothing at all.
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
  const critical = snapshot.state === "critical";

  const ringStroke =
    tone === "bad"
      ? "stroke-[hsl(var(--destructive))]"
      : tone === "warn"
        ? "stroke-[hsl(var(--status-warn))]"
        : "stroke-[hsl(var(--topbar-icon-color))]";
  const readoutClass = open
    ? "text-foreground"
    : tone === "bad"
      ? "text-destructive"
      : tone === "warn"
        ? "text-[hsl(var(--status-warn))]"
        : "text-[hsl(var(--topbar-icon-color))]";

  const cpuPct = snapshot.cpu.percent;
  const memPct = snapshot.memory.fraction !== null ? snapshot.memory.fraction * 100 : null;
  const cpuStr = cpuPct === null ? "–" : String(Math.round(cpuPct));
  const memStr = memPct === null ? "–" : String(Math.round(memPct));
  const title = stale
    ? "System resources — readings are stale (no fresh sample from the gateway)"
    : `System resources — CPU ${cpuStr}% · Memory ${memStr}% (${snapshot.state})`;

  return (
    <div className="relative animate-in fade-in zoom-in-90 duration-200" ref={triggerRef}>
      <button
        type="button"
        className={`flex flex-col items-center justify-center gap-1.5 cursor-pointer transition-opacity select-none px-1.5 h-full ${open ? "bg-card text-foreground" : "hover:opacity-80"} ${stale ? "opacity-60" : ""}`}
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
        <span className={`flex items-center gap-0.5 ${critical ? "animate-pulse" : ""}`}>
          {cpuPct !== null && <MiniRing pct={cpuPct} strokeClass={ringStroke} />}
          {memPct !== null && <MiniRing pct={memPct} strokeClass={ringStroke} />}
        </span>
        <div className={`text-xs font-bold tabular-nums tracking-tight leading-none ${readoutClass}`}>
          {stale ? "·" : `${cpuStr}-${memStr}`}
        </div>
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
