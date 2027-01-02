import { useCallback, useEffect, useMemo } from "react";
import { toast } from "sonner";
import { ProjectNameAndPictureDialog, type PickedAvatar } from "@/components/projects/PicturePicker";
import { ChatNameAndPicture } from "@/components/sidebar/recent-chats/ChatPictureDialog";
import { useProject } from "@/contexts/ProjectContext";
import { useGateway } from "@/gateway/hooks";
import { useAgentList } from "@/monitors/hooks";
import { projectsMonitor } from "@/monitors/instances";
import { searchProjectAvatarIcons, setProjectAvatar, updateProject, uploadProjectAvatar } from "@/monitors/projects";
import { refreshRailChat, useRailChats, useRailChatsRead } from "./useRailChats";

export interface RailProjectPictureDialogProps {
  projectId?: string | null;
  chatKey?: string | null;
  open: boolean;
  onClose: () => void;
  returnFocusTo: () => HTMLElement | null;
}

export default function RailProjectPictureDialog({
  projectId = null,
  chatKey = null,
  open,
  onClose,
  returnFocusTo,
}: RailProjectPictureDialogProps) {
  const gateway = useGateway();
  const { projects } = useProject();
  const roster = useAgentList();
  const chatKeys = useMemo(() => (chatKey ? [chatKey] : []), [chatKey]);
  const railChats = useRailChats(chatKeys);
  const chatsRead = useRailChatsRead(chatKeys);
  const project = projectId ? projects.find((c) => c.id === projectId) ?? null : null;
  const chat = chatKey ? railChats.find((c) => c.sessionKey === chatKey) ?? null : null;

  useEffect(() => {
    if (open && ((projectId && !project) || (chatKey && chatsRead && !chat))) onClose();
  }, [open, projectId, project, chatKey, chatsRead, chat, onClose]);

  const run = useCallback(async (work: () => Promise<unknown>) => {
    await work();
    await projectsMonitor.refresh();
  }, []);
  const notifySaved = useCallback(() => toast.success("Saved."), []);
  const searchIcons = useCallback((query: string) => searchProjectAvatarIcons(gateway, query), [gateway]);

  if (chat) {
    const agentName = roster.find((a) => a.id === chat.agentId)?.name || chat.agentId;
    return (
      <ChatNameAndPicture
        chat={{ key: chat.sessionKey, avatarKind: chat.avatarKind, avatarValue: chat.avatarValue }}
        title={chat.title}
        agentName={agentName}
        frame="modal"
        open={open}
        onClose={onClose}
        onSaved={(key) => void refreshRailChat(gateway, key)}
        returnFocusTo={returnFocusTo}
      />
    );
  }
  if (!project) return null;
  return (
    <ProjectNameAndPictureDialog
      project={project}
      open={open}
      onClose={onClose}
      onSaveName={(name) => run(() => updateProject(gateway, project.id, { name }))}
      onSaveAvatar={(avatar: PickedAvatar) => run(() => setProjectAvatar(gateway, project.id, avatar))}
      onUpload={(image) => run(() => uploadProjectAvatar(gateway, project.id, image))}
      onSaved={notifySaved}
      onSearch={searchIcons}
      returnFocusTo={returnFocusTo}
    />
  );
}
