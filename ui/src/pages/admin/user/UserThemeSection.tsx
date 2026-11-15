import { useTheme } from "next-themes";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { AdminSettingRow } from "@/components/settings/AdminSettingRow";

type ThemeChoice = "light" | "dark" | "system";

const THEME_OPTIONS: ReadonlyArray<{ value: ThemeChoice; label: string }> = [
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
  { value: "system", label: "System" },
];

function themeChoice(theme: string | undefined): ThemeChoice {
  return theme === "dark" || theme === "system" ? theme : "light";
}

/**
 * Theme: light, dark or the device's own, for the app in this browser (next-themes, stored in the browser). It
 * applies at once and saves nothing on the server, so nobody else sees it. A short choice of three words, so the
 * house's segmented control (ui-components), not tiles.
 */
export function UserThemeSection() {
  const { theme, setTheme } = useTheme();
  return (
    <section aria-labelledby="admin-user-theme" data-admin-user-theme className="space-y-4">
      <SectionHeader
        headingId="admin-user-theme"
        title="Theme"
        testId="admin-user-theme-header"
        description="Light or dark for the app in this browser. It applies at once and changes nothing anyone else sees."
      />
      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title="Appearance"
          help="System follows your device's light or dark setting."
          control={() => (
            <SegmentedFilter<ThemeChoice>
              label="Theme"
              value={themeChoice(theme)}
              options={THEME_OPTIONS}
              onChange={setTheme}
              onCard
            />
          )}
        />
      </div>
    </section>
  );
}
