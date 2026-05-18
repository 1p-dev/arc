import { useEffect, useMemo, useState } from "react";
import { Check, HardDrive, Loader2, Search, Star } from "lucide-react";
import { toast } from "sonner";
import {
  useJobsApi,
  type NamedWorkspace,
  type WorkspaceRef,
} from "@/gateway/jobsApi";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  jobId: string;
  currentWorkspaces: WorkspaceRef[];
  onSaved: () => void;
}

function isWorkspaceAttached(ws: NamedWorkspace, refs: WorkspaceRef[]): boolean {
  return refs.some((r) => {
    if (r.workspaceId) return r.workspaceId === ws.id;
    return r.provider === "local" && normalise(r.uri).startsWith(normalise(ws.localPath));
  });
}

function normalise(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

const PAGE_SIZE = 30;

export default function ManageJobWorkspacesModal({
  open,
  onOpenChange,
  jobId,
  currentWorkspaces,
  onSaved,
}: Props) {
  const api = useJobsApi();
  const [allWorkspaces, setAllWorkspaces] = useState<NamedWorkspace[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  // Load named workspaces when modal opens
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setSearch("");
    setVisibleCount(PAGE_SIZE);
    api
      .listNamedWorkspaces()
      .then((list) => {
        setAllWorkspaces(list);
        const sel = new Set<string>();
        for (const ws of list) {
          if (isWorkspaceAttached(ws, currentWorkspaces)) {
            sel.add(ws.id);
          }
        }
        setSelected(sel);
      })
      .catch(() => toast.error("Failed to load workspaces."))
      .finally(() => setLoading(false));
  }, [open, api, currentWorkspaces]);

  // Reset visible count when search changes
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [search]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return allWorkspaces;
    return allWorkspaces.filter(
      (ws) =>
        ws.name.toLowerCase().includes(q) ||
        (ws.description ?? "").toLowerCase().includes(q),
    );
  }, [allWorkspaces, search]);

  const visible = filtered.slice(0, visibleCount);
  const hasMore = visibleCount < filtered.length;

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const save = async () => {
    if (selected.size === 0) {
      toast.error("Select at least one workspace.");
      return;
    }

    setSaving(true);
    try {
      const refs: WorkspaceRef[] = [];
      for (const ws of allWorkspaces) {
        if (!selected.has(ws.id)) continue;
        const existing = currentWorkspaces.find(
          (r) => (r.workspaceId ? r.workspaceId === ws.id : r.provider === "local" && normalise(r.uri).startsWith(normalise(ws.localPath))),
        );
        if (existing) {
          refs.push(existing);
        } else {
          refs.push({ provider: "local", uri: ws.localPath, label: ws.name, workspaceId: ws.id });
        }
      }

      await api.updateJobWorkspaces(jobId, refs);
      toast.success("Workspaces updated.");
      onSaved();
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update workspaces.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Manage workspaces</DialogTitle>
          <DialogDescription>
            Choose which workspaces are attached to this job.
          </DialogDescription>
        </DialogHeader>

        {loading ? (
          <div className="flex items-center justify-center py-8">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : allWorkspaces.length === 0 ? (
          <p className="text-sm text-muted-foreground py-4">
            No workspaces found. Create one on the Workspaces page first.
          </p>
        ) : (
          <>
            {/* Search input */}
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground pointer-events-none" />
              <input
                className="w-full h-8 rounded-xl border border-border bg-background pl-8 pr-2 text-sm text-foreground placeholder:text-muted-foreground"
                placeholder="Search workspaces..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                autoFocus
              />
            </div>

            {/* Count */}
            <div className="text-xs text-muted-foreground">
              {search.trim()
                ? `${filtered.length} of ${allWorkspaces.length} workspaces`
                : `${allWorkspaces.length} workspace${allWorkspaces.length !== 1 ? "s" : ""}`}
              {selected.size > 0 && ` \u00b7 ${selected.size} selected`}
            </div>

            {/* Workspace list */}
            <div className="space-y-0.5 max-h-80 overflow-y-auto -mx-1 px-1">
              {visible.map((ws) => {
                const checked = selected.has(ws.id);
                return (
                  <button
                    key={ws.id}
                    type="button"
                    onClick={() => toggle(ws.id)}
                    className={`w-full flex items-center gap-3 px-3 py-2 rounded-xl text-left transition-colors cursor-pointer ${
                      checked
                        ? "bg-primary/10 text-foreground"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                  >
                    <span
                      className={`flex items-center justify-center w-4 h-4 rounded border shrink-0 transition-colors ${
                        checked
                          ? "bg-primary border-primary text-primary-foreground"
                          : "border-muted-foreground/30"
                      }`}
                    >
                      {checked && <Check className="h-3 w-3" />}
                    </span>
                    <HardDrive className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-medium truncate">{ws.name}</span>
                        {ws.isDefault && (
                          <Star className="h-3 w-3 text-[hsl(var(--status-warn))] shrink-0" fill="currentColor" />
                        )}
                      </div>
                      {ws.description && (
                        <p className="text-xs text-muted-foreground truncate">{ws.description}</p>
                      )}
                    </div>
                  </button>
                );
              })}
              {filtered.length === 0 && (
                <p className="text-sm text-muted-foreground py-4 text-center">
                  No workspaces match your search.
                </p>
              )}
              {hasMore && (
                <button
                  type="button"
                  onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
                  className="w-full py-2 text-xs text-primary hover:underline cursor-pointer"
                >
                  Show more ({filtered.length - visibleCount} remaining)
                </button>
              )}
            </div>
          </>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={save} disabled={saving || loading || selected.size === 0}>
            {saving && <Loader2 className="h-4 w-4 mr-1.5 animate-spin" />}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
