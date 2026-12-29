import { AppWindow, Bot, FolderKanban, MessageSquare } from "lucide-react";
import { projectPicture, type EntryPictureSource } from "@/components/entry-picture/entry-picture";
import { chatLettersName } from "@/components/sidebar/recent-chats/chat-picture";
import { getAgentAvatarUrl } from "@/lib/agentAvatar";
import type { Project } from "@/monitors/projects";
import type { AppRailLook } from "./app-rail-types";

/** The picture of each kind of thing, on the rail and in the plus's lists. Chats and agents are round, as in the chat list. */

export function projectLook(project: Pick<Project, "id" | "avatar">): AppRailLook {
  return { kind: "picture", source: projectPicture(project), seed: project.id, fallbackIcon: FolderKanban };
}

/** Every page has the same icon on the menu, so on the rail a page is told apart by its letters. */
export function pageLook(pageId: string): AppRailLook {
  return { kind: "picture", source: { kind: "letters" }, seed: pageId, fallbackIcon: AppWindow };
}

export function agentLook(agent: Parameters<typeof getAgentAvatarUrl>[0] & { id: string }): AppRailLook {
  return { kind: "picture", source: { kind: "image", src: getAgentAvatarUrl(agent) }, seed: agent.id, fallbackIcon: Bot, shape: "round" };
}

/** As the chat's row draws it (`ChatRowBody`): its own picture, or the same letters on the same tint. */
export function chatLook(chat: { sessionKey: string; title: string; agentName?: string; picture: EntryPictureSource }): AppRailLook {
  return {
    kind: "picture",
    source: chat.picture,
    seed: chat.sessionKey.toLowerCase(),
    lettersFrom: chatLettersName(chat.title, chat.agentName),
    fallbackIcon: MessageSquare,
    shape: "round",
  };
}
