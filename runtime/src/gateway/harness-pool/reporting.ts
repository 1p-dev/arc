/**
 * Whether a harness's sessions report to the harness's maker, and load its maker's connectors (A-1125-41, 25 Nov
 * 2026). Frank: "make it an option on the harness page", then "if its been off already then leave the claude thing off
 * by default for all" (14:46): both are off by default, for every harness and every account, on every machine.
 *
 * Each is a setting of the harness, kept with its list (`HarnessPoolRecord.reporting`, `.connectors`), shown on Admin,
 * Harnesses, and turned on there by the operator. Off, Arc applies the harness's documented opt-outs from its canon
 * definition (`HarnessDefinition.reporting.off`, `.connectors.off`) on every start, on any machine
 * (`acp/harness-client/session-facts.ts`); on, it sets none, and takes the image's own out of the harness's environment
 * (`launch.ts`). It is read with the session's other facts, as it opens and before each turn, so a change reopens a
 * running session at its next turn (`acp/harness-client/live-session.ts`, "facts-changed").
 */

import type { HarnessDefinition, HarnessReporting } from "../../canon/harnesses/index.js";
import type { HarnessPoolRecord, HarnessSettingChoice } from "./list.js";

/** A harness's two settings as a session starts with them. */
export type HarnessSessionReporting = { reporting: boolean; connectors: boolean };

/** Where a setting's value came from: the operator's choice, or the default (off). */
export type HarnessSettingSource = "chosen" | "default";

/** Pure. One setting: the operator's choice, else off. */
export function resolveHarnessSetting(choice: HarnessSettingChoice | undefined): {
  on: boolean;
  source: HarnessSettingSource;
} {
  return choice ? { on: choice === "on", source: "chosen" } : { on: false, source: "default" };
}

/** Pure. Both settings for a session starting now, from the harness's stored choices. */
export function resolveHarnessSessionReporting(
  record: Pick<HarnessPoolRecord, "reporting" | "connectors"> | undefined,
): HarnessSessionReporting {
  return {
    reporting: resolveHarnessSetting(record?.reporting).on,
    connectors: resolveHarnessSetting(record?.connectors).on,
  };
}

/**
 * Pure. The record with one setting chosen, or put back on its default (`"default"`). Its accounts and the accounts
 * kept out are untouched.
 */
export function withHarnessSetting(
  record: HarnessPoolRecord | undefined,
  setting: "reporting" | "connectors",
  value: HarnessSettingChoice | "default",
): HarnessPoolRecord {
  const next: HarnessPoolRecord = { ...(record ?? { accounts: [] }) };
  if (value === "default") {
    delete next[setting];
  } else {
    next[setting] = value;
  }
  return next;
}

/** One setting as the page and the tool show it: what it is now, and whether the operator chose it. */
export type HarnessSettingView = { on: boolean; source: HarnessSettingSource; choice?: HarnessSettingChoice };

/**
 * A harness's two settings as Admin, Harnesses and the `harness_pools` tool show them. `reporting` is absent for a
 * harness that sends no reports of its own (OpenCode: `noReporting` says so), `connectors` for one that loads none.
 */
export type HarnessSettingsView = {
  maker: string;
  reporting?: HarnessSettingView & {
    /** What Arc sets while it is off, in words: its variables, its flag or its settings. */
    switches: string;
    alsoStops?: string;
    note?: string;
    sources: readonly string[];
  };
  noReporting?: string;
  /** `doc`: where the switch is documented. */
  connectors?: HarnessSettingView & { service: string; switches: string; doc: string };
};

/** Pure. What Arc sets to turn a harness's reports off, in words. */
export function harnessReportingSwitches(off: Extract<HarnessReporting, { off: unknown }>["off"]): string {
  return [
    ...Object.entries(off.env ?? {}).map(([name, value]) => `${name}=${value}`),
    ...(off.args ?? []),
    ...(off.config ? [off.config] : []),
  ].join(", ");
}

/** Pure. The settings view of a harness, from its definition and its stored choices. */
export function harnessSettingsView(
  definition: Pick<HarnessDefinition, "reporting" | "connectors">,
  record: Pick<HarnessPoolRecord, "reporting" | "connectors"> | undefined,
): HarnessSettingsView {
  const setting = (choice: HarnessSettingChoice | undefined): HarnessSettingView => ({
    ...resolveHarnessSetting(choice),
    ...(choice ? { choice } : {}),
  });
  const { reporting, connectors } = definition;
  return {
    maker: reporting.maker,
    ...("off" in reporting
      ? {
          reporting: {
            ...setting(record?.reporting),
            switches: harnessReportingSwitches(reporting.off),
            ...(reporting.alsoStops ? { alsoStops: reporting.alsoStops } : {}),
            ...(reporting.note ? { note: reporting.note } : {}),
            sources: reporting.sources,
          },
        }
      : { noReporting: reporting.none }),
    ...(connectors
      ? {
          connectors: {
            ...setting(record?.connectors),
            service: connectors.service,
            switches: harnessReportingSwitches({ env: connectors.off.env }),
            doc: connectors.source,
          },
        }
      : {}),
  };
}
