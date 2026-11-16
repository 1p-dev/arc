import { useEffect } from "react";
import { useLocation } from "react-router-dom";

import { useProject } from "@/contexts/ProjectContext";
import { drawFavicon } from "@/lib/favicon/draw-favicon";
import { faviconFace, faviconFaceKey, type FaviconFace } from "@/lib/favicon/favicon-face";
import { setFaviconOverride } from "@/lib/favicon/favicon-links";
import { faviconSubject } from "@/lib/favicon/favicon-subject";
import { useAgentList } from "@/monitors/hooks";

/**
 * Drawn tab icons by face, so going back to a chat or a project paints its
 * icon at once. Strings only (data URLs), so dropping one frees it; kept
 * small, as an operator moves between a handful of agents and projects.
 */
const DRAWN_LIMIT = 24;
const drawn = new Map<string, string | null>();

function remember(key: string, href: string | null): void {
  drawn.delete(key);
  drawn.set(key, href);
  if (drawn.size > DRAWN_LIMIT) drawn.delete(drawn.keys().next().value!);
}

/** For tests: forget every drawn icon. */
export function resetDrawnFavicons(): void {
  drawn.clear();
}

/**
 * The browser tab wears the face of what the page is about: the agent of the
 * open chat or agent page, else the current project's icon, else the
 * installation's own icon from Branding (lib/favicon/favicon-subject.ts). It
 * follows every route, chat and project change with no reload, and keeps the
 * previous icon while the next one draws, so the tab never flashes the
 * installation's icon between two faces.
 */
export function useFavicon(): void {
  const { pathname } = useLocation();
  const { selectedProject } = useProject();
  const agents = useAgentList();
  const subject = faviconSubject({ pathname, agents, project: selectedProject });
  const key = subject ? faviconFaceKey(faviconFace(subject)) : null;

  useEffect(() => {
    if (key === null) {
      setFaviconOverride(null);
      return;
    }
    if (drawn.has(key)) {
      setFaviconOverride(drawn.get(key)!);
      return;
    }
    let current = true;
    void drawFavicon(JSON.parse(key) as FaviconFace).then((href) => {
      remember(key, href);
      if (current) setFaviconOverride(href);
    });
    return () => {
      current = false;
    };
  }, [key]);

  // Leaving the shell gives the tab back to Branding.
  useEffect(() => () => setFaviconOverride(null), []);
}
