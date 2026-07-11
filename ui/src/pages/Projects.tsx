import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Bot, Briefcase, CalendarClock, Contact2, FolderKanban, HardDrive, Pencil, Plus, Trash2, Brain, Workflow, X } from "lucide-react";
import { toast } from "sonner";
import PageShell from "@/components/PageShell";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useJobList, useJobsApi, type NamedWorkspace } from "@/gateway/jobsApi";
import { useAgentList, useMemorySystemList } from "@/monitors/hooks";
import { useCronJobs } from "@/hooks/useCronJobs";
import { useFlows } from "@/hooks/useFlows";
import { projectsMonitor } from "@/monitors/instances";
import {
  DEFAULT_PROJECT_ID, createProject, deleteProject, linkEntity, listProjectLinks,
  reconcileProjectEntities, unlinkEntity, updateProject, type Project, type ProjectEntityType,
} from "@/monitors/projects";
import { PASSTHROUGH_AGENT_ID } from "@/lib/agent-project-policy";

type EntityItem = { id: string; name: string };

const SECTIONS: Array<{ type: ProjectEntityType; label: string; icon: typeof Bot }> = [
  { type: "agent", label: "Agents", icon: Bot },
  { type: "workspace", label: "Workspaces", icon: HardDrive },
  { type: "memory", label: "Memories", icon: Brain },
  { type: "job", label: "Jobs", icon: Briefcase },
  { type: "flow", label: "Flows", icon: Workflow },
  { type: "scheduled_task", label: "Scheduled tasks", icon: CalendarClock },
  { type: "contact_list", label: "Contact lists", icon: Contact2 },
];

function emptyEntityLinks(): Record<ProjectEntityType, Set<string>> {
  return {
    agent: new Set(), workspace: new Set(), memory: new Set(), job: new Set(),
    flow: new Set(), scheduled_task: new Set(), contact_list: new Set(),
  };
}

export default function Projects() {
  const { projectId } = useParams<{ projectId: string }>();
  const { enabled } = useProject();
  if (!enabled) {
    return <PageShell><p className="py-12 text-center text-sm text-muted-foreground">Projects are not available on this gateway.</p></PageShell>;
  }
  return projectId ? <ProjectDetail projectId={projectId} /> : <ProjectList />;
}

function ProjectList() {
  const gateway = useGateway();
  const navigate = useNavigate();
  const { projects, loading, setSelectedProjectId } = useProject();
  const [editor, setEditor] = useState<Project | "new" | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);

  const remove = async () => {
    if (!deleteTarget) return;
    try {
      await deleteProject(gateway, deleteTarget.id);
      await projectsMonitor.refresh();
      toast.success(`Deleted '${deleteTarget.name}'.`);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete project.");
    } finally {
      setDeleteTarget(null);
    }
  };

  return (
    <PageShell maxWidth="wide">
      <div className="space-y-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 className="text-xl font-semibold">Projects</h1>
            <p className="mt-1 text-sm text-muted-foreground">Group the people, resources and automations that belong to the same work.</p>
          </div>
          <Button size="sm" onClick={() => setEditor("new")}><Plus className="h-4 w-4" />New project</Button>
        </div>

        {loading && projects.length === 0 ? <p className="py-12 text-center text-sm text-muted-foreground">Loading projects...</p> : null}
        <div className="space-y-2">
          {projects.map((project) => {
            const actions: RowAction[] = [
              { key: "edit", label: "Edit", icon: Pencil, onSelect: () => setEditor(project) },
            ];
            if (project.id !== DEFAULT_PROJECT_ID) {
              actions.push({ key: "delete", label: "Delete", icon: Trash2, destructive: true, separatorBefore: true, onSelect: () => setDeleteTarget(project) });
            }
            return (
              <Card key={project.id} className="flex cursor-pointer items-center gap-4 p-4 hover:bg-accent/40" onClick={() => navigate(`/projects/${project.id}`)}>
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-sidebar-accent"><FolderKanban className="h-5 w-5 text-brand-icon" /></div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2"><h2 className="truncate text-sm font-semibold">{project.name}</h2>{project.id === DEFAULT_PROJECT_ID ? <Badge variant="secondary">Default</Badge> : null}</div>
                  <p className="mt-0.5 truncate text-xs text-muted-foreground">{project.description || "No description"}</p>
                  <p className="mt-2 text-xs text-muted-foreground">{project.counts.agent} agents · {project.counts.workspace} workspaces · {project.counts.memory} memories · {project.counts.job} jobs · {project.counts.flow} flows · {project.counts.scheduled_task} schedules · {project.counts.contact_list} contact lists</p>
                </div>
                <RowActionsDropdown items={actions} />
              </Card>
            );
          })}
        </div>
      </div>

      <ProjectEditor
        open={editor !== null}
        project={editor === "new" ? null : editor}
        onOpenChange={(open) => { if (!open) setEditor(null); }}
        onCreated={(created) => {
          setSelectedProjectId(created.id);
          navigate(`/projects/${created.id}`);
        }}
      />
      <AlertDialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader><AlertDialogTitle>Delete project</AlertDialogTitle><AlertDialogDescription>This removes the project and its memberships. The linked items are not deleted.</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction className="bg-destructive text-destructive-foreground hover:bg-destructive/90" onClick={() => void remove()}>Delete</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageShell>
  );
}

function ProjectEditor({
  open,
  project,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  project: Project | null;
  onOpenChange: (open: boolean) => void;
  onCreated: (project: Project) => void;
}) {
  const gateway = useGateway();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(project?.name ?? "");
    setDescription(project?.description ?? "");
  }, [open, project]);

  const save = async () => {
    if (!name.trim()) return;
    setSaving(true);
    try {
      const created = project
        ? null
        : await createProject(gateway, { name: name.trim(), description: description.trim() || undefined });
      if (project) {
        await updateProject(gateway, project.id, { name: name.trim(), description: description.trim() });
      }
      await projectsMonitor.refresh();
      toast.success(project ? "Project updated." : "Project created.");
      onOpenChange(false);
      if (created) onCreated(created);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to save project.");
    } finally { setSaving(false); }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>{project ? "Edit project" : "New project"}</DialogTitle><DialogDescription>Projects scope the work shown throughout Easy.</DialogDescription></DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2"><Label htmlFor="project-name">Name</Label><Input id="project-name" value={name} onChange={(event) => setName(event.target.value)} /></div>
          <div className="space-y-2"><Label htmlFor="project-description">Description</Label><Textarea id="project-description" value={description} onChange={(event) => setDescription(event.target.value)} /></div>
        </div>
        <DialogFooter><Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button><Button disabled={saving || !name.trim()} onClick={() => void save()}>{saving ? "Saving..." : "Save"}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ProjectDetail({ projectId }: { projectId: string }) {
  const gateway = useGateway();
  const navigate = useNavigate();
  const api = useJobsApi();
  const { projects } = useProject();
  const project = projects.find((item) => item.id === projectId);
  const agents = useAgentList();
  const memories = useMemorySystemList();
  const { jobs } = useJobList({ limit: 1000 });
  const { jobs: scheduledTasks } = useCronJobs();
  const { flows } = useFlows();
  const [workspaces, setWorkspaces] = useState<NamedWorkspace[]>([]);
  const [contactLists, setContactLists] = useState<EntityItem[]>([]);
  const [links, setLinks] = useState<Record<ProjectEntityType, Set<string>>>(emptyEntityLinks);
  const [lockedLinks, setLockedLinks] = useState<Record<ProjectEntityType, Set<string>>>(emptyEntityLinks);
  const [picker, setPicker] = useState<ProjectEntityType | null>(null);

  const refreshLinks = useCallback(async () => {
    try {
      const rows = await listProjectLinks(gateway, projectId);
      const next = emptyEntityLinks();
      const nextLocked = emptyEntityLinks();
      for (const row of rows) {
        next[row.entityType].add(row.entityId);
        if (row.mutable === false) nextLocked[row.entityType].add(row.entityId);
      }
      setLinks(next);
      setLockedLinks(nextLocked);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to load project members.");
    }
  }, [gateway, projectId]);

  useEffect(() => { void refreshLinks(); }, [refreshLinks]);
  useEffect(() => { void api.listNamedWorkspaces().then(setWorkspaces).catch(() => setWorkspaces([])); }, [api]);
  useEffect(() => {
    void gateway.request("contacts.lists.list", {}).then((response) => {
      const rows = response.ok
        ? ((response.payload as { lists?: Array<{ id: string; name: string }> } | undefined)?.lists ?? [])
        : [];
      setContactLists(rows.map((list) => ({ id: list.id, name: list.name })));
    }).catch(() => setContactLists([]));
  }, [gateway]);
  useEffect(() => {
    if (gateway.status !== "connected") return;
    void Promise.all([
      reconcileProjectEntities(gateway, "flow", flows.map((flow) => `${flow.workspaceId}::${flow.name}`)),
      reconcileProjectEntities(gateway, "scheduled_task", scheduledTasks.map((task) => task.id)),
    ]).then(refreshLinks).catch(() => undefined);
  }, [flows, gateway, refreshLinks, scheduledTasks]);
  useEffect(() => gateway.on("projects.updated", () => { void refreshLinks(); }), [gateway, refreshLinks]);

  const entities = useMemo<Record<ProjectEntityType, EntityItem[]>>(() => ({
    agent: agents
      .filter((agent) => agent.id !== PASSTHROUGH_AGENT_ID)
      .map((agent) => ({ id: agent.id, name: agent.name || agent.identity?.name || agent.id })),
    workspace: workspaces.map((workspace) => ({ id: workspace.id, name: workspace.name })),
    memory: memories.map((memory) => ({ id: memory.slug, name: memory.title || memory.slug })),
    job: jobs.map((job) => ({ id: job.id, name: job.title || job.id })),
    flow: flows.map((flow) => ({ id: `${flow.workspaceId}::${flow.name}`, name: flow.name })),
    scheduled_task: scheduledTasks.map((task) => ({ id: task.id, name: task.name || task.id })),
    contact_list: contactLists,
  }), [agents, contactLists, flows, jobs, memories, scheduledTasks, workspaces]);

  const mutate = async (type: ProjectEntityType, entityId: string, action: "link" | "unlink") => {
    try {
      if (action === "link") await linkEntity(gateway, projectId, type, entityId);
      else await unlinkEntity(gateway, projectId, type, entityId);
      await Promise.all([refreshLinks(), projectsMonitor.refresh()]);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `Failed to ${action} item.`);
    }
  };

  if (!project) {
    return <PageShell><div className="py-12 text-center"><p className="text-sm text-muted-foreground">Project not found.</p><Button className="mt-4" variant="outline" onClick={() => navigate("/projects")}>Back to projects</Button></div></PageShell>;
  }

  return (
    <PageShell maxWidth="wide">
      <div className="space-y-6">
        <div><Button variant="ghost" size="sm" onClick={() => navigate("/projects")}>Back</Button><div className="mt-3 flex items-center gap-2"><h1 className="text-xl font-semibold">{project.name}</h1>{project.id === DEFAULT_PROJECT_ID ? <Badge variant="secondary">Default</Badge> : null}</div><p className="mt-1 text-sm text-muted-foreground">{project.description || "No description"}</p></div>
        <div className="grid gap-4 lg:grid-cols-2">
          {SECTIONS.map(({ type, label, icon: Icon }) => {
            const linked = entities[type].filter((entity) => links[type].has(entity.id));
            const singleProject = type === "job" || type === "scheduled_task";
            return (
              <Card key={type} className="p-4">
                <div className="mb-3 flex items-center justify-between"><div className="flex items-center gap-2"><Icon className="h-4 w-4 text-brand-icon" /><h2 className="text-sm font-semibold">{label}</h2><Badge variant="secondary">{linked.length}</Badge></div><Button size="sm" variant="outline" onClick={() => setPicker(type)}><Plus className="h-3.5 w-3.5" />{singleProject ? "Move here..." : "Add..."}</Button></div>
                {linked.length === 0 ? <p className="py-6 text-center text-xs text-muted-foreground">No {label.toLowerCase()} linked.</p> : (
                  <div className="divide-y divide-border">{linked.map((entity) => {
                    const locked = lockedLinks[type].has(entity.id);
                    const removable = !locked && !(singleProject && projectId === DEFAULT_PROJECT_ID);
                    return <div key={entity.id} className="flex items-center gap-2 py-2"><span className="min-w-0 flex-1 truncate text-sm">{entity.name}</span>{locked ? <Badge variant="secondary">All projects</Badge> : null}{removable ? <Button size="icon" variant="ghost" aria-label={`Remove ${entity.name}`} onClick={() => void mutate(type, entity.id, "unlink")}><X className="h-4 w-4" /></Button> : null}</div>;
                  })}</div>
                )}
              </Card>
            );
          })}
        </div>
      </div>

      <Dialog open={picker !== null} onOpenChange={(open) => { if (!open) setPicker(null); }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{picker === "job" || picker === "scheduled_task" ? "Move" : "Add"} {SECTIONS.find((section) => section.type === picker)?.label}</DialogTitle><DialogDescription>{picker === "job" || picker === "scheduled_task" ? "Selecting an item moves its project assignment here." : "Select an item to link to this project."}</DialogDescription></DialogHeader>
          <Command>
            <CommandInput placeholder="Search..." />
            <CommandList><CommandEmpty>No unlinked items found.</CommandEmpty>{picker ? entities[picker].filter((entity) => !links[picker].has(entity.id)).map((entity) => <CommandItem key={entity.id} value={`${entity.name} ${entity.id}`} onSelect={() => { void mutate(picker, entity.id, "link"); setPicker(null); }}>{entity.name}</CommandItem>) : null}</CommandList>
          </Command>
        </DialogContent>
      </Dialog>
    </PageShell>
  );
}
