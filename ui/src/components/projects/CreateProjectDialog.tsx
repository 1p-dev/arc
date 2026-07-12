import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { projectsMonitor } from "@/monitors/instances";
import { createProject, type Project } from "@/monitors/projects";

export function CreateProjectDialog({
  open,
  onOpenChange,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated?: (project: Project) => void;
}) {
  const gateway = useGateway();
  const { projects, setSelectedProjectId } = useProject();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const normalisedName = name.trim().toLocaleLowerCase();
  const duplicateName = Boolean(
    normalisedName &&
      projects.some(
        (project) => project.name.trim().toLocaleLowerCase() === normalisedName,
      ),
  );

  useEffect(() => {
    if (!open) return;
    setName("");
    setDescription("");
  }, [open]);

  const save = async () => {
    if (!name.trim() || duplicateName) return;
    setSaving(true);
    try {
      const project = await createProject(gateway, {
        name: name.trim(),
        description: description.trim() || undefined,
      });
      await projectsMonitor.refresh();
      setSelectedProjectId(project.id);
      onOpenChange(false);
      onCreated?.(project);
      toast.success("Project created.");
    } catch (error) {
      toast.error(
        error instanceof Error && error.message === "project_name_exists"
          ? "A project with this name already exists."
          : error instanceof Error
            ? error.message
            : "Failed to create project.",
      );
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create Project</DialogTitle>
          <DialogDescription>
            Create a new scope for related chats, people, resources and
            automations.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="new-project-name">Name</Label>
            <Input
              id="new-project-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-invalid={duplicateName}
              aria-describedby={
                duplicateName ? "new-project-name-error" : undefined
              }
              autoFocus
            />
            {duplicateName ? (
              <p
                id="new-project-name-error"
                className="text-xs text-destructive"
              >
                A project with this name already exists.
              </p>
            ) : null}
          </div>
          <div className="space-y-2">
            <Label htmlFor="new-project-description">Description</Label>
            <Textarea
              id="new-project-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            disabled={saving || !name.trim() || duplicateName}
            onClick={() => void save()}
          >
            {saving ? "Creating..." : "Create Project"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
