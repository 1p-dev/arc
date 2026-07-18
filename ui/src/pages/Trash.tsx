import { useCallback, useEffect, useMemo, useState } from "react";
import { Eye, Loader2, RotateCcw, Trash2 } from "lucide-react";
import { useNavigate } from "react-router-dom";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";
import { useGateway } from "@/gateway/hooks";
import { useOrchestrationEvents } from "@/gateway/useOrchestrationEvents";
import {
  listTrashedChats,
  isChatTrashLifecycleAction,
  permanentlyDeleteChat,
  prepareTrashedChatForView,
  restoreChatFromTrash,
  trashSubtreeRoots,
  type TrashProjectCount,
  type TrashedChat,
} from "@/lib/chat-trash";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "@/monitors/projects";

type TrashData = {
  sessions: TrashedChat[];
  total: number;
  projectCounts: TrashProjectCount[];
};

type RestoreProjectTarget = {
  projectId: string;
  name: string;
  count: number;
};

const EMPTY_DATA: TrashData = { sessions: [], total: 0, projectCounts: [] };

function deletedLabel(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Deleted recently";
  return `Deleted ${date.toLocaleString()}`;
}

export default function Trash() {
  const gateway = useGateway();
  const navigate = useNavigate();
  const { continueSession } = useSession();
  const { projects } = useProject();
  const [projectFilter, setProjectFilter] = useState<string | null>(null);
  const [data, setData] = useState<TrashData>(EMPTY_DATA);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [busyProjectId, setBusyProjectId] = useState<string | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<TrashedChat | null>(null);
  const [restoreProjectTarget, setRestoreProjectTarget] = useState<RestoreProjectTarget | null>(null);

  const projectNames = useMemo(() => {
    const names = new Map(projects.map((project) => [project.id, project.name]));
    if (!names.has(DEFAULT_PROJECT_ID)) names.set(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME);
    return names;
  }, [projects]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await listTrashedChats(gateway, projectFilter ?? undefined));
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Trash could not be loaded.");
    } finally {
      setLoading(false);
    }
  }, [gateway, projectFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  useOrchestrationEvents(useCallback((event) => {
    const action = event.payload?.action;
    if (
      event.type === "session_index.updated"
      && (isChatTrashLifecycleAction(action) || action === "project" || action === "title")
    ) {
      void load();
    }
  }, [load]));

  const grouped = useMemo(() => {
    const groups = new Map<string, TrashedChat[]>();
    for (const chat of data.sessions) {
      const group = groups.get(chat.projectId) ?? [];
      group.push(chat);
      groups.set(chat.projectId, group);
    }
    return [...groups.entries()];
  }, [data.sessions]);

  const projectFilters = useMemo(() => data.projectCounts.map((entry) => ({
    ...entry,
    name: projectNames.get(entry.projectId) ?? "Deleted project",
  })), [data.projectCounts, projectNames]);

  const projectTrashCounts = useMemo(
    () => new Map(data.projectCounts.map((entry) => [entry.projectId, entry.count])),
    [data.projectCounts],
  );

  const viewChat = useCallback(async (chat: TrashedChat) => {
    setBusyKey(chat.sessionKey);
    try {
      await prepareTrashedChatForView(gateway, chat);
      await continueSession(chat.sessionKey);
      navigate(`/chat/${chat.sessionKey.split(":").join("/")}`);
    } catch (viewError) {
      toast.error(viewError instanceof Error ? viewError.message : "The trashed chat could not be opened.");
      setBusyKey(null);
    }
  }, [continueSession, gateway, navigate]);

  const restore = useCallback(async (chat: TrashedChat) => {
    setBusyKey(chat.sessionKey);
    try {
      await restoreChatFromTrash(gateway, chat);
      toast.success("Chat restored");
      await load();
    } catch (restoreError) {
      toast.error(restoreError instanceof Error ? restoreError.message : "The chat could not be restored.");
    } finally {
      setBusyKey(null);
    }
  }, [gateway, load]);

  const purge = useCallback(async () => {
    if (!purgeTarget) return;
    const chat = purgeTarget;
    setPurgeTarget(null);
    setBusyKey(chat.sessionKey);
    try {
      await permanentlyDeleteChat(gateway, chat);
      toast.success("Chat permanently deleted");
      await load();
    } catch (purgeError) {
      toast.error(purgeError instanceof Error ? purgeError.message : "The chat could not be permanently deleted.");
    } finally {
      setBusyKey(null);
    }
  }, [gateway, load, purgeTarget]);

  const restoreProject = useCallback(async () => {
    if (!restoreProjectTarget) return;
    const target = restoreProjectTarget;
    setRestoreProjectTarget(null);
    setBusyProjectId(target.projectId);
    const failedKeys = new Set<string>();
    let restored = 0;
    try {
      for (;;) {
        const batch = await listTrashedChats(gateway, target.projectId);
        const candidates = trashSubtreeRoots(batch.sessions)
          .filter((chat) => !failedKeys.has(chat.sessionKey));
        if (candidates.length === 0) break;
        for (const chat of candidates) {
          try {
            restored += await restoreChatFromTrash(gateway, chat);
          } catch {
            failedKeys.add(chat.sessionKey);
          }
        }
      }
      if (failedKeys.size > 0) {
        toast.error(`${restored} restored; ${failedKeys.size} could not be restored.`);
      } else {
        toast.success(`${restored} ${restored === 1 ? "chat" : "chats"} restored`);
      }
      await load();
    } catch (restoreError) {
      toast.error(restoreError instanceof Error ? restoreError.message : "The project chats could not all be restored.");
      await load();
    } finally {
      setBusyProjectId(null);
    }
  }, [gateway, load, restoreProjectTarget]);

  return (
    <div className="mx-auto w-full max-w-5xl p-4 md:p-8">
      <div className="mb-6 flex items-start gap-3">
        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Trash2 className="h-5 w-5" />
        </div>
        <div>
          <h1 className="text-xl font-semibold text-foreground">Trash</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            View or restore deleted chats, or remove them permanently.
          </p>
        </div>
      </div>

      {projectFilters.length > 0 && (
        <div className="mb-6 flex flex-wrap gap-2" aria-label="Filter Trash by project">
          <Button
            type="button"
            variant={projectFilter === null ? "default" : "outline"}
            className="min-h-11"
            onClick={() => setProjectFilter(null)}
          >
            All projects
            <Badge variant="secondary" className="ml-2">{projectFilters.reduce((sum, item) => sum + item.count, 0)}</Badge>
          </Button>
          {projectFilters.map((project) => (
            <Button
              key={project.projectId}
              type="button"
              variant={projectFilter === project.projectId ? "default" : "outline"}
              className="min-h-11"
              onClick={() => setProjectFilter(project.projectId)}
            >
              {project.name}
              <Badge variant="secondary" className="ml-2">{project.count}</Badge>
            </Button>
          ))}
        </div>
      )}

      {loading ? (
        <div className="flex min-h-48 items-center justify-center text-muted-foreground">
          <Loader2 className="h-5 w-5 animate-spin" aria-label="Loading Trash" />
        </div>
      ) : error ? (
        <Card>
          <CardContent className="flex min-h-40 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-destructive">{error}</p>
            <Button variant="outline" onClick={() => void load()}>Try again</Button>
          </CardContent>
        </Card>
      ) : data.sessions.length === 0 ? (
        <Card>
          <CardContent className="flex min-h-48 flex-col items-center justify-center p-6 text-center">
            <Trash2 className="mb-3 h-6 w-6 text-muted-foreground" />
            <p className="text-base font-medium text-foreground">
              {projectFilter ? "No deleted chats in this project" : "Trash is empty"}
            </p>
            <p className="mt-1 text-sm text-muted-foreground">
              Deleted chats will appear here until they are restored or removed permanently.
            </p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-6">
          {grouped.map(([projectId, chats]) => (
            <section key={projectId} aria-labelledby={`trash-project-${projectId}`}>
              <div className="mb-2 flex min-h-11 items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <h2 id={`trash-project-${projectId}`} className="truncate text-base font-semibold text-foreground">
                    {projectNames.get(projectId) ?? "Deleted project"}
                  </h2>
                  <Badge variant="secondary">{projectTrashCounts.get(projectId) ?? chats.length}</Badge>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 shrink-0"
                  disabled={busyProjectId !== null}
                  onClick={() => setRestoreProjectTarget({
                    projectId,
                    name: projectNames.get(projectId) ?? "Deleted project",
                    count: projectTrashCounts.get(projectId) ?? chats.length,
                  })}
                >
                  {busyProjectId === projectId ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <RotateCcw className="mr-2 h-4 w-4" />
                  )}
                  Restore all
                </Button>
              </div>
              <Card>
                <CardContent className="divide-y p-0">
                  {chats.map((chat) => {
                    const busy = busyKey === chat.sessionKey || busyProjectId === projectId;
                    return (
                      <div key={chat.sessionKey} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-medium text-foreground">
                            {chat.title?.trim() || "Untitled chat"}
                          </p>
                          <p className="mt-1 truncate text-xs text-muted-foreground">
                            {chat.parentKey ? "Linked child · " : ""}{chat.agentId} · {deletedLabel(chat.deletedAt)}
                          </p>
                        </div>
                        {busy ? (
                          <div className="flex h-11 min-w-11 items-center justify-center text-muted-foreground">
                            <Loader2 className="h-4 w-4 animate-spin" />
                          </div>
                        ) : (
                          <div className="flex flex-wrap gap-2">
                            <Button variant="outline" className="min-h-11" onClick={() => void viewChat(chat)}>
                              <Eye className="mr-2 h-4 w-4" /> View
                            </Button>
                            <Button variant="outline" className="min-h-11" onClick={() => void restore(chat)}>
                              <RotateCcw className="mr-2 h-4 w-4" /> Restore
                            </Button>
                            <Button variant="destructive" className="min-h-11" onClick={() => setPurgeTarget(chat)}>
                              <Trash2 className="mr-2 h-4 w-4" /> Delete permanently
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </CardContent>
              </Card>
            </section>
          ))}
        </div>
      )}

      <AlertDialog open={purgeTarget !== null} onOpenChange={(open) => { if (!open) setPurgeTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete chat permanently?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently delete "{purgeTarget?.title?.trim() || "Untitled chat"}", every linked child chat, their session records and transcript files. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => void purge()}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete permanently
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={restoreProjectTarget !== null}
        onOpenChange={(open) => { if (!open) setRestoreProjectTarget(null); }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Restore all chats in this project?</AlertDialogTitle>
            <AlertDialogDescription>
              Restore {restoreProjectTarget?.count ?? 0} {(restoreProjectTarget?.count ?? 0) === 1 ? "chat" : "chats"} from {restoreProjectTarget?.name ?? "this project"}. They will return to the chat list and search index.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void restoreProject()}>
              Restore all
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
