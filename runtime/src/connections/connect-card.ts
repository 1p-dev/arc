import { CONNECTIONS_PAGE_PATH } from "./runtime.js";
import type { ConnectionManifest } from "./types.js";

/** The page's own address for connecting one provider: it opens that provider's steps. */
export function connectPagePath(adapter: string): string {
  return `${CONNECTIONS_PAGE_PATH}?connect=${encodeURIComponent(adapter)}`;
}

/**
 * What an agent shows when something is not connected: `ui_show` with these
 * arguments as they are. Connecting needs the person, and the page runs the same
 * steps for any agent, including one that may not run a setup itself.
 */
export function connectCard(manifest: Pick<ConnectionManifest, "id" | "label">) {
  return {
    title: `Connect ${manifest.label}`,
    components: [
      { id: "root", component: "Column", children: ["what", "go"] },
      {
        id: "what",
        component: "Text",
        text: `${manifest.label} is not connected yet. It takes a minute, in your browser.`,
      },
      { id: "go", component: "Link", href: connectPagePath(manifest.id), label: `Connect ${manifest.label}` },
    ],
  };
}
