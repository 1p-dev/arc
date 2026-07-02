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
