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
import { ImageAttachmentAdapter } from "@/lib/image-attachment-adapter";
import {
  ensureChatImagesWorkspace,
  uploadChatImage,
  saveChatImageRefs,
} from "@/lib/chat-image-store";
import { useChatModelSendRef } from "@/contexts/ChatModelContext";
import { AudioRecordingProvider } from "@/contexts/AudioRecordingContext";

const imageAdapter = new ImageAttachmentAdapter();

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
      attachments: imageAdapter,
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

      // Extract image attachments from completed attachments
      const attachments: RpcAttachment[] = [];
      if (message.attachments) {
        for (const att of message.attachments) {
          if (!att.content) continue;
          for (const part of att.content) {
            if (part.type === "image" && "image" in part) {
              const dataUrl = (part as { type: "image"; image: string }).image;
              // Strip data URL prefix to get raw base64
              const commaIdx = dataUrl.indexOf(",");
              const base64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl;
              // Extract MIME from data URL header
              const mimeMatch = dataUrl.match(/^data:([^;]+);/);
              const mimeType = mimeMatch?.[1] ?? att.contentType ?? "image/jpeg";
              attachments.push({
                mimeType,
                content: base64,
                fileName: att.name,
              });
            }
          }
        }
      }

      // Persist images to workspace so they survive page reloads.
      // The new user message will be at position messages.length in the array.
      if (attachments.length > 0) {
        const msgIndex = messages.length;
        try {
          const wsId = await ensureChatImagesWorkspace(gateway);
          const refs = await Promise.all(
            attachments
              .filter((a) => a.mimeType.startsWith("image/"))
              .map((a, i) =>
                uploadChatImage(gateway, wsId, effectiveKey, a.content, a.mimeType, i),
              ),
          );
          saveChatImageRefs(effectiveKey, msgIndex, refs);
        } catch (err) {
          console.warn("Failed to persist chat images:", err);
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
        const displayText =
          typeof transformed === "string" ? undefined : transformed.displayText;
        const extraSystemPrompt =
          typeof transformed === "string"
            ? undefined
            : transformed.extraSystemPrompt?.trim() || undefined;
        await sendMessage(text, extraSystemPrompt, attachments.length > 0 ? attachments : undefined, displayText);
      } else {
        await sendMessage(rawText, undefined, attachments.length > 0 ? attachments : undefined);
      }
    },
  });

  // Audio recording: upload blob to workspace and send as a message
  const handleSendAudio = useCallback(async (blob: Blob) => {
    const msgIndex = messages.length;
    const base64 = await blobToBase64(blob);
    const mimeType = blob.type || "audio/webm";

    // Upload to workspace for persistence
    try {
      const wsId = await ensureChatImagesWorkspace(gateway);
      const refs = await Promise.all([
        uploadChatImage(gateway, wsId, effectiveKey, base64, mimeType, 0),
      ]);
      saveChatImageRefs(effectiveKey, msgIndex, refs);
    } catch (err) {
      console.warn("Failed to persist chat audio:", err);
    }

    // Send as an attachment
    const attachment: RpcAttachment = {
      mimeType,
      content: base64,
      fileName: `recording-${Date.now()}.webm`,
    };
    await sendMessage("[Audio message]", undefined, [attachment]);
  }, [messages.length, gateway, effectiveKey, sendMessage]);

  return (
    <AudioRecordingProvider onSendAudio={handleSendAudio}>
      <AssistantRuntimeProvider runtime={runtime}>
        {children}
      </AssistantRuntimeProvider>
    </AudioRecordingProvider>
  );
}

/** Convert a Blob to a raw base64 string (no data URL prefix). */
function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const commaIdx = dataUrl.indexOf(",");
      resolve(commaIdx >= 0 ? dataUrl.slice(commaIdx + 1) : dataUrl);
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}
