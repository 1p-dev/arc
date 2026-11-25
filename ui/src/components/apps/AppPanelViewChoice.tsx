import { useEffect, useId, useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useGateway } from "@/gateway/hooks";
import { ARC_LIVE_TABS, loadArcAppPanelView, saveArcAppPanelView, type AppPanelView } from "@/lib/app-panel-view";

const WHOLE = "whole";

/**
 * How one of Arc's own apps opens in the side panel: the whole app, or one of its tabs alone (A-1123-01; Frank, 25
 * Nov 2026, 13:08: "both ways - can we make this system flexible, so people can decide with their agents"). Shown on
 * the Apps page for an app made for a side panel that has tabs of its own (Live arc). The agent sets the same choice
 * with the `apps` tool's `prefer`.
 */
export function AppPanelViewChoice({ appName }: { appName: string }) {
  const gateway = useGateway();
  const id = useId();
  const [view, setView] = useState<AppPanelView | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    void loadArcAppPanelView(gateway ?? null, appName).then((read) => {
      if (live) setView(read);
    });
    return () => {
      live = false;
    };
  }, [gateway, appName]);

  const choose = (value: string) => {
    if (!gateway) return;
    const next: AppPanelView = value === WHOLE ? { panel: "whole" } : { panel: "tab", tab: value };
    setView(next);
    setSaving(true);
    void saveArcAppPanelView(gateway, appName, next).finally(() => setSaving(false));
  };

  return (
    <div className="flex min-h-11 items-center gap-2 text-xs text-foreground sm:min-h-8">
      <span id={id}>In the side panel</span>
      <Select value={view ? (view.panel === "tab" ? view.tab : WHOLE) : WHOLE} disabled={!view || saving} onValueChange={choose}>
        <SelectTrigger aria-labelledby={id} data-app-panel-view={appName} className="h-8 w-auto min-w-0 gap-1.5 rounded-lg px-2.5 text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={WHOLE}>Whole app</SelectItem>
          {ARC_LIVE_TABS.map((tab) => (
            <SelectItem key={tab.id} value={tab.id}>
              {tab.label} alone
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
