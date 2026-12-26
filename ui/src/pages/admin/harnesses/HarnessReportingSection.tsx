import { useState } from "react";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { AdminSettingRow, SWITCH_REACH_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type { HarnessPoolView, HarnessSettingChoice, HarnessSettingView } from "@/gateway/harnessPool";
import { harnessLabel } from "./model";
import { connectorsHelp, reportingHelp, SETTING_CHANGE_REACHES } from "./reporting-words";

type Setting = "reporting" | "connectors";

/**
 * Reporting: whether the harness's sessions send telemetry and error reports to its maker, and (Claude Code) load the
 * connectors of the account it signs in with. Each is the harness's own setting, kept with its list of accounts
 * (`harnesses.settings.set`); both are off unless the operator turns them on (Frank, 25 Nov 2026).
 * An agent changes them with the `harness_pools` tool, only on the operator's own message.
 */
export function HarnessReportingSection({
  view,
  onChange,
}: {
  view: HarnessPoolView;
  /** Writes the setting; resolves once the page has read it back, and throws when the write fails. */
  onChange: (setting: Setting, value: HarnessSettingChoice | "default") => Promise<void>;
}) {
  const [pending, setPending] = useState<Setting | null>(null);
  const settings = view.settings;
  if (!settings) return null;
  const name = harnessLabel(view.harness);

  const choose = async (setting: Setting, value: HarnessSettingChoice | "default") => {
    setPending(setting);
    try {
      await onChange(setting, value);
    } catch {
      // The page has already said what went wrong; the switch shows what the runtime holds.
    } finally {
      setPending(null);
    }
  };

  const control = (setting: Setting, state: HarnessSettingView) => (titleId: string) => (
    <>
      {state.choice ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-11 px-2 text-xs sm:h-8"
          disabled={pending !== null}
          onClick={() => void choose(setting, "default")}
          data-harness-setting-default={setting}
        >
          Use default
        </Button>
      ) : null}
      <Switch
        aria-labelledby={titleId}
        className={SWITCH_REACH_CLASS}
        checked={state.on}
        disabled={pending !== null}
        onCheckedChange={(checked) => void choose(setting, checked ? "on" : "off")}
        data-harness-setting-switch={setting}
      />
    </>
  );

  return (
    <section aria-labelledby="harness-reporting-heading" data-harness-reporting className="space-y-4">
      <SectionHeader
        headingId="harness-reporting-heading"
        title="Reporting"
        testId="harness-reporting-header"
        description={`What ${name} sends ${settings.maker} by itself, beside your work. ${SETTING_CHANGE_REACHES}`}
      />
      <div className={SECTION_LIST_CLASS}>
        <AdminSettingRow
          title={`Reporting to ${settings.maker}`}
          // The switches it names are single long words, which break inside the column on a phone.
          help={<span className="break-words">{reportingHelp(name, settings)}</span>}
          data-harness-reporting-row
          {...(settings.reporting ? { control: control("reporting", settings.reporting) } : {})}
        />
        {settings.connectors ? (
          <AdminSettingRow
            title={`Load my ${settings.connectors.service} connectors`}
            help={<span className="break-words">{connectorsHelp(name, settings)}</span>}
            data-harness-connectors-row
            control={control("connectors", settings.connectors)}
          />
        ) : null}
      </div>
    </section>
  );
}
