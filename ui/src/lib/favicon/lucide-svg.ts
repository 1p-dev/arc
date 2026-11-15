import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";

import { getProjectIconOption } from "@/components/projects/project-icons";

/**
 * One of the bundled project icons as an SVG data URL, so a canvas can draw
 * it. lucide-react ships its icons only as components, so the icon is
 * rendered once into a detached element and its markup read back: the same
 * SVG the sidebar draws, with no server renderer added to the bundle.
 *
 * The stroke is a little heavier than the page's, because the tab draws the
 * icon at about 10px, where lucide's own 2px stroke thins to a hairline.
 */
export async function lucideIconSvgUrl(name: string, size: number): Promise<string | null> {
  // Always after a tick: flushSync refuses to run inside React's own render
  // or commit, which is where the caller's effect starts.
  await Promise.resolve();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    flushSync(() => {
      root.render(createElement(getProjectIconOption(name).icon, { size, strokeWidth: 2.5 }));
    });
    const markup = host.innerHTML;
    return markup.startsWith("<svg") ? `data:image/svg+xml,${encodeURIComponent(markup)}` : null;
  } finally {
    root.unmount();
  }
}
