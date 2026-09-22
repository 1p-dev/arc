import { useState } from "react";
import { CheckCircle2, Loader2, MoreVertical, Play, Square, Trash2, Archive } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import { JobStateBadge } from "@/components/JobStateBadge";
import { useProject } from "@/contexts/ProjectContext";
import { useProjectLinks } from "@/hooks/useProjectLinks";
import { handleAvatarError, resolveAvatarRef } from "@/lib/agentAvatar";
import { jobActionAvailability } from "@/lib/jobState";
import type { JobSummary } from "@/gateway/jobsApi";
import type { AgentEntry } from "@/monitors/agents";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";

/** A lifecycle action's callback; awaited so the button's spinner is honest. */
type JobAction = () => void | Promise<void>;

interface Props {
  job: JobSummary;
  agentMap?: Map<string, AgentEntry>;
  workerLastActiveAt?: string | null;
  /** Stop the work (cancel). Shown only while the job is live. */
  onStop?: JobAction;
  /** Pick a stopped or parked job back up. */
  onResume?: JobAction;
  /**
   * Mark the job done. Named for the job, not the popover: `onClose` below is
   * the panel's own dismiss callback.
   */
  onCloseJob?: JobAction;
  onArchive?: () => void;
  onDelete?: () => void;
}

interface JobDetailsPanelProps extends Props {
  onClose?: () => void;
}

function jobSlugDisplay(job: JobSummary): string {
  const explicit = job.slug?.trim();
  if (explicit) return explicit;
  return job.title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-") || "job";
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 py-1.5 border-b border-border last:border-b-0">
      <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide w-20 shrink-0">
        {label}
      </span>
      <span className="text-xs text-foreground flex-1 min-w-0 break-words">{children}</span>
    </div>
  );
}

export function JobDetailsPanel({
  job,
  agentMap,
  workerLastActiveAt,
  onStop,
  onResume,
  onCloseJob,
  onArchive,
  onDelete,
  onClose,
}: JobDetailsPanelProps) {
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  // One busy slot for the three lifecycle actions: they are mutually exclusive
  // (a job is never both stoppable and resumable), so a single value keeps the
  // spinner on the button that was clicked and disables the rest.
  const [running, setRunning] = useState<null | "stop" | "resume" | "close">(null);
  const { enabled: projectsEnabled, projects } = useProject();
  const projectLinks = useProjectLinks("job");
  // Offer an action only where the job's state allows it -- same rule the whole
  // app uses, derived in lib/jobState.ts rather than re-guessed here.
  const { canStop, canResume, canClose } = jobActionAvailability(job);

  const runAction = async (kind: "stop" | "resume" | "close", action?: JobAction) => {
    if (!action) return;
    setRunning(kind);
    try {
      await action();
    } finally {
      setRunning(null);
      onClose?.();
    }
  };

  const summary = job.shortDescription?.trim();
  const slug = jobSlugDisplay(job);
  const coord = job.team.coordinator;
  const config = job.team.config;
  const projectId = projectLinks === null
    ? null
    : projectLinks[job.id]?.[0] ?? DEFAULT_PROJECT_ID;
  const projectName = projectId === null
    ? null
    : projects.find((project) => project.id === projectId)?.name
      ?? (projectId === DEFAULT_PROJECT_ID ? DEFAULT_PROJECT_NAME : null);

  // Coordinator + worker members, deduped, for the team avatar row.
  const teamMembers = [
    { agentId: coord.agentId, role: coord.role },
    ...job.team.members.filter((m) => m.agentId !== coord.agentId),
  ];

  const handleArchive = async () => {
    if (!onArchive) return;
    setArchiving(true);
    try {
      onArchive();
    } finally {
      setArchiving(false);
      onClose?.();
    }
  };

  const handleDelete = async () => {
    if (!onDelete) return;
    setDeleting(true);
    try {
      onDelete();
    } finally {
      setDeleting(false);
      onClose?.();
    }
  };

  return (
    <div className="text-sm">
      <Row label="Status">
        <JobStateBadge job={job} workerLastActiveAt={workerLastActiveAt} />
      </Row>
      {summary && (
        <Row label="Description">
          {summary.length > 200 ? `${summary.slice(0, 197).trimEnd()}...` : summary}
        </Row>
      )}
      {projectsEnabled && projectName && (
        <Row label="Project">{projectName}</Row>
      )}
      <Row label="Slug">
        <span className="font-mono text-[12px] text-muted-foreground">{slug}</span>
      </Row>
      <Row label="Team">
        <div className="flex flex-wrap items-center gap-1.5">
          {teamMembers.map((m) => {
            const agent = agentMap?.get(m.agentId);
            const avatarUrl = resolveAvatarRef(agent?.identity?.avatarUrl);
            const emoji = agent?.identity?.emoji;
            const initial = (agent?.name ?? m.agentId)[0]?.toUpperCase() ?? "?";
            return (
              <div
                key={m.agentId}
                title={`${agent?.name ?? m.agentId} (${m.role})`}
                className="w-7 h-7 rounded-full bg-muted flex items-center justify-center overflow-hidden shrink-0"
              >
                {avatarUrl ? (
                  <img
                    src={avatarUrl}
                    alt={m.agentId}
                    onError={handleAvatarError(agent ?? { id: m.agentId, name: agent?.name })}
                    className="w-full h-full object-cover"
                  />
                ) : emoji ? (
                  <span className="text-base leading-none">{emoji}</span>
                ) : (
                  <span className="text-[11px] font-semibold text-muted-foreground leading-none">{initial}</span>
                )}
              </div>
            );
          })}
        </div>
        {(config.planApproval || config.maxSpawnDepth != null) && (
          <div className="text-[11px] text-muted-foreground mt-1">
            {config.planApproval && "Plan approval: on"}
            {config.planApproval && config.maxSpawnDepth != null && " · "}
            {config.maxSpawnDepth != null && `Depth: ${config.maxSpawnDepth}`}
          </div>
        )}
      </Row>
      {job.workspaces.length > 0 && (
        <Row label="Workspace">
          {job.workspaces.map((ws, i) => (
            <div key={i} className="text-[12px]">
              <span className="font-mono text-muted-foreground">{ws.provider}</span>
              {ws.uri && <span className="text-muted-foreground"> — {ws.uri}</span>}
            </div>
          ))}
        </Row>
      )}
      <Row label="Job ID">
        <span className="font-mono text-[12px] text-muted-foreground">{job.id}</span>
      </Row>

      {(onStop || onResume || onCloseJob || onArchive || onDelete) && (
        <div className="flex flex-wrap gap-2 pt-2 mt-1 border-t border-border">
          {onStop && canStop && (
            <button
              type="button"
              onClick={() => void runAction("stop", onStop)}
              disabled={running !== null}
              aria-label="Stop job"
              title="Ask the workers and coordinator to stop. Nothing is deleted and the job can be resumed."
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-border text-xs font-medium text-foreground hover:bg-accent transition-colors disabled:opacity-50"
            >
              {running === "stop" ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-3 h-3" />}
              Stop job
            </button>
          )}
          {onResume && canResume && (
            <button
              type="button"
              onClick={() => void runAction("resume", onResume)}
              disabled={running !== null}
              aria-label="Resume job"
              title="Pick the work back up. The runs, tasks and workspace come back as they were."
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-border text-xs font-medium text-foreground hover:bg-accent transition-colors disabled:opacity-50"
            >
              {running === "resume" ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
              Resume job
            </button>
          )}
          {onCloseJob && canClose && (
            <button
              type="button"
              onClick={() => void runAction("close", onCloseJob)}
              disabled={running !== null}
              aria-label="Close job"
              title="Mark the job done. In-flight runs are ended and the job moves to Completed."
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-border text-xs font-medium text-foreground hover:bg-accent transition-colors disabled:opacity-50"
            >
              {running === "close" ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />}
              Close job
            </button>
          )}
          {onArchive && job.status !== "archived" && (
            <button
              type="button"
              onClick={() => void handleArchive()}
              disabled={archiving}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-border text-xs font-medium text-muted-foreground hover:bg-accent transition-colors disabled:opacity-50"
            >
              {archiving ? <Loader2 className="w-3 h-3 animate-spin" /> : <Archive className="w-3 h-3" />}
              Archive
            </button>
          )}
          {onDelete && (
            <button
              type="button"
              onClick={() => void handleDelete()}
              disabled={deleting}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-destructive/30 text-xs font-medium text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50"
            >
              {deleting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Trash2 className="w-3 h-3" />}
              Delete job
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default function JobDotsMenu(props: Props) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center justify-center w-7 h-7 rounded-xl border border-border text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          title="Job details"
        >
          <MoreVertical className="w-3.5 h-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        alignOffset={-8}
        arrow
        arrowPadding={0}
        collisionPadding={8}
        updatePositionStrategy="always"
        className="w-80 max-w-[calc(100vw-1rem)] p-3"
      >
        <JobDetailsPanel {...props} onClose={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
