/**
 * ForgeOrbitPreview -- the template preview as an orbiting constellation.
 *
 * A central identity node (avatar + name + description) sits at the middle of
 * the pane. Every detail section the template exposes (`buildOrbitPanels`)
 * orbits it as a small satellite chip, each tethered to the centre by a
 * hand-drawn (rough.js) dashed connector. The ring rotates slowly and pauses
 * on hover/focus. Selecting a satellite reflows the constellation: the chosen
 * panel travels to the centre and expands to its full body, while the identity
 * node demotes into the vacated slot. Selecting dims the orbit behind the
 * expanded card; clicking anywhere on that dimmed area (including the demoted
 * identity), the close button, or pressing Escape re-centres.
 *
 * Design constraints honoured:
 *   - The idle spin is a pure CSS keyframe on a wrapper (GPU transform, zero
 *     React re-renders per frame) -- NOT React state and NOT the forgeContextBus,
 *     both of which would reintroduce the documented page-freeze render loop.
 *     Only the discrete `selectedId` lives in React state.
 *   - Because the ring pauses on hover/focus, it is always stationary at the
 *     instant of a click, so the framer-motion `layoutId` promote/demote
 *     measures a frozen frame rather than a moving target.
 *   - Reduced motion / mobile degrade rather than shrink: reduced motion holds
 *     a static radial layout with instant promotes; mobile drops the ring for a
 *     stacked full-content list.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { LayoutGroup, motion, useReducedMotion } from "framer-motion";
import rough from "roughjs/bin/rough";
import { Shield, X } from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  buildOrbitPanels,
  type OrbitPanel,
  type TemplateFull,
} from "./forgePreviewShared";

const SPIN_SECONDS = 90;
const CHIP_WIDTH = 152;
const ORBIT_STYLE_ID = "forge-orbit-styles";

// framer-motion transition for the promote/demote reflow. Reduced motion swaps
// this for an instant crossfade.
const REFLOW_SPRING = { type: "spring", stiffness: 260, damping: 30 } as const;
const REFLOW_INSTANT = { duration: 0 } as const;

/** Inject the two counter-rotating keyframes + the pause rules once. Kept out
 *  of global CSS so the whole orbit lives in one file (VoiceOrb precedent). */
function ensureOrbitStyles(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById(ORBIT_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = ORBIT_STYLE_ID;
  style.textContent = `
@keyframes forge-orbit-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
@keyframes forge-orbit-counter-spin { from { transform: rotate(0deg); } to { transform: rotate(-360deg); } }
.forge-orbit-spin { animation-name: forge-orbit-spin; animation-timing-function: linear; animation-iteration-count: infinite; transform-origin: 50% 50%; will-change: transform; }
.forge-orbit-counter { animation-name: forge-orbit-counter-spin; animation-timing-function: linear; animation-iteration-count: infinite; transform-origin: 50% 50%; will-change: transform; }
.forge-orbit-stage:hover .forge-orbit-spin,
.forge-orbit-stage:hover .forge-orbit-counter,
.forge-orbit-stage:focus-within .forge-orbit-spin,
.forge-orbit-stage:focus-within .forge-orbit-counter,
.forge-orbit-stage[data-frozen="true"] .forge-orbit-spin,
.forge-orbit-stage[data-frozen="true"] .forge-orbit-counter { animation-play-state: paused; }
@media (prefers-reduced-motion: reduce) {
  .forge-orbit-spin, .forge-orbit-counter { animation: none !important; }
}
`.trim();
  document.head.appendChild(style);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export default function ForgeOrbitPreview({ template }: { template: TemplateFull }) {
  const panels = useMemo(() => buildOrbitPanels(template), [template]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const isMobile = useIsMobile();
  const reduce = !!useReducedMotion();

  useEffect(() => {
    ensureOrbitStyles();
  }, []);

  // A new template resets the selection so we never open onto a stale panel.
  useEffect(() => {
    setSelectedId(null);
  }, [template.id]);

  // Escape re-centres.
  useEffect(() => {
    if (!selectedId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelectedId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedId]);

  if (isMobile) {
    return <MobileStack template={template} panels={panels} />;
  }

  return (
    <OrbitStage
      template={template}
      panels={panels}
      selectedId={selectedId}
      onSelect={setSelectedId}
      reduce={reduce}
    />
  );
}

// ---------------------------------------------------------------------------
// Desktop orbit
// ---------------------------------------------------------------------------

function OrbitStage({
  template,
  panels,
  selectedId,
  onSelect,
  reduce,
}: {
  template: TemplateFull;
  panels: OrbitPanel[];
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  reduce: boolean;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });

  useLayoutEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    // Only update on a real size change -- ResizeObserver fires on any layout
    // reflow, and an unconditional setState would re-render (and re-run the
    // rough.js connector effect) on every tick.
    const measure = () =>
      setSize((prev) => {
        const w = el.clientWidth;
        const h = el.clientHeight;
        return prev.w === w && prev.h === h ? prev : { w, h };
      });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const n = panels.length;
  const cx = size.w / 2;
  const cy = size.h / 2;

  const { radius, angles } = useMemo(() => {
    if (n === 0 || size.w === 0 || size.h === 0) return { radius: 0, angles: [] as number[] };
    // Radius that keeps chips off each other around the ring -- spaced out and
    // scaled up ~15% for a roomier orbit...
    const spacingR = (n * (CHIP_WIDTH + 44)) / (2 * Math.PI);
    const desired = Math.max(spacingR, 175) * 1.15;
    // ...but never larger than what keeps a full chip inside the pane. fitR is
    // the hard upper bound (dimension-aware: a chip spans ~half its width
    // sideways and ~half its height vertically). It can go tiny/negative on an
    // absurdly small pane, where radius clamps to 0 and the ring isn't drawn.
    const fitR = Math.min(size.w / 2 - CHIP_WIDTH / 2 - 8, size.h / 2 - 52);
    const r = Math.max(0, Math.min(desired, fitR));
    const angs = Array.from({ length: n }, (_, i) => -Math.PI / 2 + (i * 2 * Math.PI) / n);
    return { radius: r, angles: angs };
  }, [n, size.w, size.h]);

  const selectedPanel = panels.find((p) => p.id === selectedId) ?? null;
  // Base "frozen" on the resolved panel, not the raw id: a template switch can
  // leave selectedId pointing at a section the new template lacks for one frame
  // (before the reset effect runs), and we must not strand a backdrop over it.
  const frozen = selectedPanel != null;
  const spinStyle = reduce ? undefined : { animationDuration: `${SPIN_SECONDS}s` };

  return (
    <LayoutGroup>
      <div
        ref={stageRef}
        data-frozen={frozen ? "true" : "false"}
        className="forge-orbit-stage relative flex-1 min-h-0 overflow-hidden bg-background"
      >
        {/* Idle identity sits BEHIND the orbiting satellites, so the chips
            (with their shadows) read as floating in front of the avatar. */}
        {!selectedPanel && (
          <div className="pointer-events-none absolute inset-0 z-0 flex items-center justify-center p-6">
            <IdentityNode template={template} reduce={reduce} />
          </div>
        )}

        {/* Rotating ring: connectors + satellite slots -- above the avatar. */}
        <div className={reduce ? "absolute inset-0 z-10" : "forge-orbit-spin absolute inset-0 z-10"} style={spinStyle}>
          {radius > 0 && (
            <OrbitConnectors width={size.w} height={size.h} cx={cx} cy={cy} radius={radius} angles={angles} faded={frozen} />
          )}
          {radius > 0 && panels.map((panel, i) => {
            const ox = Math.cos(angles[i] ?? 0) * radius;
            const oy = Math.sin(angles[i] ?? 0) * radius;
            const isSelected = panel.id === selectedId;
            return (
              <div
                key={panel.id}
                className="absolute left-1/2 top-1/2"
                style={{ transform: `translate(-50%, -50%) translate(${ox}px, ${oy}px)` }}
              >
                <div className={reduce ? undefined : "forge-orbit-counter"} style={spinStyle}>
                  {isSelected ? (
                    // The selected panel is now the centre card, so its slot
                    // holds the demoted identity node.
                    <IdentityChip template={template} reduce={reduce} />
                  ) : (
                    <PanelChip panel={panel} reduce={reduce} onClick={() => onSelect(panel.id)} />
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Click-away backdrop -- only while a panel is expanded. */}
        {frozen && (
          <button
            type="button"
            aria-label="Close panel"
            onClick={() => onSelect(null)}
            className="absolute inset-0 z-20 cursor-default bg-background/50 backdrop-blur-[1px]"
          />
        )}

        {/* Expanded panel -- on top of the dimmed orbit. */}
        {selectedPanel && (
          <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center p-6">
            <ExpandedCard panel={selectedPanel} reduce={reduce} onClose={() => onSelect(null)} />
          </div>
        )}
      </div>
    </LayoutGroup>
  );
}

// ---------------------------------------------------------------------------
// rough.js dashed connectors (imperative SVG, follows FlowLinesLayer)
// ---------------------------------------------------------------------------

function OrbitConnectors({
  width,
  height,
  cx,
  cy,
  radius,
  angles,
  faded,
}: {
  width: number;
  height: number;
  cx: number;
  cy: number;
  radius: number;
  angles: number[];
  faded: boolean;
}) {
  const svgRef = useRef<SVGSVGElement>(null);

  useLayoutEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const layer = svg.querySelector<SVGGElement>("[data-rough-layer]");
    if (!layer) return;
    while (layer.firstChild) layer.removeChild(layer.firstChild);
    if (radius <= 0) return;

    const rc = rough.svg(svg);
    const innerR = 150; // start well clear of the identity node
    const outerR = Math.max(innerR + 12, radius - 30); // reach up to the chip
    angles.forEach((a, i) => {
      const x1 = cx + Math.cos(a) * innerR;
      const y1 = cy + Math.sin(a) * innerR;
      const x2 = cx + Math.cos(a) * outerR;
      const y2 = cy + Math.sin(a) * outerR;
      layer.appendChild(
        rc.line(x1, y1, x2, y2, {
          stroke: "#9ca3af", // gray-400 -- neutral in both themes
          strokeWidth: 1.8,
          roughness: 1.4,
          bowing: 1.6,
          disableMultiStroke: true,
          strokeLineDash: [3, 6],
          seed: 101 + i * 37,
        }),
      );
    });
  }, [width, height, cx, cy, radius, angles]);

  return (
    <svg
      ref={svgRef}
      width={width}
      height={height}
      className={`pointer-events-none absolute inset-0 transition-opacity duration-300 ${faded ? "opacity-20" : "opacity-70"}`}
      style={{ overflow: "visible" }}
    >
      <g data-rough-layer="true" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

function Avatar({ template, className, glyphClassName }: { template: TemplateFull; className: string; glyphClassName: string }) {
  return (
    <div className={`overflow-hidden bg-muted/30 flex items-center justify-center ${className}`}>
      {template.avatarDataUrl ? (
        <img src={template.avatarDataUrl} alt={template.name || template.title} className="h-full w-full object-cover" />
      ) : (
        <span className={glyphClassName}>{template.emoji || "\u{1F916}"}</span>
      )}
    </div>
  );
}

function IdentityNode({ template, reduce }: { template: TemplateFull; reduce: boolean }) {
  return (
    <motion.div
      layoutId="forge-identity"
      transition={reduce ? REFLOW_INSTANT : REFLOW_SPRING}
      className="pointer-events-auto flex max-w-[17rem] flex-col items-center gap-3 text-center"
    >
      <Avatar
        template={template}
        className="h-28 w-28 rounded-2xl border-2 border-border shadow-sm"
        glyphClassName="text-6xl"
      />
      <div className="min-w-0">
        <div className="truncate text-lg font-semibold">{template.name || template.title}</div>
        <div className="truncate text-sm text-muted-foreground">{template.title}</div>
        {template.sandbox && (
          <div className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-amber-300/70 bg-amber-50 px-2 py-0.5 text-[11px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            <Shield className="h-3 w-3" />
            Customer-facing
          </div>
        )}
        {template.description && (
          <p className="mt-2 line-clamp-4 text-sm leading-snug text-foreground/80">{template.description}</p>
        )}
      </div>
    </motion.div>
  );
}

function IdentityChip({ template, reduce }: { template: TemplateFull; reduce: boolean }) {
  return (
    <motion.div
      layoutId="forge-identity"
      transition={reduce ? REFLOW_INSTANT : REFLOW_SPRING}
      style={{ width: CHIP_WIDTH }}
      className="flex flex-col items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5 text-center shadow-md"
    >
      <Avatar
        template={template}
        className="h-10 w-10 rounded-lg border border-border"
        glyphClassName="text-xl"
      />
      <div className="w-full truncate text-xs font-semibold">{template.name || template.title}</div>
    </motion.div>
  );
}

function PanelChip({ panel, reduce, onClick }: { panel: OrbitPanel; reduce: boolean; onClick: () => void }) {
  return (
    <motion.button
      type="button"
      layoutId={panel.id}
      transition={reduce ? REFLOW_INSTANT : REFLOW_SPRING}
      onClick={onClick}
      aria-label={`Open ${panel.title}`}
      style={{ width: CHIP_WIDTH }}
      className={`block overflow-hidden rounded-xl border text-left shadow-md transition-shadow hover:shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1 ${panel.theme.shell}`}
    >
      <div className={`flex h-6 items-center gap-1.5 px-2.5 ${panel.theme.header}`}>
        {panel.icon ? <span className="flex h-3 w-3 shrink-0 items-center justify-center">{panel.icon}</span> : null}
        <span className="min-w-0 flex-1 truncate text-[9px] font-semibold uppercase tracking-[0.12em]">{panel.title}</span>
        {panel.count && panel.count > 1 ? (
          <span className={`shrink-0 rounded px-1 text-[9px] font-semibold ${panel.theme.badge}`}>×{panel.count}</span>
        ) : null}
      </div>
      <div className="px-2.5 py-2">{panel.teaser}</div>
    </motion.button>
  );
}

function ExpandedCard({ panel, reduce, onClose }: { panel: OrbitPanel; reduce: boolean; onClose: () => void }) {
  return (
    <motion.div
      layoutId={panel.id}
      transition={reduce ? REFLOW_INSTANT : REFLOW_SPRING}
      className={`pointer-events-auto flex max-h-full w-full max-w-sm flex-col overflow-hidden rounded-2xl border shadow-xl ${panel.theme.shell}`}
    >
      <div className={`flex h-9 shrink-0 items-center gap-2 px-3.5 ${panel.theme.header}`}>
        {panel.icon ? <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">{panel.icon}</span> : null}
        <h4 className="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-[0.14em]">{panel.title}</h4>
        {panel.count && panel.count > 1 ? (
          <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${panel.theme.badge}`}>×{panel.count}</span>
        ) : null}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className="shrink-0 rounded-lg p-0.5 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3">{panel.body}</div>
    </motion.div>
  );
}

// ---------------------------------------------------------------------------
// Mobile fallback -- stacked full-content cards (no orbit on narrow touch)
// ---------------------------------------------------------------------------

function MobileStack({ template, panels }: { template: TemplateFull; panels: OrbitPanel[] }) {
  return (
    <div className="flex-1 overflow-y-auto bg-background">
      <div className="flex items-start gap-4 px-5 pb-3 pt-5">
        <Avatar
          template={template}
          className="h-24 w-24 shrink-0 rounded-lg border-2 border-border"
          glyphClassName="text-5xl"
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-xl font-semibold">{template.name || template.title}</div>
          <div className="truncate text-sm text-muted-foreground">{template.title}</div>
          {template.sandbox && (
            <div className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-amber-300/70 bg-amber-50 px-2 py-0.5 text-[11px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
              <Shield className="h-3 w-3" />
              Customer-facing
            </div>
          )}
          {template.description && (
            <p className="mt-2 text-sm leading-snug text-foreground/80">{template.description}</p>
          )}
        </div>
      </div>

      {panels.length > 0 && (
        <div className="space-y-4 border-t border-border px-5 pb-6 pt-4">
          {panels.map((panel) => (
            <section
              key={panel.id}
              className={`overflow-hidden rounded-xl border shadow-sm ${panel.theme.shell}`}
            >
              <div className={`flex h-8 items-center gap-2 px-3 ${panel.theme.header}`}>
                {panel.icon ? <span className="flex h-4 w-4 shrink-0 items-center justify-center">{panel.icon}</span> : null}
                <h4 className="min-w-0 flex-1 truncate text-[10px] font-semibold uppercase tracking-[0.14em]">{panel.title}</h4>
                {panel.count && panel.count > 1 ? (
                  <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${panel.theme.badge}`}>×{panel.count}</span>
                ) : null}
              </div>
              <div className="px-3 py-3">{panel.body}</div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
