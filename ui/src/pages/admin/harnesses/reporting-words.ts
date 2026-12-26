import type { HarnessSettingsView, HarnessSettingView } from "@/gateway/harnessPool";

/**
 * The words of the Reporting section (runtime/src/gateway/harness-pool/reporting.ts holds the rule): what each switch
 * does, what turning it off also stops, that both are off unless the operator turns them on, and when a change reaches
 * a running session.
 */

/** Why a setting stands as it does, in a sentence. */
export function settingBecause(setting: HarnessSettingView): string {
  return setting.source === "chosen" ? `You turned it ${setting.on ? "on" : "off"}.` : "Off by default.";
}

/** The help line under "Reporting to <maker>". */
export function reportingHelp(name: string, settings: HarnessSettingsView): string {
  const reporting = settings.reporting;
  if (!reporting) {
    return settings.noReporting ?? `${name} sends no reports of its own.`;
  }
  return [
    `Telemetry and error reports ${name} sends ${settings.maker} itself, outside Arc. While it is off, Arc turns them off on every session, on any computer (${reporting.switches}).`,
    reporting.alsoStops,
    reporting.note,
    settingBecause(reporting),
  ]
    .filter(Boolean)
    .join(" ");
}

/** The help line under "Load my <service> connectors". */
export function connectorsHelp(name: string, settings: HarnessSettingsView): string {
  const connectors = settings.connectors;
  if (!connectors) return "";
  return [
    `On, ${name} loads the MCP connectors of the ${connectors.service} account it signs in with, beside the servers Arc gives it. While it is off, Arc stops that (${connectors.switches}).`,
    settingBecause(connectors),
  ].join(" ");
}

/** When a change reaches a session. */
export const SETTING_CHANGE_REACHES = "A change reaches a running session at its next turn, which reopens it.";
