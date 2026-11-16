/**
 * The Viewport card of Development Testing (`components/settings/ViewportFactsCard.tsx`) in a stand-in phone shell:
 * a page column holding `<main id="main-content">` and a 64px bottom bar under the app's own name for it, so the card
 * has a shell, a page and a bar to measure. Nothing here ships; it sits outside the app's entry graph and is served by
 * `vite` from `ui/` at `/dev-cards/gallery-viewport-facts.html`. `gallery-viewport-facts.shoot.mjs` shoots it.
 *
 * Query parameters: `theme=dark`; `app=installed`, which puts the installed app's class on `<html>` as `main.tsx`
 * does, so `#root` is the fixed page holding the insets (index.css).
 */
/* eslint-disable react-refresh/only-export-components -- a page entry: it renders and exports nothing */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { ViewportFactsCard } from "../src/components/settings/ViewportFactsCard";
import { INSTALLED_APP_CLASS } from "../src/lib/installed-app";

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "dark") document.documentElement.classList.add("dark");
if (params.get("app") === "installed") document.documentElement.classList.add(INSTALLED_APP_CLASS);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <div className="flex h-dvh flex-col bg-background">
      <main id="main-content" className="min-h-0 flex-1 overflow-y-auto px-4 py-6">
        <ViewportFactsCard />
      </main>
      <nav aria-label="Primary navigation" className="h-16 shrink-0 border-t border-input bg-background" />
    </div>
  </StrictMode>,
);
