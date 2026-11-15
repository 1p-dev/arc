import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { AdminSettingRow, SWITCH_REACH_CLASS } from "@/components/settings/AdminSettingRow";
import { PromptCaptureToggle } from "@/components/settings/PromptCaptureToggle";
import { Switch } from "@/components/ui/switch";
import { DEVELOPMENT_ENABLED, useDevelopmentMode } from "@/contexts/DevelopmentModeContext";
import { useDevMode } from "@/contexts/DevModeContext";

/**
 * Advanced: the Advanced and Development switches, kept in this browser (cookies, `DevModeContext` and
 * `DevelopmentModeContext`), and Prompt capture, a setting of the installation shown only while Advanced is on.
 * Development shows only on a build that allows it (`VITE_ENABLE_DEVELOPMENT`).
 */
export function RuntimeAdvancedSection() {
  const { devMode, setDevMode } = useDevMode();
  const { developmentMode, setDevelopmentMode } = useDevelopmentMode();
  return (
    <section aria-labelledby="runtime-advanced-heading" data-runtime-advanced className="space-y-4">
      <SectionHeader
        headingId="runtime-advanced-heading"
        title="Advanced"
        testId="runtime-advanced-header"
        description="Extra pages and debugging for when you are looking into something. The switches are kept in this browser."
      />
      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title="Advanced"
          help="Shows Chat Index, System Logs and the Voice Harness in the Admin menu, and Prompt capture here."
          data-runtime-advanced-switch
          control={(titleId) => (
            <Switch aria-labelledby={titleId} className={SWITCH_REACH_CLASS} checked={devMode} onCheckedChange={setDevMode} />
          )}
        />
        {DEVELOPMENT_ENABLED ? (
          <AdminSettingRow
            title="Development"
            help="Shows Development Testing in the Admin menu, and Observe once Prompt capture is on too."
            data-runtime-development-switch
            control={(titleId) => (
              <Switch
                aria-labelledby={titleId}
                className={SWITCH_REACH_CLASS}
                checked={developmentMode}
                onCheckedChange={setDevelopmentMode}
              />
            )}
          />
        ) : null}
        {/* Shown only while Advanced is on; hiding it leaves `diagnostics.promptCapture` as it was. */}
        <PromptCaptureToggle />
      </div>
    </section>
  );
}
