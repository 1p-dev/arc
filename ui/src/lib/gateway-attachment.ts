/**
 * How an attachment is shaped for the `agent` transport.
 *
 * The two send transports disagreed about this, and only one of them was
 * right. The steering transport (`chat.send`) forwards the attachment whole;
 * the idle transport (`agent`) rebuilt it field by field and dropped `origin`
 * on the way. That was harmless while the browser alone decided what to
 * transcribe, because the decision had already been made before the rebuild.
 *
 * Once the gateway became the authority on that decision, the missing field
 * started answering it: a recording arriving without `origin` reads as
 * paperclip audio, which is deliberately not transcribed, so the voice note
 * was delivered as a silent `.webm` and its transcript -- which IS the
 * message -- was lost. No error was raised, because nothing had failed.
 */

export interface GatewayAttachmentInput {
  mimeType: string;
  content?: string;
  fileName?: string;
  workspaceId?: string;
  path?: string;
  size?: number;
  origin?: "voice-recorder";
}

export type GatewayAttachment =
  | { mimeType: string; content: string; fileName?: string }
  | {
    mimeType: string;
    fileName?: string;
    workspaceId?: string;
    path?: string;
    size?: number;
    origin?: "voice-recorder";
  };

/**
 * Inline bytes travel as bytes; everything else travels as a reference that
 * keeps the fields the gateway reads. Add a field here rather than at the call
 * site, so the two transports cannot drift apart again.
 */
export function toGatewayAttachment(attachment: GatewayAttachmentInput): GatewayAttachment {
  if (attachment.content) {
    return {
      mimeType: attachment.mimeType,
      content: attachment.content,
      fileName: attachment.fileName,
    };
  }
  return {
    mimeType: attachment.mimeType,
    fileName: attachment.fileName,
    workspaceId: attachment.workspaceId,
    path: attachment.path,
    size: attachment.size,
    ...(attachment.origin ? { origin: attachment.origin } : {}),
  };
}
