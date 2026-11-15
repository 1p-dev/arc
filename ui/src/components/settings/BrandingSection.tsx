/**
 * Admin > Branding: how the instance presents itself. Extracted from
 * Settings.tsx when Branding became its own page. The theme, once here, is on
 * Admin > User (`pages/admin/user/UserThemeSection.tsx`).
 */
import { BrandingSettingsForm } from "@/components/branding/BrandingSettingsForm";

export function BrandingSection() {
  return <BrandingSettingsForm scope="site" saveLabel="Save branding" />;
}
