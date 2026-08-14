/**
 * Admin > Branding > User: the operator's own name in this workspace.
 */
import { useSiteSettings } from "@/contexts/SiteSettingsContext";
import { BrandingSettingsForm } from "@/components/branding/BrandingSettingsForm";

export function UserSection() {
  const { settings, update } = useSiteSettings();
  const inputCls =
    "w-full bg-background border border-border rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground outline-none focus:ring-1 focus:ring-ring";

  return (
    <div className="space-y-6">
      {/* Your name, role and avatar: the same form, scoped so this tab saves
          only the profile fields it shows. */}
      <BrandingSettingsForm scope="user" saveLabel="Save profile" />

      <div className="border-t border-border" />

    <div className="space-y-3 sm:space-y-4">
      <div>
        <h2 className="text-base font-semibold text-foreground mb-0.5">User</h2>
        <p className="text-xs text-muted-foreground">Your personal name inside this workspace.</p>
      </div>

      <div className="flex max-w-[360px] flex-col gap-1.5">
        <input
          className={inputCls}
          autoComplete="off"
          placeholder="User"
          value={settings.userName}
          onChange={(e) => {
            void update({ userName: e.target.value }).catch((error) => {
              console.error("[site-settings] failed to save user name", error);
            });
          }}
        />
      </div>
    </div>
    </div>
  );
}
