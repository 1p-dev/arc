/**
 * Admin > Branding > Site: how the instance presents itself. Extracted from
 * Settings.tsx so the Branding page can split Site and User across two tabs
 * without carving up that file further.
 */
import { useTheme } from "next-themes";
import { Monitor, Moon, Sun } from "lucide-react";
import { BrandingSettingsForm } from "@/components/branding/BrandingSettingsForm";

export function BrandingSection() {
  return (
    <div className="space-y-6">
    {/* Branding */}
    <div className="space-y-4 sm:space-y-5">
      <BrandingSettingsForm scope="site" saveLabel="Save branding" />
    </div>
    </div>
  );
}

const themeOptions = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
] as const;

export function AppearanceSection() {
  const { theme, setTheme } = useTheme();

  return (
    <div className="space-y-4 sm:space-y-6">
      <div className="bg-card border border-border rounded-xl p-4 sm:p-6 space-y-3 sm:space-y-5">
        <div>
          <h2 className="text-base font-semibold text-foreground mb-0.5">Theme</h2>
          <p className="text-xs text-muted-foreground">Choose how the interface looks.</p>
        </div>

        {/* 3-up grid on mobile so the tiles fill the row width;
            reverts to inline flex on sm+. Each tile has a preview swatch
            stacked above the label for clearer visual differentiation. */}
        <div className="grid grid-cols-3 gap-2 sm:flex sm:gap-3">
          {themeOptions.map(({ value, label, icon: Icon }) => {
            const active = theme === value;
            const swatch =
              value === "light"
                ? "bg-white border-neutral-200"
                : value === "dark"
                  ? "bg-neutral-900 border-neutral-700"
                  : "bg-gradient-to-br from-white via-neutral-300 to-neutral-900 border-neutral-400";
            return (
              <button
                key={value}
                onClick={() => setTheme(value)}
                className={`flex flex-col items-center gap-2 p-3 sm:flex-row sm:gap-2 sm:px-4 sm:py-2.5 rounded-lg border text-sm font-medium transition-colors ${
                  active
                    ? "border-primary bg-primary/10 text-primary"
                    : "border-border text-muted-foreground hover:text-foreground hover:bg-accent"
                }`}
              >
                {/* Mini swatch — only renders on mobile where each tile
                    has vertical room. Desktop keeps the existing icon-then-
                    label inline pill. */}
                <div className={`sm:hidden w-full aspect-[5/3] rounded-md border ${swatch}`} />
                <div className="flex items-center gap-1.5">
                  <Icon className="w-4 h-4" />
                  {label}
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
