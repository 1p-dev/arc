import { useCallback, useState, type ReactNode } from "react";

import { NotesDrawer } from "@/components/notes/NotesDrawer";
import {
  PROVIDER_STATUS_WIDGET_KEY,
  isCornerWidgetDormant,
  orderCornerWidgets,
  type CornerWidget,
  type CornerWidgetContext,
} from "@/components/shell/corner-items";
import { ProviderStatusDetails, ProviderStatusPanel } from "@/components/shell/provider-status/ProviderStatusPanel";
import { useProviderStatus } from "@/components/shell/provider-status/useProviderStatus";
import { useCornerWidgets, useShellCorner, useTokensToday } from "@/components/shell/useShellCorner";
import { segmentBytes } from "@/components/system-resources/SystemResourcesChip";
import { SystemResourcesPanel } from "@/components/system-resources/SystemResourcesPanel";
import { useResourcesReading } from "@/components/system-resources/useResourcesReading";
import { useAlertAttention } from "@/hooks/use-alert-attention";
import type { BellReadout, BellStatus } from "./BellSheet";

const RESOURCES_WIDGET_KEY = "resources";
const NOTES_WIDGET_KEY = "notes";

/**
 * The status corner's readouts as the phone's bell carries them (private-repo/1p/plans/mobile-shell/, section 04;
 * Frank, 2026-11-15: the status corner is the bell alone, the readouts one press away). The widgets chosen for the
 * corner (the same stored layout as the desktop's, provider status first, a "whenActive" one only while it has
 * something to say) become the bell sheet's rows: provider status and resources open their own panels in the sheet's
 * place, from the same state the desktop's segments hold; notes opens its sheet; the rest open the page their figure
 * comes from. A chosen readout's alert is the bell's, red until it clears, so the corner gives up its rounds without
 * hiding a problem. On every page with a corner, since the sheet costs the row no room.
 *
 * `overlays` are what a row opens that outlives the sheet (the account window, the notes sheet); the corner mounts
 * them beside the bell.
 */
export function usePhoneBellStatus({ activeJobs, scheduledTasks }: { activeJobs: number; scheduledTasks: number }): {
  status: BellStatus;
  overlays: ReactNode;
} {
  const widgets = useCornerWidgets();
  const { items } = useShellCorner();
  const provider = useProviderStatus();
  const resources = useResourcesReading();
  const [resourcesOpen, setResourcesOpen] = useState(false);
  const resourceAttention = useAlertAttention(resources.activeAlertKeys, { ready: resources.ready, selected: resourcesOpen });
  const [notesOpen, setNotesOpen] = useState(false);
  // The token figure shows only in its row, so it is fetched only while the sheet is open; the other readouts' state
  // runs all the time, since their alerts are the bell's.
  const [sheetOpen, setSheetOpen] = useState(false);
  const onSheetOpenChange = useCallback((open: boolean) => setSheetOpen(open), []);
  const tokensToday = useTokensToday(sheetOpen && items.includes("tokens"));

  const { data, snapshot } = resources;
  const ctx: CornerWidgetContext = {
    agentsRunning: data?.available ? data.agentsRunning : null,
    tokensToday,
    memory: snapshot
      ? {
          workingSetBytes: snapshot.memory.workingSetBytes,
          percent: snapshot.memory.fraction === null ? null : snapshot.memory.fraction * 100,
        }
      : null,
    activeJobs,
    scheduledTasks,
  };
  const chosen = orderCornerWidgets(
    items
      .map((key) => widgets.find((widget) => widget.key === key))
      .filter((widget): widget is CornerWidget => widget !== undefined && !isCornerWidgetDormant(widget, ctx)),
  );

  let alarms = 0;
  let animate = false;
  const attention: string[] = [];
  const readouts: BellReadout[] = [];
  for (const widget of chosen) {
    const base = { key: widget.key, label: widget.label, icon: widget.icon };
    if (widget.key === PROVIDER_STATUS_WIDGET_KEY) {
      // As the segment does, nothing until the accounts are read, so the row never says "0 ok" for a pending answer.
      if (provider.accounts === null) continue;
      const { alertCount, hasProviderAlert } = provider;
      if (hasProviderAlert) {
        alarms += alertCount;
        animate ||= provider.shouldAnimateProviderAlert;
        attention.push(provider.providerAttentionKey);
      }
      readouts.push({
        ...base,
        value: hasProviderAlert ? `${alertCount} ${alertCount === 1 ? "alert" : "alerts"}` : `${provider.chips.length} ok`,
        alarm: hasProviderAlert,
        open: {
          kind: "panel",
          render: (dismiss) => <ProviderStatusPanel status={provider} onDismiss={dismiss} />,
          onOpenChange: provider.handleOpenChange,
        },
      });
    } else if (widget.key === RESOURCES_WIDGET_KEY) {
      if (!resources.shown || !data || !snapshot) continue;
      if (resources.alert) {
        alarms += 1;
        animate ||= resourceAttention.shouldAnimate;
        attention.push(resources.activeAlertKeys.join("|"));
      }
      const percent = resources.memPct === null ? "" : ` · ${Math.round(resources.memPct)}%`;
      readouts.push({
        ...base,
        value: resources.stale ? "Stale" : `${segmentBytes(snapshot.memory.workingSetBytes)}${percent}`,
        alarm: resources.alert,
        open: {
          kind: "panel",
          render: (dismiss) => (
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <SystemResourcesPanel
                snapshot={snapshot}
                recent={data.recent}
                stale={resources.stale}
                browser={data.browser}
                execReservations={data.execReservations}
                agentsRunning={data.agentsRunning ?? 0}
                activeJobs={activeJobs}
                scheduledTasks={scheduledTasks}
                onClose={dismiss}
              />
            </div>
          ),
          onOpenChange: (open) => {
            setResourcesOpen(open);
            if (open) resourceAttention.acknowledge();
          },
        },
      });
    } else if (widget.key === NOTES_WIDGET_KEY) {
      readouts.push({ ...base, value: null, alarm: false, open: { kind: "action", run: () => setNotesOpen(true) } });
    } else if (widget.route) {
      readouts.push({ ...base, value: widget.preview?.(ctx) ?? null, alarm: false, open: { kind: "page", to: widget.route } });
    } else {
      // An agent's widget with no page of its own keeps its own control, at the row's end.
      readouts.push({ ...base, value: null, alarm: false, open: { kind: "control", node: widget.render(ctx) } });
    }
  }

  const overlays = (
    <>
      <ProviderStatusDetails status={provider} />
      {items.includes(NOTES_WIDGET_KEY) ? <NotesDrawer open={notesOpen} onOpenChange={setNotesOpen} /> : null}
    </>
  );
  return { status: { alarms, attentionKey: attention.join("|"), animate, readouts, onSheetOpenChange }, overlays };
}
