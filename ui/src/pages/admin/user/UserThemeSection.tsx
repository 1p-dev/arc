import { useTheme } from "next-themes";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { SegmentedFilter } from "@/components/SegmentedFilter";
import { AdminSettingRow } from "@/components/settings/AdminSettingRow";
import { Switch } from "@/components/ui/switch";
import { useSidebarLayout } from "@/hooks/useSidebarLayout";
import { THEME_OPTIONS, themeChoice, type ThemeChoice } from "@/lib/theme-choice";

/**
 * Appearance: browser-local Theme (Light, Dark or System) and the per-person Compact Sidebar toggle.
 */
export function UserThemeSection() {
  const { theme, setTheme } = useTheme();
  const [sidebarLayout, setSidebarLayout] = useSidebarLayout();
  return (
    <section aria-labelledby="admin-user-theme" data-admin-user-theme className="space-y-4">
      <SectionHeader
        headingId="admin-user-theme"
        title="Appearance"
        testId="admin-user-theme-header"
        description="How Arc looks for you. Changes apply at once."
      />
      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title="Theme"
          help="Light or dark for this browser. System follows your device's light or dark setting."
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
        <AdminSettingRow
          title="Compact Sidebar"
          help="One column with the menu above your chats, instead of the bar of icons on the left. It applies in every browser you use."
          data-compact-sidebar-row
          control={(titleId) => (
            <Switch
              checked={sidebarLayout === "compact"}
              aria-labelledby={titleId}
              data-compact-sidebar-switch
              onCheckedChange={(checked) => setSidebarLayout(checked ? "compact" : "ribbon")}
            />
          )}
        />
      </div>
    </section>
  );
}
