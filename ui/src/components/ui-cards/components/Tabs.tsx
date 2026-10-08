/**
 * Tabs with panels: every tab's content arrives with the card, so switching
 * costs no agent turn. Built on the shadcn Tabs (Radix: a roving tablist,
 * arrows move and select). Each tab owns its selected state as a lift plus
 * the soft ring; the panel sits on the page tone and the content of the panel
 * brought forward fades in with a 10 px slide in the direction of travel.
 *
 * Every panel stays mounted and the ones out of view are hidden, so what was
 * typed in another tab stays put and a field in it stays registered with its
 * form: a required field in the second tab holds the submit back, and the
 * held-back submit brings its tab forward (form-context-b, `RevealScope`).
 *
 * The host renders each tab's `child` and puts the result there (the engine
 * resolves the reference, host/binding.tsx); a gallery or a test may instead
 * hand the panels over as `children`, in order.
 */
import { Children, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { animate } from "framer-motion";
import { Tabs as TabsRoot, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { RevealScope } from "./form-context-b";
import { EASE, useReduce } from "./motion";
import { weightStyle, type ComponentProps } from "./types";

export interface TabSpec {
  title: string;
  child?: ReactNode;
}

export interface TabsProps {
  tabs: TabSpec[];
}

export default function Tabs({ tabs, children, accessibility, weight, density }: ComponentProps<TabsProps>) {
  const reduce = useReduce();
  const specs = Array.isArray(tabs) ? tabs.filter((tab) => tab && typeof tab === "object" && typeof tab.title === "string") : [];
  const panels = Children.toArray(children);
  const [active, setActive] = useState("0");
  const direction = useRef(1);
  const lastActive = useRef(active);
  if (lastActive.current !== active) {
    direction.current = Number(active) > Number(lastActive.current) ? 1 : -1;
    lastActive.current = active;
  }
  const index = Math.min(specs.length - 1, Math.max(0, Number(active) || 0));
  const bodies = useRef<(HTMLDivElement | null)[]>([]);
  const shown = useRef(index);
  const still = useRef(reduce);
  still.current = reduce;
  // The panel brought forward fades in; the one it replaces is hidden at once.
  // Keyed on the index alone, so nothing else stops a fade half way.
  useLayoutEffect(() => {
    if (shown.current === index) return;
    shown.current = index;
    const body = bodies.current[index];
    if (!body) return;
    const controls = animate(body, { opacity: [0, 1], x: [still.current ? 0 : direction.current * 10, 0] }, { duration: 0.16, ease: EASE });
    return () => controls.stop();
  }, [index]);
  return (
    <TabsRoot value={String(index)} onValueChange={setActive} className="uc-tabs-root" data-view="Tabs" style={weightStyle(weight)} data-density={density}>
      <TabsList variant="pill" className="uc-tabs" aria-label={accessibility?.label}>
        {specs.map((tab, i) => (
          <TabsTrigger key={i} value={String(i)} variant="pill" className="uc-tab uc-sel">
            {tab.title}
          </TabsTrigger>
        ))}
      </TabsList>
      {specs.map((tab, i) => {
        const panel = tab.child != null && typeof tab.child !== "string" ? tab.child : panels[i];
        return (
          <TabsContent key={i} value={String(i)} forceMount hidden={i !== index} className="uc-tabpanel">
            <div
              ref={(body) => {
                bodies.current[i] = body;
              }}
            >
              <RevealScope reveal={() => setActive(String(i))}>{panel ?? null}</RevealScope>
            </div>
          </TabsContent>
        );
      })}
    </TabsRoot>
  );
}
