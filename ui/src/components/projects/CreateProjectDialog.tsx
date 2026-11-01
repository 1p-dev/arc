import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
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
import { ProjectParentField } from "@/components/projects/ProjectParentField";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import {
  createChatKickoffSessionKey,
  navigateToChatKickoff,
} from "@/lib/chatKickoff";
import { projectsMonitor } from "@/monitors/instances";
import {
  assignInitialSessionProject,
  createProjectSetup,
} from "@/monitors/projects";

export function CreateProjectDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const gateway = useGateway();
  const navigate = useNavigate();
  const { projects, setSelectedProjectId } = useProject();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [parentId, setParentId] = useState<string | null>(null);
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
    setParentId(null);
  }, [open]);

  const save = async () => {
    if (!name.trim() || duplicateName) return;
    setSaving(true);
    try {
      const { project } = await createProjectSetup(gateway, {
        name: name.trim(),
        description: description.trim() || undefined,
        ...(parentId ? { parentId } : {}),
      });
      await projectsMonitor.refresh();
      setSelectedProjectId(project.id);
      const sessionKey = createChatKickoffSessionKey("main");
      await assignInitialSessionProject(gateway, sessionKey, project.id);
      onOpenChange(false);
      toast.success("Project created.");
      navigateToChatKickoff(
        navigate,
        `Load the setup-project skill for Project "${project.name}" (${project.id}) and begin the guided setup.`,
        "main",
        { sessionKey, hidden: true },
      );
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
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (saving && !nextOpen) return;
        onOpenChange(nextOpen);
      }}
    >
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
          <ProjectParentField
            id="new-project-parent"
            projectId={null}
            projectName={name}
            value={parentId}
            onChange={setParentId}
            disabled={saving}
          />
        </div>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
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
