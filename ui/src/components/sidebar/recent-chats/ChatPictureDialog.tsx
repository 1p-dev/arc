import { useCallback } from "react";
import { Loader2, MessageSquare } from "lucide-react";
import { toast } from "sonner";
import { EntryPicture } from "@/components/entry-picture/EntryPicture";
import { PicturePicker, type PickedAvatar, type PicturePickerWords } from "@/components/projects/PicturePicker";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useGateway } from "@/gateway/hooks";
import { errorMessage } from "@/lib/trash-notifications";
import type { TaggedSessionRow } from "@/monitors/hooks";
import { searchProjectAvatarIcons, type ProjectAvatar } from "@/monitors/projects";
import { chatImageChoice, setChatPicture, type ChatPictureChoice } from "./chat-picture-save";

const WORDS: PicturePickerWords = {
  searchLabel: "Search icons",
  iconsLabel: "Icons",
  uploadLabel: "Upload chat image",
  uploadTitle: "Upload an image",
  lettersTab: "Letters",
  useLetters: "Use letters",
  cropTitle: "Adjust image",
};

export interface ChatPictureDialogProps {
  chat: Pick<TaggedSessionRow, "key" | "avatarKind" | "avatarValue">;
  /** What the chat's letters are taken from. */
  name: string;
  onClose: () => void;
  onSaved: (sessionKey: string) => void;
}

function pickedOf({ avatarKind, avatarValue }: ChatPictureDialogProps["chat"]): ProjectAvatar {
  return (avatarKind === "icon" || avatarKind === "image") && avatarValue ? { kind: avatarKind, value: avatarValue } : { kind: "initials" };
}

/**
 * "Change picture" on a chat's row: the project's picker in a dialog, since a row's menu has gone by then. Nothing
 * changes on screen before the runtime has saved it, so a refused or failed save leaves the old picture, says why, and
 * leaves the dialog open.
 */
export default function ChatPictureDialog({ chat, name, onClose, onSaved }: ChatPictureDialogProps) {
  const gateway = useGateway();
  const { key } = chat;
  const save = async (choice: () => ChatPictureChoice | Promise<ChatPictureChoice>): Promise<boolean> => {
    try {
      await setChatPicture(gateway, key, await choice());
    } catch (error) {
      toast.error(errorMessage(error, "The picture could not be changed."));
      return false;
    }
    onSaved(key);
    return true;
  };
  const pick = (avatar: PickedAvatar) =>
    save(() => (avatar.kind === "icon" ? { kind: "icon", value: avatar.value } : { kind: "initials" }));
  const search = useCallback((query: string) => searchProjectAvatarIcons(gateway, query), [gateway]);

  return (
    <PicturePicker
      avatar={pickedOf(chat)}
      words={WORDS}
      letters={<EntryPicture source={{ kind: "letters" }} name={name} seed={key.toLowerCase()} fallbackIcon={MessageSquare} size={40} shape="round" />}
      open
      setOpen={(open) => { if (!open) onClose(); }}
      onChange={pick}
      onUpload={(image) => save(() => chatImageChoice(image))}
      onSearch={search}
    >
      {({ choices, saving, onOpenChange }) => (
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent className="w-[calc(100vw-2rem)] max-w-[27rem] rounded-lg p-4">
            <DialogHeader className="pr-8 text-left">
              <DialogTitle className="flex items-center gap-2 text-base">
                Change picture
                {saving ? <Loader2 role="status" aria-label="Saving" className="h-4 w-4 animate-spin text-muted-foreground" /> : null}
              </DialogTitle>
              <DialogDescription>Find an icon, add an image, or use the letters of its title.</DialogDescription>
            </DialogHeader>
            <div className="min-w-0">{choices}</div>
          </DialogContent>
        </Dialog>
      )}
    </PicturePicker>
  );
}
