import { useSiteSettings } from "@/contexts/SiteSettingsContext";

// Built-in help centre. A deployment can point Help at its own docs via the
// HELP_URL env var on the gateway, surfaced to the client as settings.helpUrl
// (injected into the authenticated settings echo, never persisted).
export const DEFAULT_HELP_URL = "https://host.example.com/help/";

/**
 * The help-centre URL for every Help affordance (desktop sidebar account
 * menu, mobile menu sheet): the deployment's HELP_URL when set, else the
 * built-in default. Centralised so the surfaces can't drift.
 */
export function useHelpUrl(): string {
  const { settings } = useSiteSettings();
  return settings.helpUrl || DEFAULT_HELP_URL;
}

// A geometry/popup features string is required to open a real WINDOW rather
// than a browser tab: per the window-open algorithm the noopener/noreferrer
// tokens are stripped from the features first, so a features string of only
// "noopener,noreferrer" requests no popup and modern browsers open a tab.
// Width/height are what make Firefox (and others) open a detached window;
// `popup=yes` reinforces it in Chromium. See #142.
const HELP_WINDOW_FEATURES = "popup=yes,width=1100,height=900,noopener,noreferrer";

/**
 * Open the help centre in a dedicated new window. Centralised here so the
 * desktop sidebar account menu and the mobile menu sheet share one behaviour
 * and can't drift on window features. (Mobile browsers ignore the features and
 * open a tab regardless; that's fine — the ask is about the desktop surface.)
 */
export function openHelp(helpUrl: string): void {
  window.open(helpUrl, "_blank", HELP_WINDOW_FEATURES);
}
