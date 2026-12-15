/**
 * The org chart gallery: the generic `OrgChart` (`src/components/org-chart/`) drawn from plain trees, with no team
 * and no gateway, so a real browser can drive what jsdom only simulates. `ui/e2e/org-chart-pan.spec.ts` and
 * `ui/e2e/org-chart-full-page.spec.ts` drive it, and `gallery-org-chart.shoot.mjs` shoots it. Nothing here ships; it
 * sits outside the app's entry graph and is served by `vite` from `ui/` at `/dev-cards/gallery-org-chart.html`.
 *
 * Query parameters:
 * - `tree=platform` (default): sixteen nodes six levels deep under Morgan, a chart wider and taller than its box.
 * - `tree=arc`: an arc, three divisions and the roles under them, a small tree.
 * - `tree=real`: an arc as the live arc app draws it: long names (`arc-abcdef012345`, `Unnamed chat`), a role and an age under
 *   each, and two groups of leaves (the trays). `wide=1` gives the box 60rem by 34rem, room for all of it.
 * - `view=box` (default): the chart fills a 22rem by 28rem box, which stands where the Teams page panel did.
 * - `view=inline`: the chart in a chat-like column, in the box the chat gives it (`INLINE_HEIGHT_CLASS`), between two
 *   lines of a reply.
 * - `wheel=modifier`: only ctrl or cmd + wheel zooms the chart in its card (`wheelZoom="modifier"`, a chart inline in a
 *   page that scrolls); the inline view has room below it for a plain wheel to scroll the page.
 * - `theme=dark`.
 *
 * A press on a node opens a small dialog naming it (`[data-gallery-opened]`), standing in for what a caller does with
 * the press, so the specs can check a press after a pan is still a press and focus comes back to the node.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { INLINE_HEIGHT_CLASS, OrgChart } from "../src/components/org-chart/OrgChart";
import type { OrgChartNode } from "../src/components/org-chart/types";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../src/components/ui/dialog";

const params = new URLSearchParams(window.location.search);
const tree = params.get("tree") === "arc" ? "arc" : params.get("tree") === "real" ? "real" : "platform";
const view = params.get("view") === "inline" ? "inline" : "box";
document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
document.body.classList.add("bg-background", "text-foreground");

/** [id, name, what it is, the node it sits under]: Morgan over three leads, three under each, and a chain of three under Bramble. */
const PLATFORM: Array<[string, string, string, string?]> = [
  ["morgan", "Morgan", "Head of platform"],
  ["avery", "Avery", "Lead", "morgan"],
  ["blake", "Blake", "Lead", "morgan"],
  ["casey", "Casey", "Lead", "morgan"],
  ["ash", "Ash", "Engineer", "avery"],
  ["alder", "Alder", "Engineer", "avery"],
  ["aspen", "Aspen", "Engineer", "avery"],
  ["birch", "Birch", "Engineer", "blake"],
  ["bramble", "Bramble", "Specialist", "blake"],
  ["briar", "Briar", "Engineer", "blake"],
  ["cedar", "Cedar", "Engineer", "casey"],
  ["cypress", "Cypress", "Engineer", "casey"],
  ["clover", "Clover", "Engineer", "casey"],
  ["sage", "Sage", "Specialist", "bramble"],
  ["rowan", "Rowan", "Engineer", "sage"],
  ["wren", "Wren", "Engineer", "rowan"],
];

/** An arc as the live arc app draws it: long machine-looking names, a role and an age in the line under each, and groups of leaves. */
const REAL: Array<[string, string, string, string?]> = [
  ["main", "Mai", "Main · 1 min ago"],
  ["lead", "arc-abcdef012345", "Manager · 2 min ago", "main"],
  ["a1", "Ada 09c5c458", "Worker · 1 min ago", "lead"],
  ["a2", "Ada 7729766c", "Worker · 4 min ago", "lead"],
  ["a3", "Unnamed chat", "Worker · 1 min ago", "lead"],
  ["a4", "Hawk", "Reviewer · 3 min ago", "lead"],
  ["a5", "arc-abcdef012345-review", "Worker · 12 min ago", "lead"],
  ["a6", "Planner", "Specialist · 1 hour ago", "lead"],
  ["u", "UI manager", "Manager · 6 min ago", "main"],
  ["u1", "Designer", "Worker · 10 min ago", "u"],
  ["u2", "Records", "Worker · 2 hours ago", "u"],
  ["u3", "Unnamed chat", "Worker · 1 day ago", "u"],
  ["u4", "Mockups", "Worker · 1 min ago", "u"],
];

const ARC: Array<[string, string, string, string?]> = [
  ["arc", "Launch the product", "Arc"],
  ["build", "Build", "Division", "arc"],
  ["market", "Market", "Division", "arc"],
  ["support", "Support", "Division", "arc"],
  ["api", "API", "Team", "build"],
  ["web", "Web", "Team", "build"],
  ["ads", "Ads", "Team", "market"],
  ["press", "Press", "Team", "market"],
  ["docs", "Docs", "Team", "support"],
  ["help", "Help desk", "Team", "support"],
  ["qa", "Quality", "Team", "support"],
  ["bots", "Bots", "Team", "support"],
];

function treeOf(rows: Array<[string, string, string, string?]>): OrgChartNode[] {
  const nodes = new Map<string, OrgChartNode>(rows.map(([id, label, sublabel]) => [id, { id, label, sublabel, detail: `${label} · ${sublabel}`, children: [] }]));
  const roots: OrgChartNode[] = [];
  for (const [id, , , parent] of rows) {
    const node = nodes.get(id)!;
    if (parent) nodes.get(parent)!.children!.push(node);
    else roots.push(node);
  }
  return roots;
}

const NODES = treeOf(tree === "arc" ? ARC : tree === "real" ? REAL : PLATFORM);
const TITLE = tree === "arc" ? "Launch the product" : "Platform";

function Gallery() {
  const [opened, setOpened] = useState<OrgChartNode | null>(null);
  // What a caller does with a press: open something over the chart, and give focus back to the node on close (the Teams
  // page's sheet does the same through its `returnFocus`).
  const opener = useRef<Element | null>(null);
  const open = (node: OrgChartNode) => {
    opener.current = document.activeElement;
    setOpened(node);
  };
  const chart = (
    <OrgChart
      nodes={NODES}
      title={TITLE}
      onOpenNode={open}
      assistSurface="Org chart gallery"
      wheelZoom={params.get("wheel") === "modifier" ? "modifier" : "always"}
    />
  );
  return (
    <main className="mx-auto max-w-3xl px-4 py-8">
      {view === "inline" ? (
        <div data-section="inline" className="space-y-3 text-base">
          <p>Here is how the work is divided.</p>
          <div className={INLINE_HEIGHT_CLASS}>{chart}</div>
          <p>Research has two people under it; the rest are single roles.</p>
          {/* A page that scrolls, as a chat does: the room for a plain wheel over the chart to scroll it. */}
          <div data-gallery-spacer style={{ height: "160vh" }} />
        </div>
      ) : (
        // Sized inline: this page is outside the app's Tailwind scan, so an arbitrary class only it uses is never built.
        <div data-section="box" style={{ height: params.get("wide") === "1" ? "34rem" : "28rem", width: params.get("wide") === "1" ? "60rem" : "22rem" }}>
          {chart}
        </div>
      )}
      <Dialog open={opened !== null} onOpenChange={(open) => !open && setOpened(null)}>
        <DialogContent
          data-gallery-opened={opened?.id ?? ""}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (opener.current as HTMLElement | null)?.focus();
          }}
        >
          <DialogTitle>Opened {opened?.label}</DialogTitle>
          <DialogDescription>A stand-in for what a caller does with a press on a node.</DialogDescription>
        </DialogContent>
      </Dialog>
    </main>
  );
}

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);
