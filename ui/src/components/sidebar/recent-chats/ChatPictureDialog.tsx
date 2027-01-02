import { useCallback } from "react";
import { MessageSquare } from "lucide-react";
import { toast } from "sonner";
import { NameAndPictureDialog, type DraftPicture, type PickedAvatar } from "@/components/projects/PicturePicker";
import { useGateway } from "@/gateway/hooks";
import { patchCachedSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { renameSession, type TaggedSessionRow } from "@/monitors/hooks";
import { searchProjectAvatarIcons } from "@/monitors/projects";
import { chatAvatarValue, chatLettersName, chatPicture } from "./chat-picture";
import { chatImageChoice, setChatPicture, type ChatPictureChoice } from "./chat-picture-save";

const CHAT_TITLE_MAX_LENGTH = 64;

export interface ChatNameAndPictureProps {
  chat: Pick<TaggedSessionRow, "key" | "avatarKind" | "avatarValue">;
  /** The chat's title, shown in the Name field. */
  title: string;
  /** The chat's agent name, used when the chat has no title yet (`chatLettersName`). */
  agentName?: string;
  frame?: "modal" | "inline";
  open?: boolean;
  readOnly?: boolean;
  onClose?: () => void;
  onSaved?: (sessionKey: string) => void;
  returnFocusTo?: (() => HTMLElement | null) | HTMLElement | null;
}

export type ChatPictureDialogProps = Omit<ChatNameAndPictureProps, "frame">;

function pickedChoice(avatar: PickedAvatar): ChatPictureChoice {
  if (avatar.kind === "icon") return { kind: "icon", value: avatar.value };
  return avatar.kind === "initials" && avatar.value ? { kind: "initials", value: avatar.value } : { kind: "initials" };
}

function previewChatPicture(draft: DraftPicture) {
  if (draft.kind === "pending-image" || draft.kind === "uploaded-image") return { kind: "image" as const, src: draft.previewUrl };
  return chatPicture({
    avatarKind: draft.kind === "default" ? "initials" : draft.kind,
    avatarValue: "value" in draft ? (draft.value ?? null) : null,
  });
}

/**
 * Name and picture for a chat: shared by a chat row's "Change picture", a pinned chat's ribbon menu, and Chat
 * settings. Renaming uses `renameSession` with the chat title's existing limits; picture saves go through
 * `sidebar.chats.set_picture`.
 */
export function ChatNameAndPicture({
  chat,
  title,
  agentName,
  frame = "modal",
  open = true,
  readOnly = false,
  onClose,
  onSaved,
  returnFocusTo,
}: ChatNameAndPictureProps) {
  const gateway = useGateway();
  const { key } = chat;
  const search = useCallback((query: string) => searchProjectAvatarIcons(gateway, query), [gateway]);
  const lettersFrom = useCallback((nextTitle: string) => chatLettersName(nextTitle, agentName), [agentName]);

  return (
    <NameAndPictureDialog
      frame={frame}
      open={open}
      onClose={onClose}
      name={title}
      readOnly={readOnly}
      canRename={!readOnly}
      renameDisabledNote={readOnly ? "This chat is read-only." : undefined}
      maxNameLength={CHAT_TITLE_MAX_LENGTH}
      lettersName={lettersFrom}
      avatar={chatAvatarValue(chat)}
      automaticAvatar={{ kind: "initials" }}
      seed={key.toLowerCase()}
      shape="round"
      fallbackIcon={MessageSquare}
      previewSource={previewChatPicture}
      cropTitle="Adjust image"
      onSaveName={async (nextName) => {
        const ok = await renameSession(gateway, key, nextName);
        if (!ok) throw new Error("Please try again.");
        patchCachedSessionIndexEntry(gateway, key, { title: nextName });
      }}
      onSaveAvatar={(avatar) => setChatPicture(gateway, key, pickedChoice(avatar))}
      onUpload={async (image) => setChatPicture(gateway, key, await chatImageChoice(image))}
      onSaved={() => {
        toast.success("Saved.");
        onSaved?.(key);
      }}
      onSearch={search}
      returnFocusTo={returnFocusTo}
    />
  );
}

export default function ChatPictureDialog(props: ChatPictureDialogProps) {
  return <ChatNameAndPicture {...props} frame="modal" />;
}
