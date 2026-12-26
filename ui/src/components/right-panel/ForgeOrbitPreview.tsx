/**
 * ForgeOrbitPreview -- the template preview as an orbiting constellation.
 *
 * A central identity node (avatar + name + description) sits at the middle of
 * the pane on a solid background so the connectors never cross its text. Every
 * detail section the template exposes (`buildOrbitPanels`) orbits it as a small
 * white card -- a coloured left accent border + a large type icon mark the
 * category. Each card is tethered to the centre by a hand-drawn (rough.js)
 * dashed connector. The ring rotates slowly and pauses only while the pointer
 * is over a card (or one is keyboard-focused); it keeps orbiting while an
 * expanded card is open. Selecting a card promotes it: an
 * expanded card travels from the card's position to the centre and grows to the
 * full body, while the avatar demotes into the vacated slot. Selecting dims the
 * orbit; clicking the dimmed area, the close button, or Escape re-centres.
 *
 * Three stacked layers, so the connectors sit behind everything, the identity
 * occludes any line that would cross its text, and the cards float on top:
 *   z-0  connector lines   (rotating)
 *   z-5  identity node     (static, solid bg)
 *   z-10 orbiting cards    (rotating; counter-rotated so they stay upright)
 *   z-20 dim backdrop / z-30 expanded card   (only while a panel is selected)
 * The two rotating layers share the same CSS keyframe so they stay in phase.
 *
 * Why the animation is split the way it is:
 *   - The idle spin is a pure CSS keyframe (GPU transform, zero React re-renders
 *     per frame) -- NOT React state / the forgeContextBus, which would
 *     reintroduce the documented page-freeze render loop.
 *   - The orbiting cards are PLAIN elements (no framer-motion). A framer
 *     `layoutId`/layout element inside the continuously CSS-rotating ring gets
 *     mis-projected -- framer can't invert the live ancestor rotation, so it
 *     leaves a residual tilt. So the promote reflow is done on the (non-rotating)
 *     centre layer instead: the expanded card animates x/y/scale from the clicked
 *     card's measured screen box to the centre.
 *   - Reduced motion / mobile degrade rather than shrink.
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import rough from "roughjs/bin/rough";
import { Shield, X } from "lucide-react";
import { QuietScroller } from "@/components/QuietScroller";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  buildOrbitPanels,
  type OrbitPanel,
  type TemplateFull,
} from "./forgePreviewShared";

const SPIN_SECONDS = 90;
const CHIP_WIDTH = 184;
const ORBIT_STYLE_ID = "forge-orbit-styles";

/** Synthetic selection id for the centre identity node -- selecting it expands
 *  an identity-detail card via the same Selection mechanics as the satellites
 *  (no orbit slot is vacated; the node just grows in place). */
const IDENTITY_ID = "__identity__";

// framer-motion transitions for the promote/demote reflow. Reduced motion swaps
// these for instant.
const REFLOW_SPRING = { type: "spring", stiffness: 260, damping: 30 } as const;
const REFLOW_INSTANT = { duration: 0 } as const;

/** The clicked satellite + its screen offset from the stage centre, captured at
 *  click time so the expanded card can travel out of (and back into) it. */
type Selection = { id: string; fromX: number; fromY: number };

/** Inject the counter-rotating keyframes + the pause rules once. Kept out of
 *  global CSS so the whole orbit lives in one file (VoiceOrb precedent). The
 *  spin pauses only while a card (`.forge-orbit-chip`) is hovered/focused --
 *  NOT on hovering the whole panel, and it keeps orbiting while an expanded
 *  card is open (the backdrop blocks chip hover, so no accidental pauses). */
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
.forge-orbit-stage:has(.forge-orbit-chip:hover) .forge-orbit-spin,
.forge-orbit-stage:has(.forge-orbit-chip:hover) .forge-orbit-counter,
.forge-orbit-stage:has(.forge-orbit-chip:focus-visible) .forge-orbit-spin,
.forge-orbit-stage:has(.forge-orbit-chip:focus-visible) .forge-orbit-counter { animation-play-state: paused; }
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
  const [selection, setSelection] = useState<Selection | null>(null);
  const isMobile = useIsMobile();
  const reduce = !!useReducedMotion();

  useEffect(() => {
    ensureOrbitStyles();
  }, []);

  // A new template resets the selection so we never open onto a stale panel.
  useEffect(() => {
    setSelection(null);
  }, [template.id]);

  // Escape re-centres.
  useEffect(() => {
    if (!selection) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSelection(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selection]);

  if (isMobile) {
    return <MobileStack template={template} panels={panels} />;
  }

  return (
    <OrbitStage
      template={template}
      panels={panels}
      selection={selection}
      onSelect={setSelection}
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
  selection,
  onSelect,
  reduce,
}: {
  template: TemplateFull;
  panels: OrbitPanel[];
  selection: Selection | null;
  onSelect: (s: Selection | null) => void;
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
    // Radius that keeps cards off each other around the ring -- spaced out and
    // scaled up ~15% for a roomier orbit...
    const spacingR = (n * (CHIP_WIDTH + 44)) / (2 * Math.PI);
    const desired = Math.max(spacingR, 185) * 1.15;
    // ...but never larger than what keeps a full card inside the pane. fitR is
    // the hard upper bound (dimension-aware: a card spans ~half its width
    // sideways and ~half its height vertically). It can go tiny/negative on an
    // absurdly small pane, where radius clamps to 0 and the ring isn't drawn.
    const fitR = Math.min(size.w / 2 - CHIP_WIDTH / 2 - 8, size.h / 2 - 56);
    const r = Math.max(0, Math.min(desired, fitR));
    const angs = Array.from({ length: n }, (_, i) => -Math.PI / 2 + (i * 2 * Math.PI) / n);
    return { radius: r, angles: angs };
  }, [n, size.w, size.h]);

  const identitySelected = selection?.id === IDENTITY_ID;
  const selectedPanel = panels.find((p) => p.id === selection?.id) ?? null;
  // Base "frozen" on the resolved panel, not the raw id: a template switch can
  // leave a selection pointing at a section the new template lacks for one frame
  // (before the reset effect runs), and we must not strand a backdrop over it.
  // (The identity always resolves -- it exists on every template.)
  const frozen = selectedPanel != null || identitySelected;
  const spinStyle = reduce ? undefined : { animationDuration: `${SPIN_SECONDS}s` };
  // The rotating wrappers are full-stage divs stacked ABOVE the identity node
  // (z-10 vs z-5) -- without pointer-events-none they swallow every click on the
  // centre avatar (a transparent div is still a hit target). The chips re-enable
  // pointer events on themselves.
  const ringClass = reduce
    ? "pointer-events-none absolute inset-0"
    : "forge-orbit-spin pointer-events-none absolute inset-0";

  // Measure the clicked card against the stage centre so the expanded card can
  // travel out of it. getBoundingClientRect is absolute screen space, so it
  // already accounts for the ring's (paused) rotation and the counter-rotation.
  const pick = (id: string, chip: HTMLElement) => {
    const stage = stageRef.current;
    if (!stage) {
      onSelect({ id, fromX: 0, fromY: 0 });
      return;
    }
    const s = stage.getBoundingClientRect();
    const c = chip.getBoundingClientRect();
    onSelect({
      id,
      fromX: c.left + c.width / 2 - (s.left + s.width / 2),
      fromY: c.top + c.height / 2 - (s.top + s.height / 2),
    });
  };

  return (
    <div
      ref={stageRef}
      className="forge-orbit-stage relative flex-1 min-h-0 overflow-hidden bg-background"
    >
      {/* Layer 0: connector lines -- behind everything, rotating. */}
      <div className={`${ringClass} z-0`} style={spinStyle}>
        {radius > 0 && (
          <OrbitConnectors width={size.w} height={size.h} cx={cx} cy={cy} radius={radius} angles={angles} faded={frozen} />
        )}
      </div>

      {/* Layer 5: idle identity -- static, on a solid bg so the lines behind it
          never cross its text. Clickable: selecting it expands the identity
          detail card, same as selecting a satellite. */}
      <div className="pointer-events-none absolute inset-0 z-[5] flex items-center justify-center p-6">
        <AnimatePresence initial={false}>
          {!frozen && (
            <IdentityNode
              key="identity"
              template={template}
              reduce={reduce}
              onSelect={(el) => pick(IDENTITY_ID, el)}
            />
          )}
        </AnimatePresence>
      </div>

      {/* Layer 10: orbiting cards -- rotating, above the avatar and the lines. */}
      <div className={`${ringClass} z-10`} style={spinStyle}>
        {radius > 0 && panels.map((panel, i) => {
          const ox = Math.cos(angles[i] ?? 0) * radius;
          const oy = Math.sin(angles[i] ?? 0) * radius;
          const isSelected = panel.id === selection?.id;
          return (
            <div
              key={panel.id}
              className="absolute left-1/2 top-1/2"
              style={{ transform: `translate(-50%, -50%) translate(${ox}px, ${oy}px)` }}
            >
              <div className={reduce ? undefined : "forge-orbit-counter"} style={spinStyle}>
                {isSelected ? (
                  // The selected panel becomes the centre card, so its slot holds
                  // the demoted identity node.
                  <IdentityChip template={template} />
                ) : (
                  <PanelChip panel={panel} onSelect={(el) => pick(panel.id, el)} />
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Click-away backdrop -- dims the orbit while a panel is expanded. */}
      {frozen && (
        <button
          type="button"
          aria-label="Close panel"
          onClick={() => onSelect(null)}
          className="absolute inset-0 z-20 cursor-default bg-background/50 backdrop-blur-[1px]"
        />
      )}

      {/* Expanded panel -- travels out of the card, on top of the dimmed orbit. */}
      <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center p-6">
        <AnimatePresence initial={false}>
          {identitySelected && selection && (
            <ExpandedIdentityCard
              key="identity-detail"
              template={template}
              from={selection}
              reduce={reduce}
              onClose={() => onSelect(null)}
            />
          )}
          {selectedPanel && selection && (
            <ExpandedCard
              key={selectedPanel.id}
              panel={selectedPanel}
              from={selection}
              reduce={reduce}
              onClose={() => onSelect(null)}
            />
          )}
        </AnimatePresence>
      </div>
    </div>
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
    const innerR = 150; // start clear of the identity node
    const outerR = Math.max(innerR + 12, radius - 30); // reach up to the card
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

function IdentityNode({
  template,
  reduce,
  onSelect,
}: {
  template: TemplateFull;
  reduce: boolean;
  onSelect: (el: HTMLElement) => void;
}) {
  return (
    <motion.button
      type="button"
      onClick={(e) => onSelect(e.currentTarget)}
      aria-label={`Show details for ${template.name || template.title}`}
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: reduce ? 0 : 0.2 }}
      // Solid pane-coloured background (no border) so the connectors behind it
      // never mix with the name/description text.
      className="pointer-events-auto flex max-w-[17rem] cursor-pointer flex-col items-center gap-3 rounded-3xl bg-background px-5 py-5 text-center focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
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
    </motion.button>
  );
}

/** Expanded identity detail -- the centre node's "more detail on select": full
 *  un-clamped description plus the identity facts the idle node doesn't show
 *  (domain, category, channel, template kind). Primary-accented left border to
 *  read as the "who" card among the section cards. */
function ExpandedIdentityCard({
  template,
  from,
  reduce,
  onClose,
}: {
  template: TemplateFull;
  from: Selection;
  reduce: boolean;
  onClose: () => void;
}) {
  const enter = { opacity: 1, scale: 1, x: 0, y: 0 };
  const away = reduce
    ? { opacity: 0, scale: 1, x: 0, y: 0 }
    : { opacity: 0, scale: 0.6, x: from.fromX, y: from.fromY };
  const meta: Array<[string, string]> = [
    ["Domain", template.domain],
    ["Category", template.category],
    ...(template.sandbox && template.channel ? ([["Channel", template.channel]] as Array<[string, string]>) : []),
    ["Template", `${template.format === "pack" ? "Pack" : "Simple"} · ${template.source}`],
  ];
  return (
    <motion.div
      initial={away}
      animate={enter}
      exit={away}
      transition={reduce ? REFLOW_INSTANT : REFLOW_SPRING}
      className="pointer-events-auto flex max-h-full w-full max-w-sm flex-col overflow-hidden rounded-2xl border border-border border-l-4 border-l-primary bg-card shadow-xl"
    >
      <div className="flex shrink-0 items-center gap-3 border-b border-border px-3.5 py-2.5">
        <Avatar
          template={template}
          className="h-12 w-12 shrink-0 rounded-lg border border-border"
          glyphClassName="text-2xl"
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">{template.name || template.title}</div>
          <div className="truncate text-xs text-muted-foreground">{template.title}</div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className="shrink-0 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <QuietScroller frameClassName="flex-auto" className="space-y-3 overflow-y-auto px-3.5 py-3">
        {template.sandbox && (
          <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-300/70 bg-amber-50 px-2 py-0.5 text-[11px] text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
            <Shield className="h-3 w-3" />
            Customer-facing
          </div>
        )}
        {template.description && (
          <p className="text-sm leading-6 text-foreground/85">{template.description}</p>
        )}
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-border pt-3">
          {meta.filter(([, v]) => !!v).map(([label, value]) => (
            <div key={label} className="min-w-0">
              <dt className="text-[10px] font-semibold uppercase tracking-[0.12em] text-muted-foreground">{label}</dt>
              <dd className="truncate text-sm text-foreground/85">{value}</dd>
            </div>
          ))}
        </dl>
      </QuietScroller>
    </motion.div>
  );
}

function IdentityChip({ template }: { template: TemplateFull }) {
  return (
    <div
      style={{ width: CHIP_WIDTH }}
      className="flex flex-col items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2.5 text-center shadow-md"
    >
      <Avatar
        template={template}
        className="h-10 w-10 rounded-lg border border-border"
        glyphClassName="text-xl"
      />
      <div className="w-full truncate text-xs font-semibold">{template.name || template.title}</div>
    </div>
  );
}

/** Count badge in the panel's accent colour on its soft background. */
function CountBadge({ panel }: { panel: OrbitPanel }) {
  if (!panel.count || panel.count <= 1) return null;
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold ${panel.theme.soft} ${panel.theme.icon}`}>
      ×{panel.count}
    </span>
  );
}

function PanelChip({ panel, onSelect }: { panel: OrbitPanel; onSelect: (el: HTMLElement) => void }) {
  return (
    <button
      type="button"
      onClick={(e) => onSelect(e.currentTarget)}
      aria-label={`Open ${panel.title}`}
      style={{ width: CHIP_WIDTH }}
      className={`forge-orbit-chip pointer-events-auto flex items-center gap-2.5 overflow-hidden rounded-xl border border-border border-l-4 ${panel.theme.border} bg-card p-2.5 text-left shadow-md transition-shadow hover:shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-1`}
    >
      <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-lg ${panel.theme.soft}`}>
        <panel.Icon className={`h-6 w-6 ${panel.theme.icon}`} strokeWidth={2} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{panel.title}</span>
          <CountBadge panel={panel} />
        </div>
        <div className="mt-0.5">{panel.teaser}</div>
      </div>
    </button>
  );
}

function ExpandedCard({
  panel,
  from,
  reduce,
  onClose,
}: {
  panel: OrbitPanel;
  from: Selection;
  reduce: boolean;
  onClose: () => void;
}) {
  const enter = { opacity: 1, scale: 1, x: 0, y: 0 };
  const away = reduce
    ? { opacity: 0, scale: 1, x: 0, y: 0 }
    : { opacity: 0, scale: 0.45, x: from.fromX, y: from.fromY };
  return (
    <motion.div
      initial={away}
      animate={enter}
      exit={away}
      transition={reduce ? REFLOW_INSTANT : REFLOW_SPRING}
      className={`pointer-events-auto flex max-h-full w-full max-w-sm flex-col overflow-hidden rounded-2xl border border-border border-l-4 ${panel.theme.border} bg-card shadow-xl`}
    >
      <div className="flex shrink-0 items-center gap-2.5 border-b border-border px-3.5 py-2.5">
        <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${panel.theme.soft}`}>
          <panel.Icon className={`h-5 w-5 ${panel.theme.icon}`} strokeWidth={2} />
        </div>
        <h4 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{panel.title}</h4>
        <CountBadge panel={panel} />
        <button
          type="button"
          onClick={onClose}
          aria-label="Close panel"
          className="shrink-0 rounded-lg p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      <QuietScroller frameClassName="flex-auto" className="overflow-y-auto px-3.5 py-3">{panel.body}</QuietScroller>
    </motion.div>
  );
}

// ---------------------------------------------------------------------------
// Mobile fallback -- stacked full-content cards (no orbit on narrow touch)
// ---------------------------------------------------------------------------

function MobileStack({ template, panels }: { template: TemplateFull; panels: OrbitPanel[] }) {
  return (
    <QuietScroller frameClassName="flex-1" className="overflow-y-auto bg-background">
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
              className={`overflow-hidden rounded-xl border border-border border-l-4 ${panel.theme.border} bg-card shadow-sm`}
            >
              <div className="flex items-center gap-2.5 border-b border-border px-3 py-2">
                <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${panel.theme.soft}`}>
                  <panel.Icon className={`h-5 w-5 ${panel.theme.icon}`} strokeWidth={2} />
                </div>
                <h4 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{panel.title}</h4>
                <CountBadge panel={panel} />
              </div>
              <div className="px-3 py-3">{panel.body}</div>
            </section>
          ))}
        </div>
      )}
    </QuietScroller>
  );
}
