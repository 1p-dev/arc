/**
 * Tabs with panels: every tab's content arrives with the card, so switching
 * costs no agent turn. Tabs switch between views of one thing (weeks,
 * sections); a form's steps are a FormFlow's children, not tabs.
 *
 * The tab list is the segmented track Segmented draws (track.tsx, DECISIONS
 * 28a, the motion.dev smooth tabs the operator approved): a compact muted pill
 * sized to the titles and never wider than the card, one thumb owned by the
 * track sliding to the chosen tab below the labels, labels that only change
 * colour, and a row that scrolls sideways with a fade when the titles do not
 * fit. A title never wraps, so a step number stays with its name, and a long
 * one is cut short at its end, never at its number. Keyboard focus is the
 * site's soft ring around the track (styles/surfaces.css), shown on keyboard
 * focus only and kept apart from the thumb, which is the selection. The panel
 * below is flat on the card; the panel brought forward fades in with a 10 px
 * slide in the direction of travel.
 *
 * Built on the Radix Tabs primitive, which carries the roles, the roving focus
 * and the automatic activation; the shadcn wrapper is left out because its
 * trigger draws a filled pill, a 2 px offset ring and `transition-all`, the
 * look the operator refused on 2026-10-08.
 *
 * Every panel stays mounted and the ones out of view are hidden, so what was
 * typed in another tab stays put and a field in it stays registered with its
 * form: a required field in the second tab holds the submit back, and the
 * held-back submit brings its tab forward (form-context-b, `RevealScope`).
 * Each panel is its own height, so a short tab leaves no space under it; a
 * switch holds the track where it was on screen instead: its top is read when
 * a tab is chosen, and after the swap, in the same frame, the scroller is moved
 * back by however far the track moved (lib/keep-in-place.ts, which also asks
 * the chat thread to skip that frame's follow and, when the card is last and
 * the range shrank, to add the missing height under the last message). An
 * answered or read-only card keeps its tabs for reading: they still switch and
 * stay one tab stop, while the fields in the panels are locked by their form.
 *
 * The host renders each tab's `child` and puts the result there (the engine
 * resolves the reference, host/binding.tsx); a gallery or a test may instead
 * hand the panels over as `children`, in order.
 *
 * A tab may carry a badge (DECISIONS 67): a status pill under its title, as the
 * demo's week tiles carry "Scheduled" or "Ready for you". When any tab has one
 * the items become two-line tiles inside the same track, the title in the
 * demo's overline over its pill, the thumb a rounded tile under the chosen one;
 * the thumb's slide and the labels' colour change are the track's own, and the
 * pills sit inside the track's clip, so a row that scrolls carries them along.
 */
import { Children, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { keepInPlace } from "@/lib/keep-in-place";
import * as TabsPrimitive from "@radix-ui/react-tabs";
import Badge from "./Badge";
import { RevealScope } from "./form-context-b";
import { EASE_CSS, fromNow, useReduce } from "./motion";
import { useTrack } from "./track";
import { weightStyle, type ComponentProps, type Tone } from "./types";

/** What takes focus inside a panel: an enabled control, a link, or a roving group's current item. */
const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** A tab's pill: the canon's TAB_BADGE_FIELDS, resolved when bound. */
export interface TabBadge {
  label: string;
  tone?: string;
}

export interface TabSpec {
  title: string;
  child?: ReactNode;
  badge?: TabBadge | string | null;
}

/** A tab's pill as it is drawn: a label with words in it, or nothing. */
function badgeOf(badge: TabSpec["badge"]): TabBadge | null {
  if (typeof badge === "string") return badge.trim() ? { label: badge } : null;
  if (!badge || typeof badge !== "object" || typeof badge.label !== "string" || !badge.label.trim()) return null;
  return { label: badge.label, tone: typeof badge.tone === "string" ? badge.tone : undefined };
}

/** Badge's host props, for a pill the track draws itself: display only, nothing to press. */
const NO_ACTION = () => {};

export interface TabsProps {
  tabs: TabSpec[];
}

export default function Tabs({ id, tabs, children, accessibility, weight, density }: ComponentProps<TabsProps>) {
  const reduce = useReduce();
  const specs = Array.isArray(tabs) ? tabs.filter((tab) => tab && typeof tab === "object" && typeof tab.title === "string") : [];
  const badges = specs.map((tab) => badgeOf(tab.badge));
  const badged = badges.some(Boolean);
  const panels = Children.toArray(children);
  const [active, setActive] = useState("0");
  const direction = useRef(1);
  const lastActive = useRef(active);
  if (lastActive.current !== active) {
    direction.current = Number(active) > Number(lastActive.current) ? 1 : -1;
    lastActive.current = active;
  }
  const index = Math.min(specs.length - 1, Math.max(0, Number(active) || 0));
  const count = specs.length;
  const keys = useMemo(() => Array.from({ length: count }, (_, i) => String(i)), [count]);
  const track = useTrack(keys, String(index));
  // The track's top on screen when a tab is chosen; after the swap it is put back there (lib/keep-in-place.ts).
  const root = useRef<HTMLDivElement>(null);
  const trackTop = useRef<number | null>(null);
  const choose = (value: string) => {
    const anchor = root.current?.querySelector(":scope > .uc-track");
    trackTop.current = anchor ? anchor.getBoundingClientRect().top : null;
    setActive(value);
  };
  useLayoutEffect(() => {
    const before = trackTop.current;
    trackTop.current = null;
    const anchor = root.current?.querySelector(":scope > .uc-track");
    if (before !== null && anchor) keepInPlace(anchor, before);
  }, [index]);
  const bodies = useRef<(HTMLDivElement | null)[]>([]);
  // A panel is a tab stop only while nothing in it takes focus (the APG tabs pattern): a live form's panel hands Tab
  // straight to its field, an answered one, whose fields are locked, still takes focus so it can be read.
  const [stops, setStops] = useState<boolean[]>([]);
  // Read after every render, since a panel's content (and its form's lock) can change without the tab list changing;
  // the state only moves when a panel's answer does, so this settles in one pass.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const next = bodies.current.slice(0, count).map((body) => !body?.querySelector(FOCUSABLE));
    setStops((last) => (last.length === next.length && last.every((stop, i) => stop === next[i]) ? last : next));
  });
  const shown = useRef(index);
  const still = useRef(reduce);
  still.current = reduce;
  // The panel brought forward fades in, sliding 10 px from the side it comes from (not under reduced motion); the one
  // it replaces is hidden at once. A Web Animation, run by the compositor and leaving nothing on the panel; with no Web
  // Animations the panel is drawn at rest. Keyed on the index alone, so nothing else stops a fade half way.
  useLayoutEffect(() => {
    if (shown.current === index) return;
    shown.current = index;
    const body = bodies.current[index];
    if (typeof body?.animate !== "function") return;
    const fade: PropertyIndexedKeyframes = { opacity: [0, 1] };
    if (!still.current) fade.transform = [`translateX(${direction.current * 10}px)`, "none"];
    const move = fromNow(body.animate(fade, { duration: 160, easing: EASE_CSS }));
    return () => move.cancel();
  }, [index]);
  return (
    <TabsPrimitive.Root
      ref={root}
      value={String(index)}
      onValueChange={choose}
      className="uc-tabs"
      data-view="Tabs"
      data-badges={badged ? "true" : undefined}
      style={weightStyle(weight)}
      data-density={density}
    >
      <div ref={track.frame} className="uc-track">
        {/* The row is not a tab stop: the chosen tab is (Radix would otherwise give the list tabindex 0 and forward focus). */}
        <TabsPrimitive.List ref={track.row} className="uc-track-row" aria-label={accessibility?.label} tabIndex={-1}>
          {track.thumb}
          {specs.map((tab, i) => {
            const badge = badges[i];
            return (
              <TabsPrimitive.Trigger key={i} ref={track.item(String(i))} value={String(i)} className="uc-track-item" tabIndex={i === index ? 0 : -1}>
                <span className="uc-track-label">{tab.title}</span>
                {badge ? <Badge id={`${id}-badge-${i}`} label={badge.label} tone={badge.tone as Tone | undefined} onAction={NO_ACTION} readOnly density={density} live={false} /> : null}
              </TabsPrimitive.Trigger>
            );
          })}
        </TabsPrimitive.List>
      </div>
      {specs.map((tab, i) => {
        const panel = tab.child != null && typeof tab.child !== "string" ? tab.child : panels[i];
        return (
          <TabsPrimitive.Content key={i} value={String(i)} forceMount hidden={i !== index} tabIndex={stops[i] === false ? -1 : 0} className="uc-tabpanel">
            <div
              ref={(body) => {
                bodies.current[i] = body;
              }}
            >
              <RevealScope reveal={() => setActive(String(i))}>{panel ?? null}</RevealScope>
            </div>
          </TabsPrimitive.Content>
        );
      })}
    </TabsPrimitive.Root>
  );
}
