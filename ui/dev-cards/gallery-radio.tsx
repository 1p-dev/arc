/**
 * The radio gallery: the shared `RadioGroup` in the Add Fold Source form's Kind choice (two bordered labels, each a
 * radio and its words, Fold server chosen; the markup is `FoldSourcesPanel.tsx`'s), beside two boxes that settle what
 * the browser calls a circle: a `rounded-full` one that opts out of the global squircle and one that does not.
 * `ui/e2e/radio-round.spec.ts` drives it. Nothing here ships; it sits outside the app's entry graph and is served by
 * `vite` from `ui/` at `/dev-cards/gallery-radio.html`.
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { RadioGroup, RadioGroupItem } from "../src/components/ui/radio-group";

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <div className="min-h-screen bg-background p-6 text-foreground">
      <div data-gallery-kind className="space-y-2" style={{ width: 448 }}>
        <p className="text-sm font-medium">Kind</p>
        <RadioGroup defaultValue="fold" aria-label="Kind" className="grid gap-2 sm:grid-cols-2">
          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm">
            <RadioGroupItem value="fold" />
            Fold server
          </label>
          <label className="flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border px-3 text-sm">
            <RadioGroupItem value="fold-spaces" />
            Fold Space
          </label>
        </RadioGroup>
      </div>
      <div className="mt-6 flex items-center gap-2 text-xs">
        <span data-reference="circle" className="h-4 w-4 rounded-full border border-primary [corner-shape:round]" />
        circle
        <span data-reference="squircle" className="ml-4 h-4 w-4 rounded-full border border-primary" />
        squircle
      </div>
    </div>
  </StrictMode>,
);
