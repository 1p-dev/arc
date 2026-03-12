import { useCallback, useEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
} from "@assistant-ui/react";
import type { SessionMessage } from "@/contexts/SessionContext";
import { useSession } from "@/contexts/SessionContext";
import { useGateway } from "@/gateway/hooks";
import { useChatSync } from "@/hooks/useChatSync";
import type { ToolEventInfo, RpcAttachment, RunCompleteInfo } from "@/hooks/useChatSync";
import { convertToThreadMessages } from "@/lib/message-converter";
import type { RawChatMessage } from "@/lib/message-converter";
import {
  appendAttachmentManifest,
  blobToBase64,
  buildSignedWorkspaceFileUrl,
  type ChatAttachmentRef,
  uploadChatAttachment,
} from "@/lib/chat-attachment-store";
import { ChatAttachmentAdapter } from "@/lib/chat-attachment-adapter";
import { useChatModelSendRef } from "@/contexts/ChatModelContext";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";

const attachmentAdapter = new ChatAttachmentAdapter();

// ---------------------------------------------------------------------------
// Transform callback types (re-exported for consumers)
// ---------------------------------------------------------------------------

interface TransformAssistantTextInput {
  text: string;
  runId: string;
  done: boolean;
  sessionKey: string;
}

export type TransformAssistantText = (
  input: TransformAssistantTextInput,
) => string;

interface TransformUserMessageInput {
  text: string;
  sessionKey: string;
  agentName: string;
}

interface TransformUserMessageOutput {
  text: string;
  /** Text shown in the chat bubble. Defaults to `text` when omitted. */
  displayText?: string;
  extraSystemPrompt?: string;
}

export type TransformUserMessage = (
  input: TransformUserMessageInput,
) => string | TransformUserMessageOutput;

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function AgentRuntimeProvider({
  agentName,
  sessionKey,
  initialMessages,
  transformUserMessage,
  transformAssistantText,
  stripAssistantText,
  onToolComplete,
  onRunComplete,
  children,
}: {
  agentName: string;
  /** Explicit session key to continue. If omitted, a new key is generated. */
  sessionKey?: string;
  /** Pre-loaded messages (from session preview) to seed the thread. */
  initialMessages?: SessionMessage[];
  /** Optional user message transform before sending to gateway. */
  transformUserMessage?: TransformUserMessage;
  /** Optional streaming text transform (e.g. strip artifact blocks before rendering). May have side effects -- only called from event handlers. */
  transformAssistantText?: TransformAssistantText;
  /** Pure text-only transform for server history. Called during render (useMemo) so must NOT trigger state updates. */
  stripAssistantText?: (text: string) => string;
  /** Fires when a tool call completes during streaming. */
  onToolComplete?: (info: ToolEventInfo) => void;
  /** Fires when a run completes (lifecycle:end). */
  onRunComplete?: (info: RunCompleteInfo) => void;
  children: ReactNode;
}) {
  const { setChatActive } = useSession();
  const gateway = useGateway();
  const chatActiveFiredRef = useRef(false);

  const effectiveKey = useMemo(
    () => sessionKey ?? `agent:${agentName}:aa:${crypto.randomUUID()}`,
    // Only generate once -- intentionally exclude agentName from deps
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sessionKey],
  );

  // Convert SessionMessage[] to RawChatMessage[] for useChatSync seed
  const seedMessages: RawChatMessage[] | undefined = useMemo(() => {
    if (!initialMessages?.length) return undefined;
    return initialMessages.map((m) => ({
      role: m.role,
      content: m.content,
      createdAt: m.createdAt,
    }));
  }, [initialMessages]);

  const { messages, isRunning, sendMessage, cancelRun } = useChatSync(effectiveKey, {
    initialMessages: seedMessages,
    agentId: agentName || undefined,
    transformAssistantText,
    stripAssistantText,
    onToolComplete,
    onRunComplete,
  });

  // Wire model selector send function so it can send /model commands directly
  const chatModelSendRef = useChatModelSendRef();
  useEffect(() => {
    chatModelSendRef.current = (text: string, displayText?: string) => {
      void sendMessage(text, undefined, undefined, displayText);
    };
    return () => { chatModelSendRef.current = null; };
  }, [sendMessage, chatModelSendRef]);

  // Convert raw messages to ThreadMessageLike for assistant-ui
  const threadMessages = useMemo(
    () => convertToThreadMessages(messages),
    [messages],
  );

  const runtime = useExternalStoreRuntime({
    messages: threadMessages,
    isRunning,
    convertMessage: (msg) => msg,
    adapters: {
      attachments: attachmentAdapter,
    },
    onCancel: cancelRun,
    onNew: async (message) => {
      // Signal that a conversation has started (for header back-arrow visibility)
      if (!chatActiveFiredRef.current) {
        chatActiveFiredRef.current = true;
        setChatActive(true);
      }

      const textParts = message.content.filter(
        (p): p is { type: "text"; text: string } => p.type === "text",
      );
      const rawText = textParts.map((p) => p.text).join("\n");

      // Upload attachments to the agent workspace before sending so the
      // message can persist stable refs in chat history and survive reloads.
      const attachments: RpcAttachment[] = [];
      const attachmentRefs: ChatAttachmentRef[] = [];
      if (message.attachments) {
        for (const att of message.attachments) {
          const file = att.file;
          if (!file) continue;

          const fileName = att.name || file.name || `attachment-${Date.now()}`;
          const mimeType = file.type || att.contentType || "application/octet-stream";
          const fileBase64 = await blobToBase64(file);
          const ref = await uploadChatAttachment(gateway, agentName, {
            fileName,
            mimeType,
            contentBase64: fileBase64,
          });
          const url = await buildSignedWorkspaceFileUrl(gateway, ref, {
            download: !mimeType.startsWith("image/") && !mimeType.startsWith("audio/"),
            fileName: ref.fileName,
          });

          attachmentRefs.push(ref);

          const rpcAttachment: RpcAttachment = {
            mimeType,
            fileName: ref.fileName,
            workspaceId: ref.workspaceId,
            path: ref.path,
            size: ref.size,
            url,
          };

          if (mimeType.startsWith("image/")) {
            const imagePart = att.content?.find(
              (part): part is { type: "image"; image: string } =>
                part.type === "image" && typeof (part as { image?: string }).image === "string",
            );
            if (imagePart?.image) {
              const commaIdx = imagePart.image.indexOf(",");
              rpcAttachment.content = commaIdx >= 0 ? imagePart.image.slice(commaIdx + 1) : imagePart.image;
            }
          } else if (mimeType.startsWith("audio/")) {
            rpcAttachment.content = fileBase64;
          }

          attachments.push(rpcAttachment);
        }
      }

      if (transformUserMessage) {
        const transformed = transformUserMessage({
          text: rawText,
          sessionKey: effectiveKey,
          agentName,
        });
        const text =
          typeof transformed === "string" ? transformed : transformed.text;
        const messageText = appendAttachmentManifest(text, attachmentRefs);
        const displayText =
          typeof transformed === "string" ? rawText : transformed.displayText ?? rawText;
        const extraSystemPrompt =
          typeof transformed === "string"
            ? undefined
            : transformed.extraSystemPrompt?.trim() || undefined;
        await sendMessage(
          messageText,
          extraSystemPrompt,
          attachments.length > 0 ? attachments : undefined,
          displayText,
        );
      } else {
        await sendMessage(
          appendAttachmentManifest(rawText, attachmentRefs),
          undefined,
          attachments.length > 0 ? attachments : undefined,
          rawText,
        );
      }
    },
  });

  // Audio recording: upload blob to workspace and send as a message
  const handleSendAudio = useCallback(async (blob: Blob) => {
    const base64 = await blobToBase64(blob);
    const mimeType = blob.type || "audio/webm";
    const fileName = `recording-${new Date().toISOString().replace(/[:.]/g, "-")}.webm`;
    const ref = await uploadChatAttachment(gateway, agentName, {
      fileName,
      mimeType,
      contentBase64: base64,
    });
    const url = await buildSignedWorkspaceFileUrl(gateway, ref, {
      fileName: ref.fileName,
    });

    // Send as an attachment
    const attachment: RpcAttachment = {
      mimeType,
      content: base64,
      fileName: ref.fileName,
      workspaceId: ref.workspaceId,
      path: ref.path,
      size: ref.size,
      url,
    };
    await sendMessage(appendAttachmentManifest("", [ref]), undefined, [attachment], "");
  }, [agentName, gateway, sendMessage]);

  return (
    <AudioRecordingProvider onSendAudio={handleSendAudio}>
      <AssistantRuntimeProvider runtime={runtime}>
        {children}
      </AssistantRuntimeProvider>
    </AudioRecordingProvider>
  );
}
