import { useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useProjectActionGuard } from "@/hooks/useProjectActionGuard";
import type { AgentEntry } from "@/monitors/agents";
import { registerProjectEntityCreated, registerProjectEntityDeleted } from "@/monitors/projects";
import CronJobForm from "./CronJobForm";
import type { CronJob } from "./cron-utils";

type Api = {
  addJob: (params: Record<string, unknown>) => Promise<CronJob | null>;
  updateJob: (id: string, patch: Record<string, unknown>) => Promise<CronJob | null>;
  removeJob: (id: string) => Promise<boolean>;
  runJob: (id: string) => Promise<boolean>;
};

/**
 * What both Scheduled pages can do to a job, in one place: create, edit,
 * clone, pause or resume, run now and delete, with the editor sheet and the
 * delete confirmation they open. The list and a job's own page call the same
 * handlers, so a rule here (the project guard on create and clone, the
 * project membership written on create and dropped on delete) holds on both.
 */
export function useScheduledJobActions({
  api,
  refresh,
  agents,
  runtimeTimezone,
  onDeleted,
}: {
  api: Api;
  refresh: () => void;
  agents: AgentEntry[];
  runtimeTimezone?: string;
  /** After a delete succeeds, e.g. to leave the deleted job's page. */
  onDeleted?: (job: CronJob) => void;
}) {
  const gw = useGateway();
  const { enabled: projectsEnabled, lastProjectId, requireProjectId } = useProject();
  const createGuard = useProjectActionGuard("create");

  const [formOpen, setFormOpen] = useState(false);
  const [formTab, setFormTab] = useState<"details" | "projects">("details");
  const [editingJob, setEditingJob] = useState<CronJob | null>(null);
  const [cloneSource, setCloneSource] = useState<CronJob | null>(null);
  const [busy, setBusy] = useState(false);
  // The delete confirmation is the page's, not the row's, so it survives the
  // row unmounting when the list refreshes after the delete.
  const [deleteTarget, setDeleteTarget] = useState<CronJob | null>(null);

  const closeForm = () => {
    setFormOpen(false);
    setEditingJob(null);
    setCloneSource(null);
  };

  const create = () => {
    if (createGuard.disabled) return;
    setEditingJob(null);
    setCloneSource(null);
    setFormTab("details");
    setFormOpen(true);
  };

  const edit = (job: CronJob, tab: "details" | "projects" = "details") => {
    setEditingJob(job);
    setCloneSource(null);
    setFormTab(tab);
    setFormOpen(true);
  };

  const clone = (job: CronJob) => {
    if (createGuard.disabled) return;
    setEditingJob(null);
    setCloneSource(job);
    setFormTab("details");
    setFormOpen(true);
  };

  const submit = async (payload: Record<string, unknown>) => {
    const createProjectId = editingJob
      ? null
      : projectsEnabled
        ? requireProjectId()
        : lastProjectId;
    if (!editingJob && (createGuard.disabled || !createProjectId)) return;

    setBusy(true);
    try {
      if (editingJob) {
        await api.updateJob(editingJob.id, payload);
        toast.success(`Updated "${payload.name ?? editingJob.name}"`);
      } else {
        const created = await api.addJob(payload);
        if (projectsEnabled && created && createProjectId) {
          await registerProjectEntityCreated(gw, "scheduled_task", created.id, [createProjectId]);
        }
        toast.success(`Created "${payload.name}"`);
      }
      closeForm();
      refresh();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Operation failed");
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (job: CronJob, enabled: boolean) => {
    try {
      await api.updateJob(job.id, { enabled });
      refresh();
    } catch {
      toast.error(enabled ? `Couldn't resume "${job.name}"` : `Couldn't pause "${job.name}"`);
    }
  };

  const run = async (job: CronJob) => {
    try {
      const ok = await api.runJob(job.id);
      if (ok === false) throw new Error("refused");
      toast.success(`Started "${job.name}"`);
      // The run shows as running once the scheduler has picked it up.
      setTimeout(refresh, 1500);
    } catch {
      toast.error(`Couldn't run "${job.name}"`);
    }
  };

  const confirmDelete = () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    // Close the dialog first so Radix can clean up body styles, then delete.
    setDeleteTarget(null);
    api.removeJob(target.id).then(
      async (ok) => {
        if (ok === false) {
          toast.error(`Couldn't delete "${target.name}"`);
          return;
        }
        if (projectsEnabled) await registerProjectEntityDeleted(gw, "scheduled_task", target.id).catch(() => undefined);
        toast.success(`Deleted "${target.name}"`);
        if (onDeleted) onDeleted(target);
        else refresh();
      },
      () => { toast.error(`Couldn't delete "${target.name}"`); },
    );
  };

  const agentList = useMemo(() => agents.map((agent) => ({ id: agent.id, name: agent.name ?? agent.id })), [agents]);

  const dialogs: ReactNode = (
    <>
      {/* Mounted only while open, so no stale Radix overlay is left behind. */}
      {formOpen ? (
        <CronJobForm
          open={formOpen}
          onClose={closeForm}
          onSubmit={submit}
          editingJob={editingJob}
          cloneSource={editingJob ? null : cloneSource}
          agents={agentList}
          busy={busy}
          runtimeTimezone={runtimeTimezone}
          initialTab={formTab}
        />
      ) : null}
      <AlertDialog open={!!deleteTarget} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete scheduled job</AlertDialogTitle>
            <AlertDialogDescription>
              Delete "{deleteTarget?.name}"? It stops running, and this cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              className="bg-destructive text-destructive-foreground hover:bg-destructive"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );

  return {
    createGuard,
    create,
    edit,
    clone,
    toggle,
    run,
    requestDelete: setDeleteTarget,
    dialogs,
  };
}

export type ScheduledJobActions = ReturnType<typeof useScheduledJobActions>;
