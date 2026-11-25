/**
 * The "nothing shifts" gallery: the three shared pieces the operator's UI principles of 25 Nov 2026 caught
 * (dev-skills/router-design, "Principles for any UI we make"), drawn as the app draws them, so a real browser can show
 * what jsdom cannot: an underline tab row (a selected tab's weight must not move its neighbours), an expander whose
 * first and last children have margins (it must not snap at the end of opening), a Radix collapsible with padding on its
 * body (it must open as a whole, not appear at once), a card tab's body taller than its tab (its scroll bar must take no
 * room), and a file tab's viewer with a long markdown file (the same). `gallery-no-shift.shoot.mjs` shoots and measures
 * it; it stands the chat's card mount in with `gallery-no-shift.card-stub.tsx`. Nothing here ships. Query: `theme=dark`.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { AnimatedCollapse } from "../src/components/assistant-ui/thread/disclosure";
import { CardTabBody } from "../src/components/panels/CardTabBody";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../src/components/ui/collapsible";
import { Tabs, TabsList, TabsTrigger } from "../src/components/ui/tabs";
import FileViewer from "../src/components/workspace/FileViewer";

/** A markdown file many screens tall, as a file tab beside the chat shows one. */
const LONG_FILE = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} of a file that is longer than its tab, so the tab scrolls.`).join("\n\n");

const params = new URLSearchParams(window.location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
document.body.classList.add("bg-background", "text-foreground");

const TABS = ["Overview", "Activity", "Members", "Settings"];

function Gallery() {
  const [tab, setTab] = useState(TABS[0]);
  const [open, setOpen] = useState(false);
  return (
    <main className="mx-auto flex max-w-3xl flex-col gap-10 p-8">
      <section data-section="tabs">
        <h2 className="mb-3 text-sm text-muted-foreground">Underline tabs</h2>
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList variant="underline">
            {TABS.map((name) => (
              <TabsTrigger key={name} variant="underline" value={name}>
                {name}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </section>
      <section data-section="collapse">
        <h2 className="mb-3 text-sm text-muted-foreground">An expander with margined children</h2>
        <button type="button" data-toggle className="rounded-md border px-3 py-1 text-sm" onClick={() => setOpen((was) => !was)}>
          {open ? "Hide" : "Show"} details
        </button>
        <div data-collapse-box className="mt-2 rounded-md border">
          <AnimatedCollapse open={open}>
            <p className="mx-3 my-4 text-sm">The first paragraph, with a margin above it.</p>
            <p className="mx-3 my-4 text-sm">The last paragraph, with a margin below it.</p>
          </AnimatedCollapse>
        </div>
        <p className="mt-2 text-sm text-muted-foreground" data-below>
          The line under the expander.
        </p>
      </section>
      <section data-section="radix">
        <h2 className="mb-3 text-sm text-muted-foreground">A collapsible with padding on its body (settings rows, task cards)</h2>
        <Collapsible>
          <CollapsibleTrigger data-radix-toggle className="rounded-md border px-3 py-1 text-sm">
            Toggle details
          </CollapsibleTrigger>
          <div data-radix-box className="mt-2 rounded-md border">
            <CollapsibleContent className="space-y-2 px-3 py-3">
              <p className="text-sm">The first row of the body.</p>
              <p className="text-sm">The last row of the body.</p>
            </CollapsibleContent>
          </div>
        </Collapsible>
        <p className="mt-2 text-sm text-muted-foreground" data-radix-below>
          The line under the collapsible.
        </p>
      </section>
      <section data-section="card-tab">
        <h2 className="mb-3 text-sm text-muted-foreground">A card tab taller than its tab</h2>
        <div data-card-box className="h-72 w-[26rem] rounded-md border">
          <CardTabBody uiId="ui_tall" callbacks={{}} />
        </div>
      </section>
      <section data-section="file-tab">
        <h2 className="mb-3 text-sm text-muted-foreground">A file tab with a long markdown file</h2>
        <div data-file-box className="h-72 w-[26rem] rounded-md border">
          <FileViewer content={LONG_FILE} mimeType="text/markdown" fileName="long.md" className="h-full" />
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
