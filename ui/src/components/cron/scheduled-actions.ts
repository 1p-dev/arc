// The one action list behind a job's ⋮ menu and its right-click menu, and
// the route to a job's page.

import { ArrowUpRight, Copy, Pause, Pencil, Play, Trash2 } from "lucide-react";

import type { RowAction } from "@/components/RowActionsMenu";
import type { CronJob } from "./cron-utils";
import { isTimerJob } from "./scheduled-model";

export interface JobActionHandlers {
  onToggle: (enabled: boolean) => void;
  onRun: () => void;
  onEdit: () => void;
  onClone: () => void;
  cloneDisabled?: boolean;
  cloneDisabledReason?: string | null;
  onRequestDelete: () => void;
}

/** The one action list behind a job's ⋮ menu, its right-click menu and its page's menu. */
export function jobActions(
  job: CronJob,
  handlers: JobActionHandlers & {
    /** Opens the job's own page; left out on that page. */
    onOpen?: () => void;
  },
): RowAction[] {
  const timer = isTimerJob(job);
  const running = Boolean(job.state.runningAtMs);
  return [
    { key: "run", label: "Run now", icon: Play, onSelect: handlers.onRun, disabled: running },
    job.enabled
      ? { key: "pause", label: "Pause", icon: Pause, onSelect: () => handlers.onToggle(false) }
      : { key: "resume", label: "Resume", icon: Play, onSelect: () => handlers.onToggle(true) },
    ...(!timer
      ? [
          { key: "edit", label: "Edit", icon: Pencil, onSelect: handlers.onEdit, separatorBefore: true },
          {
            key: "clone",
            label: "Clone",
            icon: Copy,
            onSelect: handlers.onClone,
            disabled: handlers.cloneDisabled,
            hint: handlers.cloneDisabledReason ?? undefined,
          },
        ]
      : []),
    ...(handlers.onOpen
      ? [{ key: "open", label: "Open", icon: ArrowUpRight, onSelect: handlers.onOpen, separatorBefore: timer }]
      : []),
    { key: "delete", label: "Delete", icon: Trash2, destructive: true, separatorBefore: true, onSelect: handlers.onRequestDelete },
  ];
}

export function jobHref(job: Pick<CronJob, "id">): string {
  return `/cron/${encodeURIComponent(job.id)}`;
}
