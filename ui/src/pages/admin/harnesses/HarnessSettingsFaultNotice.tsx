import type { ReactNode } from "react";
import { AlertCircle, AlertTriangle } from "lucide-react";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { Notice, NoticeEnd, NoticeText, NoticeTitle } from "@/components/ui/notice";
import type { HarnessPoolView, HarnessResetKeeps } from "@/gateway/harnessPool";
import { settingsFaultStops, settingsFaultTitle } from "./harness-settings-fault-words";
import { harnessLabel, harnessTransportMode } from "./model";

/** The settings can't be read just now. They may be fine, so this offers another try and never a reset. */
export function HarnessSettingsUnavailableNotice({ harness, onRetry }: { harness: string; onRetry: () => void }) {
  const name = harnessLabel(harness);
  const fault = { state: "unavailable" } as const;
  const usesPool = harnessTransportMode(harness) === "endpoint-routed";
  return (
    <Notice role="alert" tone="warning" accent data-harness-settings-unavailable>
      <AlertCircle aria-hidden="true" />
      <NoticeTitle>{settingsFaultTitle(name, fault, usesPool)}</NoticeTitle>
      <NoticeEnd>
        <Button type="button" size="sm" variant="outline" className={ADMIN_ACTION_BUTTON_CLASS} onClick={onRetry}>
          Try again
        </Button>
      </NoticeEnd>
      <NoticeText>{settingsFaultStops(name, fault, usesPool)}</NoticeText>
    </Notice>
  );
}

/** The saved settings are damaged: which chats that stops, and what ends it. */
export function HarnessSettingsDamagedNotice({
  view,
  resetKeeps,
  children,
}: {
  view: HarnessPoolView;
  resetKeeps: HarnessResetKeeps;
  /** The reset itself, for a harness with no pool to choose. */
  children?: ReactNode;
}) {
  const name = harnessLabel(view.harness);
  const usesPool = harnessTransportMode(view.harness, view) === "endpoint-routed";
  const fault = { state: "damaged", resetKeeps } as const;
  const onlyPool = usesPool && resetKeeps === "rest";
  const after = onlyPool
    ? "Its other settings are kept, except any that can't be read. They show here again after that."
    : usesPool
      ? "This page's other settings show again after that."
      : "They can't be shown or changed until then.";
  return (
    <Notice role="alert" tone="danger" accent data-harness-settings-damaged={resetKeeps}>
      <AlertTriangle aria-hidden="true" />
      <NoticeTitle>{settingsFaultTitle(name, fault, usesPool)}</NoticeTitle>
      <NoticeText>
        {`${settingsFaultStops(name, fault, usesPool)} ${after}`}
        {children}
      </NoticeText>
    </Notice>
  );
}
