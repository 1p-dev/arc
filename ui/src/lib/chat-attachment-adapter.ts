import type {
  Attachment,
  PendingAttachment,
  CompleteAttachment,
} from "@assistant-ui/react";
import { ImageAttachmentAdapter } from "@/lib/image-attachment-adapter";

const imageAdapter = new ImageAttachmentAdapter();

function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name);
}

function isDocumentFile(file: File): boolean {
  if (file.type.startsWith("text/")) return true;
  return /\.(txt|md|markdown|html?|json|csv|xml|yml|yaml|css|js|ts|tsx|jsx|pdf)$/i.test(file.name);
}

export class ChatAttachmentAdapter {
  public accept = "*";

  public async add(state: { file: File }): Promise<PendingAttachment> {
    if (isImageFile(state.file)) {
      return imageAdapter.add(state);
    }

    return {
      id: crypto.randomUUID(),
      type: isDocumentFile(state.file) ? "document" : "file",
      name: state.file.name,
      contentType: state.file.type || "application/octet-stream",
      file: state.file,
      status: { type: "requires-action", reason: "composer-send" },
    };
  }

  public async send(
    attachment: PendingAttachment,
  ): Promise<CompleteAttachment> {
    if (attachment.file && isImageFile(attachment.file)) {
      try {
        return await imageAdapter.send(attachment);
      } catch {
        // BaseComposerRuntimeCore.send() clears the composer before awaiting
        // adapter.send(). Returning complete with the real File intact hands
        // upload/error handling to AgentRuntimeProvider.onNew instead of
        // silently dropping the draft.
      }
    }

    return {
      ...attachment,
      status: { type: "complete" },
      content: [],
    };
  }

  public async remove(attachment: Attachment): Promise<void> {
    if (attachment.contentType.startsWith("image/")) {
      await imageAdapter.remove(attachment);
    }
  }
}
