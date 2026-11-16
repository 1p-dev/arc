import { useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { FolderPlus, MessageSquarePlus, Plus } from "lucide-react";

import EmptyState from "@/components/EmptyState";
import PageHeader from "@/components/PageHeader";
import PageShell from "@/components/PageShell";
import { PlayerOneLoader } from "@/components/PlayerOneLoader";
import { ProjectPickerPanel } from "@/components/ProjectPicker";
import { EMPTY_STATE_BUTTON_SIZE } from "@/components/ProjectScopedEmptyState";
import { CreateProjectDialog } from "@/components/projects/CreateProjectDialog";
import { Button } from "@/components/ui/button";
import { useProject } from "@/contexts/ProjectContext";
import { useSession } from "@/contexts/SessionContext";

/**
 * Where the sidebar's New chat goes under All projects (Frank, 2026-11-16): a
 * chat belongs to one project, so the page asks which, with the project
 * picker's own list (`ProjectPickerPanel`). Choosing one switches the sidebar
 * to it and opens the blank chat, as Choose a project does on the other pages
 * and as a blank chat does under All projects; from there New chat is the
 * project's own, composing for that project's agent. New project is the
 * picker's way to make one, which opens its setup chat itself.
 */
export default function NewChatProject() {
  const navigate = useNavigate();
  const { enabled, ready, loading, projects, allProjects, scopeProjectId, setSelectedProjectId } = useProject();
  const { clearSession } = useSession();
  const [createOpen, setCreateOpen] = useState(false);

  if (!ready) {
    return (
      <div className="flex h-full w-full items-center justify-center py-16">
        <PlayerOneLoader size="3rem" label="Loading" />
      </div>
    );
  }
  // Without Projects the sidebar's New chat is the plain one, so this page has nothing to ask.
  if (!enabled) return <Navigate to="/" replace />;

  const startChat = (projectId: string) => {
    // The chat open before this page would otherwise paint for a frame on the
    // blank chat. Not resetChat: it would write the All projects agent choice.
    clearSession();
    // One event: the blank chat's route then finds the project already chosen
    // and keeps it, rather than restoring the last one.
    setSelectedProjectId(projectId);
    navigate("/");
  };
  const newProject = (
    <button
      type="button"
      onClick={() => setCreateOpen(true)}
      className="flex min-h-11 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-[9px] px-2 text-left text-sm font-semibold tracking-normal transition-colors hover:bg-accent focus-visible:outline-offset-[-2px] md:min-h-8"
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center" aria-hidden="true">
        <Plus className="h-4 w-4" strokeWidth={2.5} />
      </span>
      New project
    </button>
  );

  return (
    <PageShell>
      {/* One column, centred in the page (Frank, 2026-11-16: "this can be centered"): the heading, left-aligned, over
          the list at the same width. */}
      <div data-new-chat-column className="mx-auto w-full max-w-xl space-y-6">
        <PageHeader
          icon={MessageSquarePlus}
          title="New chat"
          description="Choose the project this chat belongs to. The sidebar switches to it."
        />
        {projects.length === 0 && loading ? (
          <div className="flex justify-center py-16">
            <PlayerOneLoader size="3rem" label="Loading projects" />
          </div>
        ) : projects.length === 0 ? (
          <EmptyState
            size="lg"
            icon={FolderPlus}
            title="No projects yet"
            description="A chat belongs to a project. Make one to start chatting in it."
            action={(
              <Button size={EMPTY_STATE_BUTTON_SIZE} onClick={() => setCreateOpen(true)}>
                New project
              </Button>
            )}
          />
        ) : (
          <section aria-label="Projects" data-new-chat-project-list>
            <ProjectPickerPanel
              layout="page"
              projects={projects}
              value={allProjects ? undefined : scopeProjectId}
              onChange={startChat}
              onRequestClose={() => undefined}
              footer={newProject}
            />
          </section>
        )}
      </div>
      <CreateProjectDialog open={createOpen} onOpenChange={setCreateOpen} />
    </PageShell>
  );
}
