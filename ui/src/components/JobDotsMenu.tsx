import { useState } from "react";
import { CheckCircle2, Loader2, MoreVertical, Trash2, Archive } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover";
import type { Job } from "@/gateway/jobsApi";

interface Props {
  job: Job;
  onClose?: () => void;
  onArchive?: () => void;
  onDelete?: () => void;
}

function jobSlugDisplay(job: Job): string {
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
    <div className="flex gap-2 py-1.5 border-b border-border last:border-b-0">
      <span className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wide w-20 shrink-0 pt-0.5">
        {label}
      </span>
      <span className="text-xs text-foreground flex-1 min-w-0 break-words">{children}</span>
    </div>
  );
}

export default function JobDotsMenu({ job, onClose, onArchive, onDelete }: Props) {
  const [open, setOpen] = useState(false);
  const [closing, setClosing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const summary = job.shortDescription?.trim() || job.description?.trim();
  const slug = jobSlugDisplay(job);
  const coord = job.team.coordinator;
  const memberCount = job.team.members.length;
  const config = job.team.config;

  const handleClose = async () => {
    if (!onClose) return;
    setClosing(true);
    try {
      onClose();
    } finally {
      setClosing(false);
      setOpen(false);
    }
  };

  const handleArchive = async () => {
    if (!onArchive) return;
    setArchiving(true);
    try {
      onArchive();
    } finally {
      setArchiving(false);
      setOpen(false);
    }
  };

  const handleDelete = async () => {
    if (!onDelete) return;
    setDeleting(true);
    try {
      onDelete();
    } finally {
      setDeleting(false);
      setOpen(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="inline-flex items-center justify-center w-7 h-7 rounded-md border border-border text-muted-foreground hover:bg-accent hover:text-foreground transition-colors"
          title="Job details"
        >
          <MoreVertical className="w-3.5 h-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-3 text-sm">
        {summary && (
          <Row label="Description">
            {summary.length > 200 ? `${summary.slice(0, 197).trimEnd()}...` : summary}
          </Row>
        )}
        <Row label="Slug">
          <span className="font-mono text-[12px] text-muted-foreground">{slug}</span>
        </Row>
        <Row label="Coordinator">
          {coord.agentId} ({coord.role})
          {coord.mode === "delegate" && (
            <span className="ml-1 text-[11px] px-1.5 py-0.5 rounded bg-info/20 text-info font-medium">
              delegate
            </span>
          )}
        </Row>
        <Row label="Team">
          {memberCount} member{memberCount !== 1 ? "s" : ""}
          {config.planApproval && " · Plan approval: on"}
          {config.maxSpawnDepth != null && ` · Depth: ${config.maxSpawnDepth}`}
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

        {(onClose || onArchive || onDelete) && (
          <div className="flex gap-2 pt-2 mt-1 border-t border-border">
            {onClose && job.status === "active" && (
              <button
                type="button"
                onClick={() => void handleClose()}
                disabled={closing}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-success/30 text-xs font-medium text-success hover:bg-success/10 transition-colors disabled:opacity-50"
              >
                {closing ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />}
                Close Job
              </button>
            )}
            {onArchive && job.status !== "archived" && (
              <button
                type="button"
                onClick={() => void handleArchive()}
                disabled={archiving}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-border text-xs font-medium text-muted-foreground hover:bg-accent transition-colors disabled:opacity-50"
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
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-destructive/30 text-xs font-medium text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50"
              >
                {deleting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Trash2 className="w-3 h-3" />}
                Delete
              </button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
