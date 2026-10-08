/**
 * Tabs with panels: every tab's content arrives with the card, so switching
 * costs no agent turn. Built on the shadcn Tabs (Radix: a roving tablist,
 * arrows move and select). Each tab owns its selected state as a lift plus
 * the soft ring; the panel sits on the page tone and its content crossfades
 * with a 10 px slide in the direction of travel.
 *
 * The host renders each tab's `child` and hands the results over as
 * `children`, in order; a tab may also carry its rendered node as `child`.
 */
import { Children, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Tabs as TabsRoot, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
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
  const current = specs[index];
  const panel = current && current.child != null && typeof current.child !== "string" ? current.child : panels[index];
  return (
    <TabsRoot value={String(index)} onValueChange={setActive} className="uc-tabs-root" data-view="Tabs" style={weightStyle(weight)} data-density={density}>
      <TabsList variant="pill" className="uc-tabs" aria-label={accessibility?.label}>
        {specs.map((tab, i) => (
          <TabsTrigger key={i} value={String(i)} variant="pill" className="uc-tab uc-sel">
            {tab.title}
          </TabsTrigger>
        ))}
      </TabsList>
      <TabsContent value={String(index)} forceMount className="uc-tabpanel">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={index}
            initial={{ opacity: 0, x: reduce ? 0 : direction.current * 10 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: reduce ? 0 : direction.current * -10 }}
            transition={{ duration: 0.16, ease: EASE }}
          >
            {panel ?? null}
          </motion.div>
        </AnimatePresence>
      </TabsContent>
    </TabsRoot>
  );
}
