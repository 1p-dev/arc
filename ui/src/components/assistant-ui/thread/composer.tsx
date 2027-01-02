// The chat composer: pending-attachment thumbnails, the send/queue button,
// attach + voice controls, draft persistence, and the composer form itself.

import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type MutableRefObject, type ReactNode } from "react";
import { AudioLines, Camera, ClipboardList, Loader2, Mic, Paperclip, PauseCircle, PencilLine, Phone, Settings2, SlidersHorizontal, Speech, X } from "lucide-react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { ComposerPrimitive, AttachmentPrimitive, useComposerRuntime } from "@assistant-ui/react";
import { ComposerTextInput } from "./composer-input";
import {
  COMPOSER_ATTACHMENT_REMOVE_CLASS,
  COMPOSER_TEXTAREA_BASE_CLASS,
  ComposerAttachIconButton,
  ComposerAttachmentRemoveTooltip,
  ComposerAttachmentThumbnail,
  ComposerAttachmentsRow,
  ComposerBottomBar,
  ComposerSendButton,
  ComposerStopButton,
  composerRootClassName,
} from "./composer-parts";
import { isModalOpen } from "@/lib/modal-open";
import { useAui, useAuiState } from "@assistant-ui/store";
import { cn } from "@/lib/utils";
import { isRemoteAgent } from "@/lib/agent-detail-policy";
import { BelowComposerRow } from "@/components/chat/BelowComposerRow";
import {
  planBlankChatDraftSwitch,
  type BlankChatDraftSnapshot,
} from "@/lib/blank-chat-project-switch";
import { Progress } from "@/components/ui/progress";
import { RowActionsDropdown, type RowAction } from "@/components/RowActionsMenu";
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
import { ModelEffortPicker } from "@/components/chat/model-picker/ModelEffortPicker";
import { runOnHarnessDisplayName } from "@/components/chat/model-picker/useEligibleHarnesses";
import { ChatPoolChip } from "@/components/pools/ChatPoolChip";
import { HarnessPoolChip } from "@/components/pools/HarnessPoolChip";
import { ChatModelNotices } from "@/components/chat/model-picker/ChatModelNotices";
import { useChatModelOptional } from "@/contexts/ChatModelContext";
import { useModelEffortState } from "@/hooks/useModelEffortState";
import { useOrdinaryChatPlace } from "@/hooks/useOrdinaryChatPlace";
import { useStartedHarnessChat } from "@/hooks/useStartedHarnessChat";
import { useChatHarness, useIsHarnessChat } from "@/lib/harness-chat";
import { isAcpHarnessSession } from "@/lib/agent-detail-policy";
import { type HarnessChatModels, useHarnessChatModels } from "@/lib/harness-chat-models";
import { requestModelSelection } from "@/lib/selectModelEvent";
import { ComposerModelControlsReveal } from "@/components/chat/ComposerModelControlsReveal";
import { useIsMobile } from "@/hooks/use-mobile";
import { useSurface } from "@/hooks/use-surface";
import { SlashCommandPalette } from "@/components/chat/SlashCommandPalette";
import { AudioRecorder } from "@/components/chat/AudioRecorder";
import { VoiceRecordingOptions } from "@/components/chat/VoiceRecordingOptions";
import { DictationMicButton, DictationNotice, DictationVuPill } from "@/components/chat/DictationControls";
import { useLiveDictation } from "@/hooks/useLiveDictation";
import {
  CONTINUE_LISTENING_REARM_GAP_MS,
  decideHandsFreeRearm,
  isAgentAudioPlaybackActive,
} from "@/lib/dictation-loop";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { ApiKeyExposureWarningDialog } from "@/components/chat/ApiKeyExposureWarning";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { FreshHoverIntentBoundary } from "@/components/ui/fresh-hover-intent-boundary";
import { ContextUsageGaugeIcon, ContextUsageIndicator } from "@/components/chat/ContextUsageIndicator";
import { SpeakBackButton } from "@/components/chat/SpeakBackButton";
import { useAudioRecorder } from "@/hooks/useAudioRecorder";
import { useVoiceShortcut } from "@/hooks/useVoiceShortcut";
import { formatVoiceShortcut, voiceShortcutActionForPhase, type VoiceShortcut } from "@/lib/voice-shortcut";
import { useApiKeyExposureWarning } from "@/hooks/useApiKeyExposureWarning";
import { useSpeakBackMode } from "@/hooks/useSpeakBackMode";
import { useAudioRecording } from "@/contexts/AudioRecordingContext";
import { useVoiceSettings, type ComposerMicMode } from "@/contexts/VoiceSettingsContext";
import { useVoiceEnabled } from "@/gateway/voiceGatewayApi";
import { describeChatAttachmentUploadError } from "@/lib/chat-attachment-store";
import { SendPreAcceptError } from "@/lib/server-composer-queue";
import {
  createComposerDraftScheduler,
  readComposerDraft,
  removeComposerDraft,
  writeComposerDraft,
  type ComposerDraftScheduler,
} from "@/lib/composer-drafts";
import { takePendingChatPrompt } from "@/lib/pendingChatPrompt";
import { useOfferedDraft } from "@/lib/useOfferedDraft";
import { ChatAudioPlaybackEventsContext } from "@/lib/chat-audio-autoplay";
import {
  getAutoSubmitSilenceMs,
  type AutoSubmitSensitivity,
} from "@/lib/audio-auto-submit";
import {
  getContinueListeningPostSendAction,
  getContinueListeningReplyAction,
} from "@/lib/continue-listening-lifecycle";
import { useChatComposer, useChatIsCompacting, useChatUploadProgress } from "@/components/assistant-ui/AgentRuntimeProvider";
import { useAgentList, splitModelRef } from "@/monitors/hooks";
import { useSessionIndexEntry } from "@/gateway/sessionIndexReadCache";
import { useStartAgentChat } from "@/hooks/useStartAgentChat";
import { parseAgentIdFromKey } from "@/contexts/SessionContext";
import { CompactLayoutContext, ComposerSheetContext, ENTRY_SHEET_COLUMN_CLASS, ENTRY_SHEET_PAGE_COLUMN_CLASS, HomeQuickActionsSlotContext } from "./contexts";
import { useSidebarCollapse } from "@/contexts/SidebarCollapseContext";
import {
  ClipboardPreviewDialog,
  isClipboardPasteAttachment,
  makeClipboardPasteFileName,
  moveClipboardPasteIntoInput,
  shouldConvertClipboardPasteToAttachment,
  summariseClipboardText,
} from "./clipboard";
import { QueuedMessagesPanel, useQueueComposerDraft } from "./queued-messages";
import { useQueueFrame } from "./queue-panel-motion";
import { useStopOffer } from "./stop-offer";
import { WakeCardSlot } from "@/components/sharing/WakeCardSlot";

/**
 * Drop the composer's attachments while keeping anything typed.
 *
 * `reset()` is the composer's only clear and it takes the text with it. After a
 * voice note is sent with files attached (#536) the files must go, but text the
 * operator had half-written must not -- losing it would be a silent second bug,
 * and nobody would report it as "the voice bug is back". They would just
 * retype, and we would never hear about it.
 *
 * A named function rather than four lines inline, so that failure mode has
 * somewhere to be asserted.
 */
export function clearDraftAttachmentsKeepingText(composer: {
  getState: () => { text?: string };
  reset: () => void;
  setText: (text: string) => void;
}): void {
  const typed = composer.getState().text ?? "";
  composer.reset();
  if (typed) composer.setText(typed);
}

const CAMERA_INPUT_PROPS = {
  accept: "image/*",
  capture: "environment",
} as const;

/** Hook to read an image File as a data URL for preview (CSP-safe -- blob: is blocked). */
function useFilePreview(file?: File): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!file || !file.type.startsWith("image/")) {
      setUrl(undefined);
      return;
    }
    let cancelled = false;
    const reader = new FileReader();
    reader.onload = () => {
      if (!cancelled) setUrl(reader.result as string);
    };
    reader.readAsDataURL(file);
    return () => { cancelled = true; };
  }, [file]);
  return url;
}

/** Hook: read a text File into a string for preview. */
function useFileText(file?: File): string | undefined {
  const [text, setText] = useState<string>();
  useEffect(() => {
    if (!file || !file.type.startsWith("text/")) {
      setText(undefined);
      return;
    }
    let cancelled = false;
    file.text().then((t) => { if (!cancelled) setText(t); }).catch(() => {});
    return () => { cancelled = true; };
  }, [file]);
  return text;
}

/** Thumbnail for a single pending attachment in the composer. */
const ComposerAttachmentItem = () => {
  const aui = useAui();
  const file: File | undefined = useAuiState((s: { attachment: { file?: File } }) => s.attachment?.file);
  const attachment = useAuiState((s: { attachment?: { type?: string; name?: string } }) => s.attachment);
  const preview = useFilePreview(file);
  const fileLabel = attachment?.name ?? file?.name ?? "Attachment";
  const isPaste = isClipboardPasteAttachment(fileLabel, file?.type);
  const pastedText = useFileText(isPaste ? file : undefined);
  const [previewOpen, setPreviewOpen] = useState(false);
  const expandingPasteRef = useRef(false);

  // Escape hatch from the paste-as-card flow: move the pasted text INTO the
  // input (appended after whatever is already typed) and drop the card, so
  // long pastes can be edited in place instead of round-tripping through
  // copy -> re-paste (which would just mint another card).
  const expandIntoInput = useCallback(async () => {
    if (!pastedText || expandingPasteRef.current) return;
    expandingPasteRef.current = true;
    const composer = aui.composer();
    const attachmentRuntime = aui.attachment();
    try {
      await moveClipboardPasteIntoInput({
        pastedText,
        getInputText: () => composer.getState().text,
        setInputText: (text) => composer.setText(text),
        removeAttachment: () => attachmentRuntime.remove(),
      });
    } catch {
      toast.error("Could not move the pasted text into the input. Try again.");
    } finally {
      expandingPasteRef.current = false;
    }
  }, [aui, pastedText]);

  if (isPaste) {
    const summary = pastedText ? summariseClipboardText(pastedText) : undefined;
    return (
      <AttachmentPrimitive.Root className="relative group shrink-0">
        <button
          type="button"
          onClick={() => setPreviewOpen(true)}
          className="h-16 w-56 max-w-full rounded-lg border border-border bg-muted/60 px-3 py-2 flex items-center gap-2 text-left transition-colors hover:bg-muted"
          title="Click to view pasted text"
        >
          <ClipboardList className="w-5 h-5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-medium text-foreground">Pasted text</span>
            <span className="block truncate text-[10px] text-muted-foreground">
              {summary ? `${summary.lines} line${summary.lines === 1 ? "" : "s"} · ${summary.chars.toLocaleString()} chars` : "loading…"}
            </span>
            {summary?.preview && (
              <span className="block truncate text-[10px] text-muted-foreground/70">{summary.preview}</span>
            )}
          </span>
        </button>
        <ComposerActionTooltip
          icon={<X className="h-3.5 w-3.5" />}
          title="Remove attachment"
          description="Remove this pasted text from the message."
        >
          <AttachmentPrimitive.Remove
            aria-label="Remove attachment"
            className="absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-foreground text-background flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
          >
            <X className="w-3 h-3" />
          </AttachmentPrimitive.Remove>
        </ComposerActionTooltip>
        {/* Sibling of the card, not nested -- the card is itself a <button>. */}
        {pastedText && (
          <ComposerActionTooltip
            icon={<PencilLine className="h-3.5 w-3.5" />}
            title="Edit pasted text"
            description="Move this pasted content into the message input for editing."
          >
            <button
              type="button"
              onClick={() => void expandIntoInput()}
              aria-label="Move pasted text into the input for editing"
              className="absolute -bottom-1.5 -right-1.5 w-5 h-5 rounded-full bg-foreground text-background flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer"
            >
              <PencilLine className="w-3 h-3" />
            </button>
          </ComposerActionTooltip>
        )}
        <ClipboardPreviewDialog
          open={previewOpen}
          onOpenChange={setPreviewOpen}
          text={pastedText}
          fileName={fileLabel}
          onEditAsText={() => void expandIntoInput()}
        />
      </AttachmentPrimitive.Root>
    );
  }

  const isImage = attachment?.type === "image" && !!preview;

  return (
    <AttachmentPrimitive.Root className="relative group shrink-0">
      <ComposerAttachmentThumbnail
        fileName={fileLabel}
        previewUrl={preview}
        isImage={isImage}
      />
      <ComposerAttachmentRemoveTooltip>
        <AttachmentPrimitive.Remove
          aria-label="Remove attachment"
          className={COMPOSER_ATTACHMENT_REMOVE_CLASS}
        >
          <X className="w-3 h-3" />
        </AttachmentPrimitive.Remove>
      </ComposerAttachmentRemoveTooltip>
    </AttachmentPrimitive.Root>
  );
};

/**
 * The stop control's state, decided from runtime state only.
 *
 * While the session is compacting the control is disabled and sends no
 * `chat.abort`: a compaction is not a run, `chat.abort` would not reach it, and
 * the operator ruled (2026-09-16) that stop does not cancel a compaction. The
 * button says so instead of pretending. Audio processing is the other special
 * case; compacting wins when both hold, because the compaction is what the
 * person is waiting on.
 */
export function resolveStopControl(params: { isCompacting: boolean; isProcessingAudio: boolean }): {
  disabled: boolean;
  title: string;
  description: string;
} {
  if (params.isCompacting) {
    return {
      disabled: true,
      title: "Compacting",
      description: "The conversation is being compacted. It cannot be stopped and finishes on its own.",
    };
  }
  if (params.isProcessingAudio) {
    return { disabled: false, title: "Cancel audio processing", description: "Stop processing the uploaded audio." };
  }
  return { disabled: false, title: "Stop reply", description: "Stop the agent's current reply." };
}

export function StopReplyButton({ isCompacting, isProcessingAudio }: { isCompacting: boolean; isProcessingAudio: boolean }) {
  const stop = resolveStopControl({ isCompacting, isProcessingAudio });
  const spin = isProcessingAudio && !stop.disabled;
  return (
    <ComposerStopButton
      title={stop.title}
      description={stop.description}
      disabled={stop.disabled}
      spin={spin}
      dataStopDisabled={stop.disabled ? "compacting" : undefined}
      renderActiveButton={({ className, ariaLabel, children }) => (
        <ComposerPrimitive.Cancel className={className} aria-label={ariaLabel}>
          {children}
        </ComposerPrimitive.Cancel>
      )}
    />
  );
}

export const SendOrCancel = memo(({ onSend }: { onSend: () => void }) => {
  const { replyRunning, stopOffered } = useStopOffer();
  const composerIsEmpty = useAuiState((s) => s.composer.isEmpty);
  const { isQueuePaused, queuedMessages } = useChatComposer();
  const isCompacting = useChatIsCompacting();
  const isProcessingAudio = queuedMessages.some(
    (queued) =>
      queued.kind === "message" &&
      queued.status === "delivering" &&
      queued.processingKind === "audio",
  );
  const queueMode = replyRunning || isQueuePaused;
  const showQueueButton = !composerIsEmpty;

  return (
    <div className="flex items-center gap-1.5">
      {stopOffered && (
        <StopReplyButton isCompacting={isCompacting} isProcessingAudio={isProcessingAudio} />
      )}
      {showQueueButton && (
        <ComposerSendButton onClick={onSend} queueMode={queueMode} />
      )}
    </div>
  );
});
SendOrCancel.displayName = "SendOrCancel";

/**
 * The composer's two hidden file inputs -- the multi-file picker and the
 * single-shot rear camera -- plus the openers that drive them.
 *
 * They are deliberately owned HERE, by the composer itself, and rendered
 * unconditionally: mobile or not, quick-action row or not, recorder open or
 * not. The reason is the failure this fixes. Choosing a photo hands the page
 * to the operating system, and the `change` event does not arrive until the
 * camera or the picker hands it back -- seconds later, sometimes a rotation
 * later. React delivers `onChange` through a listener on the root container,
 * so if the input's subtree unmounted in the meantime the event is dispatched
 * to a detached node and nobody hears it: no attachment, no error, nothing.
 *
 * The mobile home Photo button used to render its own camera input inside the
 * quick-action row, whose mount is conditional on five separate signals
 * (`homeQuickActions`, `isMobile`, `started`, `voiceMode`, `recorderOpen`) --
 * a phone turned landscape to take the picture is enough to flip `isMobile`
 * and lose the file. The paperclip's inputs never had that problem because
 * their component stays mounted, which is why that path kept working.
 *
 * One pair of inputs, one change handler, one error message for both entry
 * points -- the paperclip menu and the home shortcut.
 */
export interface ComposerFileInputs {
  /** Render once, high in the composer, where nothing conditional can unmount it. */
  inputs: ReactNode;
  /** Open the multi-file picker. */
  openFiles: () => void;
  /** Open the rear camera (single image). */
  openCamera: () => void;
  /** The composer is not accepting a draft, so the paperclip shows as disabled. */
  disabled: boolean;
}

export function useComposerFileInputs(): ComposerFileInputs {
  const aui = useAui();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const disabled = useAuiState((s) => !s.composer.isEditing);

  const handleChange = useCallback(async (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    // Clear the value so re-picking the same photo still fires `change`. The
    // File objects above stay valid; only the input's list is emptied.
    event.target.value = "";
    if (files.length === 0) return;

    try {
      for (const file of files) {
        await aui.composer().addAttachment(file);
      }
    } catch (err) {
      toast.error(describeChatAttachmentUploadError(err));
    }
  }, [aui]);

  const openInput = useCallback((input: HTMLInputElement | null) => {
    if (!input) return;
    input.value = "";
    input.click();
  }, []);

  const openFiles = useCallback(() => {
    if (disabled) return;
    openInput(fileInputRef.current);
  }, [disabled, openInput]);

  // Not gated on `disabled`, which is how the home shortcut has always
  // behaved. The paperclip's own trigger carries the disabled attribute, so
  // its Take photo item is unreachable in that state anyway; and a silent
  // no-op is the failure this whole surface keeps producing. An add the
  // composer cannot take throws, and the operator gets a message.
  const openCamera = useCallback(() => {
    openInput(cameraInputRef.current);
  }, [openInput]);

  const inputs = (
    <>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        data-composer-input="files"
        onChange={handleChange}
      />
      <input
        ref={cameraInputRef}
        type="file"
        {...CAMERA_INPUT_PROPS}
        className="hidden"
        data-composer-input="camera"
        onChange={handleChange}
      />
    </>
  );

  return { inputs, openFiles, openCamera, disabled };
}

export const ComposerAddAttachmentButton = memo(({
  onTakePhoto,
  onChooseFiles,
  disabled,
}: {
  onTakePhoto: () => void;
  onChooseFiles: () => void;
  disabled: boolean;
}) => {
  const isMobile = useIsMobile();

  return (
    <>
      {isMobile ? (
        <>
          {/* On a phone the one sheet (private-repo/1p/plans/mobile-shell/, section 04), from the row-actions menu
              that a chat row's own actions use: the items written once. */}
          <RowActionsDropdown
            sheetTitle="Attach"
            items={[
              { key: "photo", label: "Take photo", icon: Camera, onSelect: onTakePhoto },
              { key: "files", label: "Choose files", icon: Paperclip, onSelect: onChooseFiles },
            ]}
            align="end"
            side="top"
            arrow
            contentClassName="w-44"
            trigger={
              <button
                type="button"
                disabled={disabled}
                className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-60"
                aria-label="Attach files"
              >
                <Paperclip className="h-5 w-5" />
              </button>
            }
          />
        </>
      ) : (
        <ComposerAttachIconButton onClick={onChooseFiles} disabled={disabled} />
      )}
    </>
  );
});
ComposerAddAttachmentButton.displayName = "ComposerAddAttachmentButton";

const VOICE_BETA_KEY = "voice-beta-acknowledged";

const VoiceCallButton = ({
  onClick,
  disabled = false,
}: {
  onClick?: () => void;
  disabled?: boolean;
}) => {
  const [showBetaWarning, setShowBetaWarning] = useState(false);

  const handleClick = useCallback(() => {
    if (disabled) return;
    if (localStorage.getItem(VOICE_BETA_KEY)) {
      onClick?.();
    } else {
      setShowBetaWarning(true);
    }
  }, [disabled, onClick]);

  const handleAccept = useCallback(() => {
    localStorage.setItem(VOICE_BETA_KEY, "1");
    setShowBetaWarning(false);
    onClick?.();
  }, [onClick]);

  return (
    <>
      <ComposerActionTooltip
        icon={<Phone className="h-4 w-4" />}
        title="Voice call"
        description={disabled
          ? "Turn off Speak Back to start a live voice conversation."
          : "Start a live voice conversation with the agent."}
        badge="Experimental"
      >
        <span
          className={cn(
            "inline-flex shrink-0 rounded-full",
            disabled && "cursor-not-allowed",
          )}
        >
          <button
            type="button"
            onClick={handleClick}
            disabled={disabled}
            aria-label="Voice call"
            className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted-foreground md:h-8 md:w-8"
          >
            <Phone className="h-5 w-5 md:h-4 md:w-4" />
          </button>
        </span>
      </ComposerActionTooltip>
      <AlertDialog open={showBetaWarning} onOpenChange={setShowBetaWarning}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Voice Mode (Beta)</AlertDialogTitle>
            <AlertDialogDescription>
              Voice mode is an experimental feature and is still a work in progress. It may be unreliable in noisy conditions and you may experience unexpected behaviour.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleAccept}>I understand</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
};

// Subscribes to composer.text in isolation so the full composer does not
// re-render on every keypress. Saves one second after the user pauses, with a
// five-second maximum wait during continuous typing. Paste follows the same
// text-change path, and unmount always flushes the latest unsent value.
export const ComposerDraftPersister = ({
  draftId,
  discardRef,
  preserveSwitchKey = 0,
  carryOverRef,
  liveDraftRef,
}: {
  draftId: string;
  discardRef: MutableRefObject<((discardedText?: string) => void) | null>;
  preserveSwitchKey?: number;
  carryOverRef?: MutableRefObject<BlankChatDraftSnapshot | null>;
  liveDraftRef?: MutableRefObject<(() => BlankChatDraftSnapshot) | null>;
}) => {
  const aui = useAui();
  const text = useAuiState((s) => s.composer.text);
  const [activeStorageKey, setActiveStorageKey] = useState(draftId);
  const storageKeyRef = useRef(draftId);
  const prevDraftIdRef = useRef(draftId);
  const handledSwitchKeyRef = useRef(preserveSwitchKey);
  const latestTextRef = useRef(text);
  const lastPersistedTextRef = useRef<string | null>(null);
  const restoredRef = useRef(false);
  const discardPendingRef = useRef(false);
  const discardedTextRef = useRef<string | null>(null);
  const persistLatestRef = useRef<() => void>(() => {});
  const schedulerRef = useRef<ComposerDraftScheduler | null>(null);
  latestTextRef.current = text;

  persistLatestRef.current = () => {
    if (discardPendingRef.current) return;
    const latest = latestTextRef.current;
    writeComposerDraft(storageKeyRef.current, latest);
    lastPersistedTextRef.current = latest;
  };
  if (!schedulerRef.current) {
    schedulerRef.current = createComposerDraftScheduler(() => persistLatestRef.current());
  }

  useEffect(() => {
    if (!liveDraftRef) return;
    const readSnapshot = (): BlankChatDraftSnapshot => {
      const state = aui.composer().getState();
      const files = (state.attachments ?? []).flatMap((attachment) =>
        "file" in attachment && attachment.file instanceof File ? [attachment.file] : [],
      );
      return {
        text: state.text,
        files,
        storageKey: storageKeyRef.current,
      };
    };
    liveDraftRef.current = readSnapshot;
    return () => {
      if (liveDraftRef.current === readSnapshot) liveDraftRef.current = null;
    };
  }, [aui, liveDraftRef]);

  // The composer is visible while transcript history settles, so restore the
  // session-bound draft before paint rather than flashing an empty input. When
  // `draftId` changes while mounted, either swap slots normally or (when
  // triggered by the new-chat project line) keep live words and attachments
  // without clobbering a draft already waiting for the target project.
  useLayoutEffect(() => {
    if (!restoredRef.current) {
      restoredRef.current = true;
      prevDraftIdRef.current = draftId;
      handledSwitchKeyRef.current = preserveSwitchKey;
      const carry = carryOverRef?.current ?? null;
      if (carry && carryOverRef) {
        carryOverRef.current = null;
        const plan = planBlankChatDraftSwitch({
          preserve: true,
          previousStorageKey: carry.storageKey,
          nextDraftId: draftId,
          liveText: carry.text,
          hasAttachments: carry.files.length > 0,
          nextDraftExists: readComposerDraft(draftId) !== null,
        });
        storageKeyRef.current = plan.storageKey;
        setActiveStorageKey(plan.storageKey);
        if (plan.kind === "move") {
          if (plan.removeKey) removeComposerDraft(plan.removeKey);
          if (plan.writeText) writeComposerDraft(plan.storageKey, plan.writeText);
        } else if (plan.kind === "keep-source-key" && carry.text) {
          writeComposerDraft(plan.storageKey, carry.text);
        }
        const nextText = plan.kind === "swap" ? (readComposerDraft(draftId) ?? "") : carry.text;
        lastPersistedTextRef.current = nextText;
        latestTextRef.current = nextText;
        if (aui.composer().getState().text !== nextText) aui.composer().setText(nextText);
        if (carry.files.length > 0) {
          void (async () => {
            const lost: string[] = [];
            for (const file of carry.files) {
              try {
                await aui.composer().addAttachment(file);
              } catch {
                lost.push(file.name);
              }
            }
            if (lost.length > 0) {
              toast.error(
                lost.length === 1
                  ? `"${lost[0]}" could not be kept in the draft. Attach it again before sending.`
                  : `${lost.length} attachments could not be kept in the draft. Attach them again before sending.`,
              );
            }
          })();
        }
        return;
      }
      const saved = readComposerDraft(draftId) ?? "";
      storageKeyRef.current = draftId;
      setActiveStorageKey(draftId);
      lastPersistedTextRef.current = saved;
      if (aui.composer().getState().text !== saved) aui.composer().setText(saved);
      return;
    }

    if (prevDraftIdRef.current === draftId) return;
    const preserve = preserveSwitchKey !== handledSwitchKeyRef.current;
    handledSwitchKeyRef.current = preserveSwitchKey;
    prevDraftIdRef.current = draftId;

    const composerState = aui.composer().getState();
    const liveText = composerState.text;
    const hasAttachments = (composerState.attachments?.length ?? 0) > 0;
    const previousKey = storageKeyRef.current;
    const plan = planBlankChatDraftSwitch({
      preserve,
      previousStorageKey: previousKey,
      nextDraftId: draftId,
      liveText,
      hasAttachments,
      nextDraftExists: readComposerDraft(draftId) !== null,
    });
    schedulerRef.current?.cancel();

    if (plan.kind === "swap") {
      if (!discardPendingRef.current && latestTextRef.current !== lastPersistedTextRef.current) {
        writeComposerDraft(previousKey, latestTextRef.current);
      }
      discardPendingRef.current = false;
      discardedTextRef.current = null;
      storageKeyRef.current = plan.storageKey;
      setActiveStorageKey(plan.storageKey);
      const saved = readComposerDraft(plan.storageKey) ?? "";
      lastPersistedTextRef.current = saved;
      latestTextRef.current = saved;
      if (liveText !== saved) aui.composer().setText(saved);
      return;
    }

    if (plan.kind === "move") {
      if (plan.removeKey) removeComposerDraft(plan.removeKey);
      storageKeyRef.current = plan.storageKey;
      setActiveStorageKey(plan.storageKey);
      if (plan.writeText) writeComposerDraft(plan.storageKey, plan.writeText);
      lastPersistedTextRef.current = plan.writeText;
      return;
    }

    // `keep-source-key`: leave the target project's waiting draft untouched in
    // storage and keep persisting under the prior key.
    if (!discardPendingRef.current && liveText !== lastPersistedTextRef.current) {
      writeComposerDraft(previousKey, liveText);
      lastPersistedTextRef.current = liveText;
    }
  }, [aui, carryOverRef, draftId, preserveSwitchKey]);

  useEffect(() => {
    const scheduler = schedulerRef.current;
    if (!scheduler || !restoredRef.current) return;

    if (discardPendingRef.current) {
      if (!text) {
        discardPendingRef.current = false;
        discardedTextRef.current = null;
        lastPersistedTextRef.current = "";
      } else if (text !== discardedTextRef.current) {
        discardPendingRef.current = false;
        discardedTextRef.current = null;
      } else {
        scheduler.cancel();
        return;
      }
    }

    if (text === lastPersistedTextRef.current) {
      scheduler.cancel();
      return;
    }
    scheduler.schedule();
  }, [text]);

  const discard = useCallback((discardedText = latestTextRef.current) => {
    schedulerRef.current?.cancel();
    discardPendingRef.current = true;
    discardedTextRef.current = discardedText;
    removeComposerDraft(storageKeyRef.current);
  }, []);

  useEffect(() => {
    discardRef.current = discard;
    return () => {
      if (discardRef.current === discard) discardRef.current = null;
    };
  }, [discard, discardRef]);

  // Text offered to this chat from elsewhere in Arc (an app's "Answer in the chat", lib/chat-draft-handoff.ts) joins
  // what the person has typed, and is never sent by itself nor written while they are typing in the box.
  useOfferedDraft(activeStorageKey, {
    focusedBox: () => {
      const active = document.activeElement;
      return active instanceof HTMLTextAreaElement && active.closest(".composer-root") ? active : null;
    },
    read: () => aui.composer().getState().text,
    write: (text) => aui.composer().setText(text),
  });

  // Flush on unmount so navigating away doesn't lose an in-flight draft.
  useEffect(() => {
    return () => {
      schedulerRef.current?.cancel();
      if (discardPendingRef.current) return;
      if (carryOverRef?.current) return;
      if (latestTextRef.current === lastPersistedTextRef.current) return;
      writeComposerDraft(storageKeyRef.current, latestTextRef.current);
    };
  }, [carryOverRef]);

  return null;
};

const RECORDER_HELP_HOVER_DELAY_MS = 500;

/** A harness chat whose models have not been read yet: no list, nothing it runs known. */
const HARNESS_MODELS_UNREAD: HarnessChatModels = { agentId: "", harness: "", models: [], source: "none" };
const COMPOSER_FRAME_HANDOFF_CLASS =
  "data-[preserve-navigation-focus=true]:transition-none";

/** Speak back's icon while its setting saves, for the phone's composer options (a row's icon takes its className). */
function SpeakBackSavingIcon({ className }: { className?: string }) {
  return <Loader2 className={cn(className, "animate-spin")} />;
}

export const Composer = ({ extra, belowLeading, footnote, placeholder, compact, minRows = 1, started, onVoiceCall, voiceMode, onVoiceEnd, hideAttachments, hideSpeakBack, hideVoiceCall, hideVoiceMessage, hideModelControls, onSend, homeQuickActions, keyboardOpen, draftSwitchKey, draftCarryOverRef, liveDraftRef }: { extra?: ReactNode; belowLeading?: ReactNode; footnote?: ReactNode; placeholder?: string; compact?: boolean; minRows?: number; started?: boolean; onNewChat?: () => void; onVoiceCall?: () => void; voiceMode?: boolean; onVoiceEnd?: () => void; hideAttachments?: boolean; hideSpeakBack?: boolean; hideVoiceCall?: boolean; hideVoiceMessage?: boolean; hideModelControls?: boolean; onSend?: () => void; homeQuickActions?: boolean; keyboardOpen: boolean; draftSwitchKey?: number; draftCarryOverRef?: MutableRefObject<BlankChatDraftSnapshot | null>; liveDraftRef?: MutableRefObject<(() => BlankChatDraftSnapshot) | null> }) => {
  // Which of the three surfaces this is (hooks/use-surface.ts). The Player One
  // Sidekick side panel is narrower than the tablet breakpoint and is not a
  // phone: it is a desktop area with a mouse and a keyboard, so it takes the
  // desktop controls (the effort zone, the context gauge, the shortcuts, the
  // voice controls in their desktop places) inside the phone's flat frame
  // (operator, 2026-09-13). `isMobile` is already false there.
  const { sidekickPanel: inSidekickPanel, mobile: isMobile } = useSurface();
  const { overrideHidden: sidebarHidden } = useSidebarCollapse();
  // When the OS keyboard is open on mobile, the bottom safe-area inset (the home
  // indicator strip) sits behind the keyboard, so reserving for it just leaves a
  // wasted blank row above the keyboard. Drop the composer's bottom padding then
  // so the input sits flush on the keyboard. Only non-zero on iOS, so this is a
  // no-op in a desktop responsive view.
  // Squeezed side chats (wide preview, the site-assist panel) always use the
  // flat composer -- Thread publishes `squeezed` via CompactLayoutContext.
  const squeezed = useContext(CompactLayoutContext);
  // An Inbox entry's reply box takes the entry card's column and shape (Thread's `entrySheet`); every chat's is null.
  const sheet = useContext(ComposerSheetContext);
  // Where the landing wants the quick-action row, if it offers a place for it.
  const homeQuickActionsSlot = useContext(HomeQuickActionsSlotContext);
  // On phones the composer is always the edge-to-edge flat bar (no side padding,
  // no radius, top border only, no gap below). It's docked at the bottom in every
  // state -- new chat and active stream alike -- so it matches the stream page
  // rather than switching between a rounded pill and a bar. (Same flat treatment
  // the sidebar-hidden embed and squeezed side chats always use.)
  //
  // The side panel takes the flat bar too, named on its own rather than
  // through `isMobile`: when the panel stopped counting as a phone to get the
  // desktop controls, the frame went with it and the panel grew the main
  // app's pill (operator, 2026-09-13: "it used to be like mobile: no outer
  // frame, no rounded corners, a thin line separator. Bring that back").
  //
  // Only once the chat has started: the panel's new-chat page keeps the
  // site's rounded composer under its greeting, as it did before (operator,
  // 2026-09-13: "the new chat page should use the same rounded input as it
  // used to").
  // An Inbox entry's reply box stays in the entry's column on desktop even when preview tabs hide the sidebar behind
  // the Inbox modal; on a phone it keeps the flat edge-to-edge top hairline bar.
  const flat = sheet ? isMobile : sidebarHidden || squeezed || isMobile || (inSidekickPanel && !!started);
  const sheetColumnClass = sheet === "left" ? ENTRY_SHEET_PAGE_COLUMN_CLASS : ENTRY_SHEET_COLUMN_CLASS;
  const composerRef = useRef<HTMLFormElement>(null);
  const {
    queuedCount: liveQueuedCount,
    sessionKey: composerSessionKey,
    draftId: composerDraftId,
    agentName: composerAgentName,
    runOnBlocked,
    isDraft,
  } = useChatComposer();
  const { framedCount: queuedCount, closing: queueClosing } = useQueueFrame(liveQueuedCount);
  // The compaction dialog offers "New chat" as the other way to get the clean
  // break it talks about. Built here rather than in the gauge: the gauge is a
  // leaf that several tests render on its own, and giving it routing would
  // have made every one of them need a Router.
  // A chat with an imported agent has an audience outside this instance, and the
  // composer is where that has to be said -- the badges in the transcript speak
  // about messages already sent. The roster's execution kind is the one source:
  // the runtime decided it and sent it, and re-deriving it from the id here is
  // how the UI ends up calling a local agent remote after a rename.
  const composerAgents = useAgentList();
  const composerAgent = composerAgents.find((agent) => agent.id === composerAgentName);
  const externalAudienceAgentName = isRemoteAgent(composerAgent)
    ? (composerAgent?.name ?? composerAgentName)
    : null;
  const startAgentChat = useStartAgentChat();
  const newChatAgentId = composerSessionKey
    ? parseAgentIdFromKey(composerSessionKey)
    : undefined;
  const startNewChatWithAgent = useCallback(() => {
    if (newChatAgentId) startAgentChat(newChatAgentId);
  }, [startAgentChat, newChatAgentId]);

  const [recorderState, recorderControls] = useAudioRecorder({
    ownerId: composerDraftId,
    sessionKey: composerSessionKey,
  });
  const recorderOpen = recorderState.phase !== "idle";
  const setDraftSurfaceRef = useCallback((node: HTMLDivElement | null) => {
    node?.toggleAttribute("inert", recorderOpen);
  }, [recorderOpen]);
  const gateway = useGateway();
  const { status: gatewayStatus } = useGatewayStatus();
  const [voiceOptionsOpen, setVoiceOptionsOpen] = useState(false);
  const [loopPausedByCap, setLoopPausedByCap] = useState(false);
  const [stoppedAtMaxDuration, setStoppedAtMaxDuration] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const voiceModeRef = useRef(Boolean(voiceMode));
  voiceModeRef.current = Boolean(voiceMode);
  const handsFreeRoundsRef = useRef(0);
  const rearmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const audioCtx = useAudioRecording();
  const audioPlaybackEvents = useContext(ChatAudioPlaybackEventsContext);
  const { settings: voiceSettings, update: updateVoiceSettings } = useVoiceSettings();
  const voiceEnabled = useVoiceEnabled();
  const aui = useAui();
  const composerRuntime = useComposerRuntime({ optional: true });
  const pendingDictationSelRef = useRef<{ text: string; selection: { start: number; end: number } } | null>(null);
  // One pair of hidden file inputs for the whole composer -- the paperclip
  // menu and the mobile home Photo shortcut both drive these.
  const fileInputs = useComposerFileInputs();
  const apiKeyWarning = useApiKeyExposureWarning();
  const requestApiKeyCheckedSend = apiKeyWarning.requestSend;
  const uploadProgress = useChatUploadProgress();
  const composerIsEmpty = useAuiState((s) => s.composer.isEmpty);
  const composerText = useAuiState((s) => s.composer.text);
  const isRunning = useAuiState((s) => s.thread.isRunning);
  // Lifted so both the ContextUsageIndicator gauge AND the model picker's
  // "Compaction Needed" row can open the same compact-now confirm dialog.
  const [compactConfirmOpen, setCompactConfirmOpen] = useState(false);
  const {
    enabled: speakBackEnabled,
    loading: speakBackLoading,
    updating: speakBackUpdating,
    setEnabled: setSpeakBackEnabled,
  } = useSpeakBackMode(composerSessionKey, composerAgentName);
  const speakBackPending = speakBackLoading || speakBackUpdating;
  const showComposerVoiceCall = voiceEnabled && !hideVoiceCall;
  const composerMicMode: ComposerMicMode = voiceSettings.composerMicMode ?? "dictate";
  const composerMicModeRef = useRef<ComposerMicMode>(composerMicMode);
  composerMicModeRef.current = composerMicMode;
  const autoSubmitEnabledRef = useRef(voiceSettings.autoSubmitEnabled);
  autoSubmitEnabledRef.current = voiceSettings.autoSubmitEnabled;
  const autoSubmitSensitivityRef = useRef(voiceSettings.autoSubmitSensitivity);
  autoSubmitSensitivityRef.current = voiceSettings.autoSubmitSensitivity;
  const continueListeningEnabledRef = useRef(voiceSettings.continueListeningEnabled);
  continueListeningEnabledRef.current = voiceSettings.continueListeningEnabled;
  const pauseAfterHandsFreeTurnsRef = useRef(voiceSettings.pauseAfterHandsFreeTurns);
  pauseAfterHandsFreeTurnsRef.current = voiceSettings.pauseAfterHandsFreeTurns;
  const recorderPhaseRef = useRef(recorderState.phase);
  recorderPhaseRef.current = recorderState.phase;
  const recorderStreamingRef = useRef(recorderState.streaming);
  recorderStreamingRef.current = recorderState.streaming;
  const speakBackPendingRef = useRef(speakBackPending);
  speakBackPendingRef.current = speakBackPending;
  const startRecordingRef = useRef<() => void>(() => {});
  const startDictationRef = useRef<(opts?: { rearmed?: boolean }) => void>(() => {});
  const stopDictationRef = useRef<() => void>(() => {});
  const commitDictationForSendRef = useRef<() => void>(() => {});
  const clearRearmTimer = useCallback(() => {
    if (rearmTimerRef.current) {
      clearTimeout(rearmTimerRef.current);
      rearmTimerRef.current = null;
    }
  }, []);
  const markDeliberateUserAction = useCallback(() => {
    handsFreeRoundsRef.current = 0;
    setLoopPausedByCap(false);
    setStoppedAtMaxDuration(false);
  }, []);
  const dictationPhaseRef = useRef<"idle" | "connecting" | "listening" | "stopping">("idle");
  const continueListeningSessionActiveRef = useRef(false);
  const continueListeningPendingRef = useRef(false);
  const finishRecordingRef = useRef<() => void>(() => {});
  const finishRecordingInFlightRef = useRef(false);
  const finishRecordingGenerationRef = useRef(0);
  const queueComposerDraft = useQueueComposerDraft();
  const discardDraftRef = useRef<((discardedText?: string) => void) | null>(null);
  const finishComposerTurn = useCallback((send: () => void) => {
    discardDraftRef.current?.(aui.composer().getState().text);
    onSend?.();
    send();
    // Queuing/steering a message mid-run mounts the queue panel above the
    // composer, which blurs the textarea. Refocus so the user can keep typing
    // (desktop only -- refocusing on mobile would re-pop the OS keyboard).
    if (!isMobile) {
      requestAnimationFrame(() => {
        if (!isModalOpen()) composerRef.current?.querySelector("textarea")?.focus();
      });
    }
  }, [aui, onSend, isMobile]);
  // Every typed or pasted text send funnels through here (form submit / Enter,
  // Enter-to-queue while running, mobile keyboard-dismiss). The warning scan
  // runs once at this boundary, never while the operator is typing.
  // Nothing routable can serve and the chat has no pin: a send waits for a model
  // (the trigger reads "Select a model"). Set from the picker's own state below.
  const needsModelSelectionRef = useRef(false);
  const acceptComposerTurn = useCallback((send: () => void) => {
    if (dictationPhaseRef.current !== "idle") {
      commitDictationForSendRef.current();
    }
    const text = aui.composer().getState().text;
    // A slash command (`/model provider/model` itself pins one) is not a turn.
    if (needsModelSelectionRef.current && !text.trimStart().startsWith("/")) {
      // The draft stays; the picker opens straight to the choice, and a pick pins it for this chat.
      requestModelSelection();
      return;
    }
    requestApiKeyCheckedSend(text, () => finishComposerTurn(send));
  }, [requestApiKeyCheckedSend, aui, finishComposerTurn]);
  const handleSend = useCallback(() => {
    acceptComposerTurn(queueComposerDraft);
  }, [acceptComposerTurn, queueComposerDraft]);

  // What a chat that has not started will start with: dictation before its first message is paid from the same pool.
  const newChatModel = useChatModelOptional();
  const liveDictation = useLiveDictation({
    gateway,
    gatewayConnected: gatewayStatus === "connected",
    newChatPoolId: newChatModel?.poolDraft?.poolId,
    newChatProjectId: newChatModel?.blankChatProjectId,
    sessionKey: composerSessionKey ?? undefined,
    agentId: composerAgentName ?? undefined,
    inputDeviceId: voiceSettings.recordingInputDeviceId,
    autoSubmitEnabled: voiceSettings.autoSubmitEnabled,
    autoSubmitSensitivity: voiceSettings.autoSubmitSensitivity,
    speakBackPending,
    getTextAndSelection: () => {
      const text = (composerRuntime?.getState() ?? aui.composer().getState()).text.replace(/\r\n?/g, "\n");
      const el = textareaRef.current;
      const pending = pendingDictationSelRef.current;
      if (pending && pending.text === text && el && el.value !== text) {
        return { text, selection: pending.selection };
      }
      pendingDictationSelRef.current = null;
      const start = el && typeof el.selectionStart === "number" ? el.selectionStart : text.length;
      const end = el && typeof el.selectionEnd === "number" ? el.selectionEnd : start;
      return { text, selection: { start, end } };
    },
    setTextAndSelection: (text, selection) => {
      pendingDictationSelRef.current = textareaRef.current && textareaRef.current.value !== text ? { text, selection } : null;
      aui.composer().setText(text);
    },
    onSubmitText: handleSend,
    onTabHiddenStop: () => {
      // Spend safety: hiding the tab disarms the Continue listening hands-free loop.
      clearRearmTimer();
      continueListeningSessionActiveRef.current = false;
      continueListeningPendingRef.current = false;
    },
    onRearmIdleStop: () => {
      // Hands-free Rule 1: 8 s without speech after rearm stops the loop cleanly.
      clearRearmTimer();
      continueListeningSessionActiveRef.current = false;
      continueListeningPendingRef.current = false;
    },
    onMaxDurationStop: () => {
      clearRearmTimer();
      continueListeningSessionActiveRef.current = false;
      continueListeningPendingRef.current = false;
      setStoppedAtMaxDuration(true);
    },
  });
  const dictationOpen = liveDictation.state.phase !== "idle";
  dictationPhaseRef.current = liveDictation.state.phase;
  useLayoutEffect(() => {
    const pending = pendingDictationSelRef.current;
    if (!pending) return;
    const el = textareaRef.current;
    if (el && el.value === pending.text) {
      pendingDictationSelRef.current = null;
      if (document.activeElement === el) {
        try {
          el.setSelectionRange(pending.selection.start, pending.selection.end);
        } catch {
          // Ignore selection errors if textarea blurred.
        }
      }
    } else if ((composerRuntime?.getState() ?? aui.composer().getState()).text !== pending.text) {
      pendingDictationSelRef.current = null;
    }
  }, [composerText, composerRuntime, aui]);
  startDictationRef.current = (opts) => {
    void liveDictation.start(opts);
  };
  stopDictationRef.current = () => {
    void liveDictation.stop();
  };
  commitDictationForSendRef.current = () => {
    liveDictation.commitAndStopForSend();
  };

  // Keep the interim-draft mirror's font-size, line-height, font-family, and padding
  // byte-for-byte identical to the composer textarea across Small/Default/Large text sizes
  // and Sidekick sidebar density so interim text never jumps size when settling.
  useLayoutEffect(() => {
    const mirror = mirrorRef.current;
    const textarea = textareaRef.current;
    if (!mirror || !textarea || !liveDictation.state.interimRange) return;
    const cs = getComputedStyle(textarea);
    mirror.style.fontSize = cs.fontSize;
    mirror.style.lineHeight = cs.lineHeight;
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontWeight = cs.fontWeight;
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.paddingTop = cs.paddingTop;
    mirror.style.paddingRight = cs.paddingRight;
    mirror.style.paddingBottom = cs.paddingBottom;
    mirror.style.paddingLeft = cs.paddingLeft;
    mirror.scrollTop = textarea.scrollTop;
  }, [liveDictation.state.interimRange, composerText]);
  const handleCompactSend = useCallback(() => {
    aui.composer().setText("/compact");
    acceptComposerTurn(() => aui.composer().send());
  }, [acceptComposerTurn, aui]);
  // Read only the active session row so the model picker can disable models
  // whose context window cannot hold this thread. This point read is shared
  // with the page, preview workspace and chat header.
  const currentSessionRow = useSessionIndexEntry(composerSessionKey);
  // Prefer the last-turn outgoing prompt size (input + cacheRead + cacheWrite
  // of the most recent llm_output) over the cumulative-across-turns
  // `inputTokens`. Cumulative is a hot path for false "Too small" picker
  // refusals on long sessions, because it can exceed any window even when
  // the actual sendable prompt is comfortably small.
  //
  // We also need to recognise STALE rows: when the stored lastTurn is bigger
  // than the active model's window can physically hold, the row was written
  // before the after_compaction hook landed (or on an older plugin build).
  // In that case both candidate values are post-compaction stale -- the
  // honest answer is "unknown", which we signal to the picker by passing
  // `undefined`. The picker treats undefined as "no fit hint" and disables
  // nothing. Once the deployed hook fires for the next compaction or
  // llm_output, the column refreshes and we're back to honest data.
  // The chat's current model and its readiness come from the picker's own
  // derivation (useModelEffortState): one lookup of the effective model for
  // the label, the effort, this fit window and the reveal gate, not one each.
  // The composer doesn't need the whole catalogue, only the current model's
  // window for the token-fit hint.
  // A chat with a coding harness, new or open, picks among its harness's
  // models (lib/harness-chat-models.ts); until they are read it is in the
  // harness's state with none, so Arc's routing never gates its sends.
  // An ordinary agent's chat on a harness has an ordinary key. Arc's model,
  // pool, gauge and billing are not that chat's, so none of them shows there,
  // nor before the page knows where a chat runs.
  const {
    harness: ordinaryChatHarness,
    known: placeKnown,
    failed: placeFailed,
    readAgain: readPlaceAgain,
  } = useOrdinaryChatPlace(composerSessionKey ?? null, isDraft === true);
  const isHarnessChat = useIsHarnessChat(composerSessionKey);
  const harnessChat = isHarnessChat || ordinaryChatHarness !== null;
  const { models: readHarnessModels, refresh: refreshHarnessModels } = useHarnessChatModels(composerSessionKey, {
    anyKey: ordinaryChatHarness !== null,
  });
  const { models: harnessModels, movedTo } = useStartedHarnessChat({
    enabled: harnessChat,
    isDraft: isDraft === true,
    sessionKey: composerSessionKey ?? null,
    models: readHarnessModels,
    refresh: refreshHarnessModels,
    usualHarness: composerAgent?.harness?.id ?? null,
    ordinaryChatHarness,
  });
  // Set for every started chat on a harness: an ordinary agent's has an ordinary key, and only its own record says so.
  const chatHarness = useChatHarness(composerSessionKey);
  const harnessChatKey =
    composerSessionKey &&
    (started || currentSessionRow) &&
    (isAcpHarnessSession(composerSessionKey) || chatHarness)
      ? composerSessionKey
      : null;
  const harnessModelState = harnessChat ? (harnessModels ?? HARNESS_MODELS_UNREAD) : null;
  const modelState = useModelEffortState(harnessModelState);
  // A harness agent's new chat with Arc under Run on is on an ordinary key (AgentRuntimeProvider): its picker still gets
  // the harness's models, for going back to the usual place. Unread or failed, it still knows this is a harness agent.
  const usualKey =
    modelState?.isNewChat && modelState.runOn === "arc" && composerAgent?.executionKind === "acp"
      ? composerSessionKey?.replace(":aa:", ":acp:")
      : null;
  const usualHarnessId = composerAgent?.harness?.id ?? "";
  const { models: usualModelsRead, refresh: refreshUsualHarnessModels } = useHarnessChatModels(usualKey);
  const usualHarnessModels = useMemo(
    () => (usualKey ? (usualModelsRead ?? { ...HARNESS_MODELS_UNREAD, harness: usualHarnessId }) : null),
    [usualHarnessId, usualKey, usualModelsRead],
  );
  // Sending never waits for the place. When the model controls are hidden (e.g. an Inbox entry or damaged chat), there
  // is no picker to open, so sending must not block waiting for a pick.
  needsModelSelectionRef.current = !hideModelControls && placeKnown && modelState?.needsSelection === true;
  const [fitProvider, fitModelId] = splitModelRef(modelState?.effectiveModel ?? null);
  const activeModelForFit = modelState?.current ?? null;
  const modelControlsReady = modelState?.ready === true;
  const currentSessionTokens = useMemo(() => {
    if (!currentSessionRow) return undefined;
    // The stored prompt predates the reply it produced, so occupancy must add
    // that call's completion or the gauge sits a turn behind. Only the final
    // sub-call's output: earlier tool-loop replies are already in the prompt.
    const lastTurnPrompt = currentSessionRow.lastTurnPromptTokens ?? 0;
    const lastTurn =
      lastTurnPrompt > 0
        ? lastTurnPrompt + (currentSessionRow.lastTurnOutputTokens ?? 0)
        : 0;
    const cumulative = currentSessionRow.inputTokens ?? 0;
    const win = activeModelForFit?.contextWindow;
    if (lastTurn > 0 && (!win || lastTurn <= win)) return lastTurn;
    if (cumulative > 0 && (!win || cumulative <= win)) return cumulative;
    return undefined;
  }, [currentSessionRow, activeModelForFit]);
  const currentSessionContextPercentage = useMemo(() => {
    const contextWindow = activeModelForFit?.contextWindow;
    if (!currentSessionTokens || !contextWindow || contextWindow <= 0) return undefined;
    // The count above was measured on whatever model served the last call, and
    // the row records that pair beside it (`llm_input` writes provider/model,
    // `llm_output` writes the token count, same call). The window here belongs
    // to the COMPOSER'S model. Divide one by the other and you get the defect
    // the operator hit on the context dialog -- "621k / 372k = 100%" on a
    // thread that had never compacted -- because a count taken in one
    // tokenizer family cannot be spoken about in another's window.
    //
    // So: only when the row's pair matches the composer's model is the
    // fraction about one model. Otherwise no ring: an absent gauge asks a
    // question, a wrong one answers it. Rows with no pair recorded get the
    // same treatment, because "we cannot tell" and "they differ" deserve the
    // same silence.
    const row = currentSessionRow as { model?: string; modelProvider?: string } | undefined;
    const rowModel = row?.model;
    const rowProvider = row?.modelProvider;
    if (!rowModel) return undefined;
    if (fitModelId && rowModel !== fitModelId) return undefined;
    if (fitProvider && rowProvider && rowProvider !== fitProvider) return undefined;
    return Math.min(100, (currentSessionTokens / contextWindow) * 100);
  }, [activeModelForFit?.contextWindow, currentSessionTokens, currentSessionRow, fitModelId, fitProvider]);

  // Allow Enter to queue messages while the LLM is running.
  // The library's ComposerInput blocks Enter when isRunning, so we intercept first.
  const handleComposerKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // No scroll-to-bottom on plain typing -- that must not yank the thread down.
    // The jump happens only on an actual send (handleSend), below.
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && dictationPhaseRef.current !== "idle") {
      e.preventDefault();
      e.stopPropagation();
      markDeliberateUserAction();
      stopDictationRef.current();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && isRunning && !composerIsEmpty) {
      e.preventDefault();
      markDeliberateUserAction();
      handleSend();
      return;
    }
    if (
      e.key !== "Shift" &&
      e.key !== "Control" &&
      e.key !== "Alt" &&
      e.key !== "Meta"
    ) {
      markDeliberateUserAction();
      if (dictationPhaseRef.current !== "idle" && e.key !== "Enter") {
        liveDictation.markUserEditing();
      }
    }
  }, [isRunning, composerIsEmpty, handleSend, liveDictation, markDeliberateUserAction]);

  // Losing focus never sends. Putting a phone's keyboard away, tapping or
  // clicking outside the input, or switching app all leave the typed text in
  // the input as it is, to carry on when the operator taps back in. Only the
  // send button or Enter (on a phone, the keyboard's send key) sends (operator
  // ruling, 2026-09-25, #756). The input used to send on blur on a device with
  // an on-screen keyboard, the iOS keyboard-dismiss gesture, which sent every
  // half-typed draft the moment a phone's user tapped the transcript.

  // Convert large plain-text clipboard pastes into a synthetic text-file
  // attachment rather than dumping sprawling text into the composer.
  const handleComposerPaste = useCallback(async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    // Don't hijack if the user pasted files/images -- the library handles those.
    if (dt.files && dt.files.length > 0) return;
    const text = dt.getData("text/plain");
    if (!text) return;
    if (!shouldConvertClipboardPasteToAttachment(text)) return;

    e.preventDefault();
    const fileName = makeClipboardPasteFileName();
    const file = new File([text], fileName, { type: "text/plain" });
    try {
      await aui.composer().addAttachment(file);
    } catch (err) {
      toast.error(`Failed to attach pasted text: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [aui]);

  // One-shot prompt handoff (e.g. the topbar "Explain this to me" button starts
  // a new chat seeded with a prompt). Runs independently of the draft key so it
  // fires on a brand-new, unsent chat too; consumed once per mount.
  const pendingPromptRef = useRef(false);
  useEffect(() => {
    if (pendingPromptRef.current) return;
    const pending = takePendingChatPrompt();
    if (pending) {
      pendingPromptRef.current = true;
      aui.composer().setText(pending);
    }
  }, [aui]);

  const finishRecording = useCallback(async () => {
    if (finishRecordingInFlightRef.current) return;
    finishRecordingInFlightRef.current = true;
    const finishGeneration = ++finishRecordingGenerationRef.current;
    try {
      const wasStreaming = recorderStreamingRef.current;
      const recording = await recorderControls.stop();
      if (finishGeneration !== finishRecordingGenerationRef.current) return;
      if (!recording || recording.blob.size === 0) {
        const action = getContinueListeningPostSendAction({
          enabled: continueListeningEnabledRef.current,
          sessionActive: continueListeningSessionActiveRef.current,
          submitted: wasStreaming,
        });
        if (action === "close") {
          recorderPhaseRef.current = "idle";
          recorderControls.setIdle();
          return;
        }
        recorderPhaseRef.current = "waiting";
        recorderControls.setWaiting();
        if (action === "wait") return;
        continueListeningPendingRef.current = false;
        startRecordingRef.current();
        return;
      }
      recorderPhaseRef.current = "sending";
      recorderControls.setSending();
      let sent = false;
      let handoffFailed = false;
      try {
        // #536: hand the draft's attachments to the voice send so they go in
        // the SAME turn. Read here rather than in the runtime because this is
        // where the composer is: the runtime has no view of the draft, which
        // is exactly why the files used to be left behind.
        const draftAttachments = aui.composer().getState().attachments ?? [];
        await audioCtx.sendAudio(recording, draftAttachments);
        sent = true;
        // Cleared only after the send resolves. A failed send leaves the files
        // in the draft where the operator can retry, rather than losing them
        // to an optimistic clear -- the same reason `restore(recording)` puts
        // the recording back below.
        //
        // `reset()` is the composer's only clear, and it takes the text with
        // it, so any typed draft is put straight back. Losing what someone had
        // half-written because they sent a voice note would be a worse bug than
        // the one being fixed here, and a silent one.
        if (draftAttachments.length > 0) clearDraftAttachmentsKeepingText(aui.composer());
      } catch (err) {
        // A send the server refused has said why already.
        if (!(err instanceof SendPreAcceptError)) toast.error(describeChatAttachmentUploadError(err));
        recorderPhaseRef.current = "recovered";
        recorderControls.restore(recording);
        handoffFailed = true;
      } finally {
        if (!handoffFailed && finishGeneration === finishRecordingGenerationRef.current) {
          const action = getContinueListeningPostSendAction({
            enabled: continueListeningEnabledRef.current,
            sessionActive: continueListeningSessionActiveRef.current,
            submitted: sent,
          });
          if (action === "close") {
            recorderPhaseRef.current = "idle";
            recorderControls.setIdle();
          } else {
            recorderPhaseRef.current = "waiting";
            recorderControls.setWaiting();
            if (action === "restart") {
              continueListeningPendingRef.current = false;
              startRecordingRef.current();
            }
          }
        }
      }
    } catch (err) {
      if (finishGeneration === finishRecordingGenerationRef.current) {
        recorderPhaseRef.current = "recovered";
        toast.error(describeChatAttachmentUploadError(err));
      }
    } finally {
      if (finishGeneration === finishRecordingGenerationRef.current) {
        finishRecordingInFlightRef.current = false;
      }
    }
  }, [audioCtx, recorderControls, aui]);
  finishRecordingRef.current = () => {
    void finishRecording();
  };

  const beginRecording = useCallback(async (startOnSpeech: boolean) => {
    // Manual voice messages capture immediately. Continue Listening first
    // enters a visible listening phase and begins capture when speech starts.
    // The UI reacts to phase changes automatically.
    try {
      const gapDetection = {
        isEnabled: () => autoSubmitEnabledRef.current && !speakBackPendingRef.current,
        onGap: () => finishRecordingRef.current(),
        getSilenceMs: () => getAutoSubmitSilenceMs(autoSubmitSensitivityRef.current),
      };
      await recorderControls.start({
        deviceId: voiceSettings.recordingInputDeviceId || undefined,
        gapDetection,
        startOnSpeech: startOnSpeech ? { preRollMs: 500 } : undefined,
      });
    } catch (err) {
      recorderControls.setIdle();
      const msg = err instanceof DOMException && err.name === "NotAllowedError"
        ? "Microphone access denied. Check your browser permissions."
        : `Could not start recording: ${err instanceof Error ? err.message : String(err)}`;
      toast.error(msg);
    }
  }, [
    recorderControls,
    voiceSettings.recordingInputDeviceId,
  ]);
  const handleStartVoiceInput = useCallback(() => {
    clearRearmTimer();
    markDeliberateUserAction();
    continueListeningSessionActiveRef.current = continueListeningEnabledRef.current;
    if (composerMicModeRef.current === "dictate") {
      void liveDictation.start({ rearmed: false });
    } else {
      void beginRecording(false);
    }
  }, [beginRecording, clearRearmTimer, liveDictation, markDeliberateUserAction]);
  startRecordingRef.current = () => {
    recorderPhaseRef.current = "warming";
    void beginRecording(true);
  };

  // Spend safety: hiding the tab stops the Continue listening hands-free loop
  // so neither dictation nor voice notes reopen a paid mic stream in the background.
  useEffect(() => {
    const handleVisibility = () => {
      if (!document.hidden) return;
      clearRearmTimer();
      if (continueListeningSessionActiveRef.current) {
        continueListeningSessionActiveRef.current = false;
        continueListeningPendingRef.current = false;
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibility);
      clearRearmTimer();
    };
  }, [clearRearmTimer]);

  useEffect(() => {
    if (!audioPlaybackEvents) return;
    const scheduleDictationRearm = () => {
      clearRearmTimer();
      const decisionNow = decideHandsFreeRearm({
        enabled: continueListeningEnabledRef.current,
        sessionActive: continueListeningSessionActiveRef.current,
        documentHidden: document.hidden,
        playbackActive: isAgentAudioPlaybackActive(voiceModeRef.current),
        dictationIdle: dictationPhaseRef.current === "idle",
        recorderIdle: recorderPhaseRef.current === "idle",
        handsFreeRoundsCompleted: handsFreeRoundsRef.current,
        roundCapEnabled: pauseAfterHandsFreeTurnsRef.current,
      });
      if (decisionNow === "pause-cap") {
        continueListeningSessionActiveRef.current = false;
        continueListeningPendingRef.current = false;
        setLoopPausedByCap(true);
        return;
      }
      if (decisionNow !== "rearm") {
        return;
      }
      // Wait 700 ms after spoken reply playback ends so room reverb / speaker tail
      // does not bleed into the microphone on rearm.
      rearmTimerRef.current = setTimeout(() => {
        rearmTimerRef.current = null;
        const decisionAfterGap = decideHandsFreeRearm({
          enabled: continueListeningEnabledRef.current,
          sessionActive: continueListeningSessionActiveRef.current,
          documentHidden: document.hidden,
          playbackActive: isAgentAudioPlaybackActive(voiceModeRef.current),
          dictationIdle: dictationPhaseRef.current === "idle",
          recorderIdle: recorderPhaseRef.current === "idle",
          handsFreeRoundsCompleted: handsFreeRoundsRef.current,
          roundCapEnabled: pauseAfterHandsFreeTurnsRef.current,
        });
        if (decisionAfterGap === "pause-cap") {
          continueListeningSessionActiveRef.current = false;
          continueListeningPendingRef.current = false;
          setLoopPausedByCap(true);
          return;
        }
        if (decisionAfterGap === "rearm") {
          handsFreeRoundsRef.current += 1;
          startDictationRef.current({ rearmed: true });
        }
      }, CONTINUE_LISTENING_REARM_GAP_MS);
    };

    const requestSpeechArmedStart = () => {
      if (document.hidden) {
        clearRearmTimer();
        continueListeningSessionActiveRef.current = false;
        continueListeningPendingRef.current = false;
        return;
      }
      if (composerMicModeRef.current === "dictate") {
        scheduleDictationRearm();
        return;
      }
      if (isAgentAudioPlaybackActive(voiceModeRef.current)) return;
      const action = getContinueListeningReplyAction({
        enabled: continueListeningEnabledRef.current,
        sessionActive: continueListeningSessionActiveRef.current,
        recorderPhase: recorderPhaseRef.current,
      });
      if (action === "start") {
        continueListeningPendingRef.current = false;
        startRecordingRef.current();
      } else if (action === "defer") {
        continueListeningPendingRef.current = true;
      }
    };
    const unsubscribePlayback = audioPlaybackEvents.subscribe(requestSpeechArmedStart);
    const unsubscribeReply = audioPlaybackEvents.subscribeReplyComplete((reply) => {
      // A voiced reply continues from its natural playback-ended event so the
      // microphone never opens over the agent's own audio.
      if (reply.audioSource || isAgentAudioPlaybackActive(voiceModeRef.current)) return;
      requestSpeechArmedStart();
    });
    return () => {
      clearRearmTimer();
      unsubscribePlayback();
      unsubscribeReply();
    };
  }, [audioPlaybackEvents, clearRearmTimer]);

  useEffect(() => {
    if (
      !voiceSettings.continueListeningEnabled
      || !continueListeningSessionActiveRef.current
    ) {
      continueListeningPendingRef.current = false;
      return;
    }
    if (
      recorderState.phase === "waiting" &&
      continueListeningPendingRef.current
    ) {
      continueListeningPendingRef.current = false;
      startRecordingRef.current();
    }
  }, [recorderState.phase, voiceSettings.continueListeningEnabled]);

  const handleRecordingCancel = useCallback(() => {
    const continueListeningWasEnabled = continueListeningEnabledRef.current;
    finishRecordingGenerationRef.current++;
    continueListeningSessionActiveRef.current = false;
    continueListeningEnabledRef.current = false;
    continueListeningPendingRef.current = false;
    finishRecordingInFlightRef.current = false;
    if (continueListeningWasEnabled) {
      updateVoiceSettings({ continueListeningEnabled: false });
    }
  }, [updateVoiceSettings]);

  const handleSpeakBackChange = useCallback((enabled: boolean) => {
    void setSpeakBackEnabled(enabled).catch((error) => {
      toast.error(error instanceof Error ? error.message : "Could not change Speak back mode.");
    });
  }, [setSpeakBackEnabled]);

  const handleAutoSubmitChange = useCallback((enabled: boolean) => {
    updateVoiceSettings({ autoSubmitEnabled: enabled });
  }, [updateVoiceSettings]);

  const handleAutoSubmitSensitivityChange = useCallback((sensitivity: AutoSubmitSensitivity) => {
    updateVoiceSettings({ autoSubmitSensitivity: sensitivity });
  }, [updateVoiceSettings]);

  const handleCancelDictation = useCallback(() => {
    clearRearmTimer();
    markDeliberateUserAction();
    continueListeningSessionActiveRef.current = false;
    continueListeningPendingRef.current = false;
    void liveDictation.cancel();
  }, [clearRearmTimer, liveDictation, markDeliberateUserAction]);

  const handleStopDictation = useCallback(() => {
    clearRearmTimer();
    markDeliberateUserAction();
    continueListeningSessionActiveRef.current = false;
    continueListeningPendingRef.current = false;
    void liveDictation.stop();
  }, [clearRearmTimer, liveDictation, markDeliberateUserAction]);

  const handleCancelAutoSendCountdown = useCallback(() => {
    clearRearmTimer();
    markDeliberateUserAction();
    continueListeningSessionActiveRef.current = false;
    continueListeningPendingRef.current = false;
    liveDictation.cancelAutoSendCountdown();
  }, [clearRearmTimer, liveDictation, markDeliberateUserAction]);

  const handleComposerMicModeChange = useCallback((composerMicMode: ComposerMicMode) => {
    updateVoiceSettings({ composerMicMode });
  }, [updateVoiceSettings]);

  const handleRecordingInputDeviceChange = useCallback((deviceId: string) => {
    updateVoiceSettings({ recordingInputDeviceId: deviceId });
    // The panel is reachable while recording or dictating, so the choice reaches
    // the capture in progress -- not just the next one.
    recorderControls.setInputDevice(deviceId);
    liveDictation.setInputDevice(deviceId);
  }, [liveDictation, recorderControls, updateVoiceSettings]);

  const handleContinueListeningChange = useCallback((enabled: boolean) => {
    continueListeningEnabledRef.current = enabled;
    continueListeningSessionActiveRef.current = enabled;
    continueListeningPendingRef.current = false;
    updateVoiceSettings({ continueListeningEnabled: enabled });
    if (!enabled) {
      setLoopPausedByCap(false);
      finishRecordingGenerationRef.current++;
      finishRecordingInFlightRef.current = false;
      recorderPhaseRef.current = "idle";
      recorderControls.cancel();
    }
  }, [recorderControls, updateVoiceSettings]);

  const handlePauseAfterHandsFreeTurnsChange = useCallback((enabled: boolean) => {
    pauseAfterHandsFreeTurnsRef.current = enabled;
    if (!enabled) {
      setLoopPausedByCap(false);
    }
    updateVoiceSettings({ pauseAfterHandsFreeTurns: enabled });
  }, [updateVoiceSettings]);

  const handleVoiceShortcutChange = useCallback((shortcut: VoiceShortcut | null) => {
    updateVoiceSettings({ voiceShortcut: shortcut });
  }, [updateVoiceSettings]);
  const voiceShortcut = hideVoiceMessage ? null : voiceSettings.voiceShortcut;
  const voiceShortcutLabel = voiceShortcut ? formatVoiceShortcut(voiceShortcut) : undefined;
  // One press does what the mouse would: starts whichever mode is chosen in
  // Voice options (Dictate or Voice note), and stops it while active.
  const isComposerEditable = useCallback(
    (element: Element) => composerRef.current?.contains(element) === true,
    [],
  );
  useVoiceShortcut({
    shortcut: voiceShortcut,
    isAllowedEditable: isComposerEditable,
    onTrigger: () => {
      if (dictationPhaseRef.current !== "idle") {
        stopDictationRef.current();
        return;
      }
      const action = voiceShortcutActionForPhase(recorderPhaseRef.current);
      if (action === "start") handleStartVoiceInput();
      else if (action === "stop") finishRecordingRef.current();
    },
  });

  /**
   * The mobile new-chat landing's three big touch targets -- Photo (attach a
   * picture), Voice message (record one) and Call (voice mode). Each fires the
   * same handler its small composer-toolbar twin uses, so there is no
   * duplicated attachment, recorder or voice-call logic.
   *
   * The row is built here, in the composer, because that is where those
   * handlers live -- but on a phone it is rendered into the landing's own slot
   * under the greeting (see HomeQuickActionsSlotContext). Portalled, not
   * moved: it keeps its place in the React tree, so the buttons still reach
   * the composer's file inputs and recorder. With no slot -- which is every
   * surface that does not offer one -- it falls back to sitting above the
   * composer, with the gap it used to carry.
   */
  const showHomeQuickActions =
    !!homeQuickActions && isMobile && !started && !voiceMode && !recorderOpen;

  // The phone's composer options (the sliders beside send): Speak back, then Context & Compact. A row's icon takes the
  // row's className alone, so the gauge, which needs its percentage, is a component kept for as long as the percentage
  // holds, and an open sheet does not remount it on every render.
  const ContextIcon = useMemo(
    () =>
      function ContextIcon({ className }: { className?: string }) {
        return <ContextUsageGaugeIcon percentage={currentSessionContextPercentage} className={className} />;
      },
    [currentSessionContextPercentage],
  );
  const composerOptions: RowAction[] = [
    ...(!hideVoiceMessage
      ? [{
          key: "voice-options",
          label: "Voice options",
          icon: Settings2,
          hint: composerMicMode === "dictate" ? "Dictate" : "Voice note",
          onSelect: () => setVoiceOptionsOpen(true),
        }]
      : []),
    ...(hideSpeakBack
      ? []
      : [{
          key: "speak-back",
          label: "Speak back",
          icon: speakBackPending ? SpeakBackSavingIcon : Speech,
          checked: speakBackEnabled,
          disabled: speakBackPending,
          hint: speakBackPending ? "Saving..." : speakBackEnabled ? "On" : "Off",
          onSelect: () => handleSpeakBackChange(!speakBackEnabled),
        }]),
    {
      key: "context",
      label: "Context & Compact",
      icon: ContextIcon,
      hint: "Review before compacting",
      separatorBefore: !hideSpeakBack || !hideVoiceMessage,
      onSelect: () => setCompactConfirmOpen(true),
    },
  ];
  const homeQuickActionsRow = showHomeQuickActions
    ? (
      <div
        data-home-quick-actions
        className={cn(
          "flex items-start justify-center gap-7 select-none",
          homeQuickActionsSlot ? "pb-2" : "mb-9",
        )}
      >
        {!hideAttachments && (
          <button
            type="button"
            onClick={fileInputs.openCamera}
            className="flex flex-col items-center gap-2 text-muted-foreground active:scale-95 transition-transform"
            aria-label="Take a photo"
          >
            <span className="flex h-[68px] w-[68px] items-center justify-center rounded-full bg-[hsl(var(--brand-icon)/0.1)] text-[hsl(var(--brand-icon))]">
              <Camera className="h-7 w-7" />
            </span>
            <span className="text-[11px] font-medium">Photo</span>
          </button>
        )}
        {!hideVoiceMessage && (
        <button
          type="button"
          onClick={handleStartVoiceInput}
          disabled={recorderState.phase === "warming" || liveDictation.state.phase === "connecting"}
          className="flex flex-col items-center gap-2 text-muted-foreground active:scale-95 transition-transform disabled:opacity-60"
          aria-label={composerMicMode === "dictate" ? "Dictate a message" : "Record a voice message"}
        >
          <span className="flex h-[68px] w-[68px] items-center justify-center rounded-full bg-[hsl(var(--brand-icon)/0.1)] text-[hsl(var(--brand-icon))]">
            {recorderState.phase === "warming" || liveDictation.state.phase === "connecting"
              ? <Loader2 className="h-7 w-7 animate-spin" />
              : composerMicMode === "dictate"
                ? <Mic className="h-7 w-7" />
                : <AudioLines className="h-7 w-7" />}
          </span>
          <span className="text-[11px] font-medium">
            {composerMicMode === "dictate" ? "Dictate" : "Voice note"}
          </span>
        </button>
        )}
        {showComposerVoiceCall && onVoiceCall && (
          <button
            type="button"
            onClick={onVoiceCall}
            className="flex flex-col items-center gap-2 text-muted-foreground active:scale-95 transition-transform"
            aria-label="Start voice call"
          >
            <span className="flex h-[68px] w-[68px] items-center justify-center rounded-full bg-[hsl(var(--brand-icon)/0.1)] text-[hsl(var(--brand-icon))]">
              <Phone className="h-7 w-7" />
            </span>
            <span className="text-[11px] font-medium">Call</span>
          </button>
        )}
      </div>
    )
    : null;

  const handleComposerSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    if (composerIsEmpty) return;
    event.preventDefault();
    handleSend();
  }, [composerIsEmpty, handleSend]);

  // The room under the composer changes with the layout (tabs beside the chat make it flat) and layout is instant
  // (private-repo/1p/plans/panels/ B7). Animated over 300 ms, it changed the transcript's height on every frame as a chat with tabs
  // opened, so the reveal's settle never saw three quiet frames and waited out its 450 ms cap (46b9349d at 1440).
  return (
    <div className={cn("relative z-30", flat ? "px-0 w-full" : compact ? "px-1 w-full" : sheet ? sheetColumnClass : "px-3 w-full max-w-[795px] mx-auto")} style={{ paddingBottom: isMobile && keyboardOpen ? "0px" : (!sheet && sidebarHidden) ? "0px" : flat ? "0px" : compact ? "0px" : sheet ? "1.5rem" : "2rem", ...(voiceMode ? { pointerEvents: "none" as const } : undefined) }}>
      {/* The hidden file inputs, mounted here and nowhere else: they must
          outlive every button that opens them, because the operating system
          keeps the page alive but not necessarily this subtree while the
          picker or the camera is up. See useComposerFileInputs. */}
      {fileInputs.inputs}
      {/* Composer -- fades out but holds space when voiceMode is on */}
      <div
        className="relative"
        style={{
          transition: "opacity 250ms ease-in-out",
          opacity: voiceMode ? 0 : 1,
          pointerEvents: voiceMode ? "none" : "auto",
        }}
      >
      {homeQuickActionsSlot && homeQuickActionsRow
        ? createPortal(homeQuickActionsRow, homeQuickActionsSlot)
        : homeQuickActionsRow}
      {!hideVoiceMessage ? (
        <VoiceRecordingOptions
          open={voiceOptionsOpen}
          hideTrigger
          onOpenChange={setVoiceOptionsOpen}
          composerMicMode={composerMicMode}
          onComposerMicModeChange={handleComposerMicModeChange}
          hideSpeakBack={hideSpeakBack}
          speakBackEnabled={speakBackEnabled}
          speakBackPending={speakBackPending}
          onSpeakBackChange={handleSpeakBackChange}
          continueListeningEnabled={voiceSettings.continueListeningEnabled}
          onContinueListeningChange={handleContinueListeningChange}
          pauseAfterHandsFreeTurns={voiceSettings.pauseAfterHandsFreeTurns}
          onPauseAfterHandsFreeTurnsChange={handlePauseAfterHandsFreeTurnsChange}
          autoSubmitEnabled={voiceSettings.autoSubmitEnabled}
          onAutoSubmitChange={handleAutoSubmitChange}
          autoSubmitSensitivity={voiceSettings.autoSubmitSensitivity}
          onAutoSubmitSensitivityChange={handleAutoSubmitSensitivityChange}
          inputDeviceId={voiceSettings.recordingInputDeviceId}
          onInputDeviceChange={handleRecordingInputDeviceChange}
          voiceShortcut={voiceShortcut}
          onVoiceShortcutChange={handleVoiceShortcutChange}
        />
      ) : null}
      <ApiKeyExposureWarningDialog
        warning={apiKeyWarning}
        onReview={() => {
          requestAnimationFrame(() => {
            composerRef.current?.querySelector("textarea")?.focus();
          });
        }}
      />
      <div
        data-composer-active-frame={!flat && queuedCount > 0 ? "true" : undefined}
        className={cn(
          !flat && queuedCount > 0 && cn(
            "relative z-[60] overflow-hidden",
            sheet
              ? "rounded-xl border border-border bg-background shadow-none"
              : cn(
                  "border border-transparent bg-card shadow-raised transition-[border-radius] duration-200 ease-out motion-reduce:transition-none",
                  queueClosing ? "rounded-[40px]" : "queue-frame-in rounded-t-2xl rounded-b-[40px]",
                ),
            COMPOSER_FRAME_HANDOFF_CLASS,
          ),
        )}
      >
        <QueuedMessagesPanel compact={compact} insideComposerFrame={!flat} />
        {/* A share member's arrivals waiting for the person's choice, on a phone (private-repo/1p/plans/shared-documents/ D27). */}
        <WakeCardSlot sessionKey={composerSessionKey} placement="composer" />
        {/*
         * The frame is the raised shadow, with no pseudo-elements and no focus
         * ring. A lone composer owns it directly. When the queue is present, the
         * shared wrapper above owns it so the queue and input read as one control.
         * The old `composer-border-glow` pseudo-element is deliberately not used:
         * some browsers rendered it over the typing surface.
         */}
        <ComposerPrimitive.Root
        ref={composerRef}
        data-composer-active-frame={!flat && queuedCount === 0 ? "true" : undefined}
        onSubmit={handleComposerSubmit}
        className={
          sheet
            ? cn(
                "composer-root flex bg-background",
                !flat && "relative z-[60]",
                COMPOSER_FRAME_HANDOFF_CLASS,
                recorderOpen && "overflow-hidden",
                flat
                  ? "border-t border-border"
                  : queuedCount > 0
                    ? "rounded-none border-0 shadow-none"
                    : "rounded-xl border border-border shadow-none",
              )
            : composerRootClassName({
                flat,
                queuedCount,
                recorderOpen,
                handoffClass: COMPOSER_FRAME_HANDOFF_CLASS,
              })
        }
      >
        <div className="flex flex-col flex-1 min-w-0">
          <ComposerDraftPersister
            draftId={composerDraftId}
            discardRef={discardDraftRef}
            preserveSwitchKey={draftSwitchKey}
            carryOverRef={draftCarryOverRef}
            liveDraftRef={liveDraftRef}
          />
          {/* Attachments sit OUTSIDE the collapsing draft surface, so they stay
              visible while the recorder is open (#536). The operator: "have the
              queue always visible if there's contents, and remain above the
              voice system".

              They used to be inside it, where `grid-rows-[0fr]` + `inert` hid
              them the moment recording started -- files attached, then
              invisible, then apparently ignored by the reply. `empty:hidden`
              means this costs nothing when there is nothing attached. */}
          <ComposerAttachmentsRow compact={compact}>
            <ComposerPrimitive.Attachments
              components={{
                Image: ComposerAttachmentItem,
                Document: ComposerAttachmentItem,
                File: ComposerAttachmentItem,
              }}
            />
          </ComposerAttachmentsRow>
          {/* Keep the complete draft surface mounted while recording so text,
              attachments, and upload state survive. The grid row collapses
              only the visual space after the recorder starts revealing. */}
          <div
            ref={setDraftSurfaceRef}
            aria-hidden={recorderOpen}
            className={cn(
              "grid min-w-0 transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none",
              recorderOpen ? "grid-rows-[0fr] [transition-delay:70ms]" : "grid-rows-[1fr]",
            )}
          >
            <div className={cn("min-h-0", recorderOpen ? "overflow-hidden" : "overflow-visible")}>
              <div
                className={cn(
                  "min-w-0 transition-[transform,opacity] duration-200 ease-out motion-reduce:transition-none",
                  recorderOpen
                    ? "translate-y-3 opacity-0 [transition-delay:70ms]"
                    : "translate-y-0 opacity-100",
                )}
              >
                <SlashCommandPalette harnessChat={harnessChat} />
                {!hideModelControls && !harnessChat && placeKnown && modelState && (modelState.modelRefusal || modelState.repinNotice) && (
                  <ChatModelNotices
                    state={modelState}
                    compact
                    className={cn("pt-2", compact ? "px-1.5" : "px-3")}
                  />
                )}
                {uploadProgress.active && (
                  <div className="px-4 pt-1 pb-2">
                    <div className="mb-1 flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate">{uploadProgress.label}</span>
                        {uploadProgress.canCancel && uploadProgress.cancel && (
                          <ComposerActionTooltip
                            icon={<X className="h-3.5 w-3.5" />}
                            title="Cancel upload"
                            description="Stop uploading this attachment."
                          >
                            <button
                              type="button"
                              onClick={uploadProgress.cancel}
                              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                              aria-label="Cancel upload"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          </ComposerActionTooltip>
                        )}
                      </div>
                      <span>{uploadProgress.value}%</span>
                    </div>
                    <Progress value={uploadProgress.value} className="h-1.5 bg-muted" />
                  </div>
                )}
                <div className={cn("min-w-0 pt-2.5", compact ? "px-1.5" : "px-3")}>
                  <div className="relative min-w-0">
                    {liveDictation.state.interimRange && composerText.length > 0 ? (
                      <div
                        ref={mirrorRef}
                        aria-hidden="true"
                        data-dictation-mirror
                        data-testid="dictation-interim-mirror"
                        className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-2 py-1 text-base leading-6 text-foreground"
                      >
                        <span>{composerText.slice(0, liveDictation.state.interimRange.start)}</span>
                        <span
                          data-testid="dictation-interim-span"
                          className="rounded-sm bg-foreground/[0.06] text-muted-foreground underline decoration-dotted underline-offset-4 dark:bg-foreground/[0.09]"
                        >
                          {composerText.slice(liveDictation.state.interimRange.start, liveDictation.state.interimRange.end)}
                        </span>
                        <span>{composerText.slice(liveDictation.state.interimRange.end)}</span>
                      </div>
                    ) : null}
                    <ComposerTextInput
                      ref={textareaRef}
                      placeholder={placeholder ?? "Ask anything"}
                      className={cn(
                        COMPOSER_TEXTAREA_BASE_CLASS,
                        liveDictation.state.interimRange ? "text-transparent caret-foreground" : "text-foreground",
                      )}
                      minRows={minRows}
                      // Cap visible rows before the textarea scrolls internally.
                      // 16 was too tall -- on a laptop or phone the composer would
                      // grow into ~half the viewport for a long paste and obscure
                      // the conversation behind it (no scroll-behind permitted).
                      // 8 rows keeps the conversation visible and matches the
                      // composer cap most chat apps settle on; further text
                      // scrolls inside the textarea itself.
                      maxRows={8}
                      // Don't autofocus on mobile -- it pops the OS keyboard every time
                      // the chat surface mounts (entering chat, or switching back from
                      // the preview tab), which is intrusive on a phone. Desktop keeps
                      // autofocus so you can just start typing.
                      autoFocus={!isMobile}
                      disabled={recorderOpen}
                      cancelOnEscape={!dictationOpen}
                      enterKeyHint="send"
                      onMouseDown={() => {
                        markDeliberateUserAction();
                        if (dictationOpen) liveDictation.markUserEditing();
                      }}
                      onScroll={(e) => {
                        if (mirrorRef.current) mirrorRef.current.scrollTop = e.currentTarget.scrollTop;
                      }}
                      onKeyDown={handleComposerKeyDown}
                      onPaste={(e) => {
                        if (dictationOpen) liveDictation.markUserEditing();
                        void handleComposerPaste(e);
                      }}
                    />
                  </div>
                  {dictationOpen && voiceSettings.autoSubmitEnabled && liveDictation.state.autoSendPausedWhileEditing ? (
                    <div
                      data-testid="dictation-autosend-paused-hint"
                      className="flex items-center gap-1.5 px-2 pb-0.5 pt-1 text-xs text-muted-foreground"
                    >
                      <PauseCircle className="h-3.5 w-3.5 shrink-0" />
                      <span>Auto send paused while editing — tap Send when ready</span>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </div>

          {/* The bottom slot never changes height. Recording replaces the
              normal controls in place, then reveals leftwards from the mic. */}
          <ComposerBottomBar compact={compact} recorderOpen={recorderOpen}>
            {recorderOpen ? (
              <FreshHoverIntentBoundary
                hoverDelayMs={RECORDER_HELP_HOVER_DELAY_MS}
                className="composer-recorder-reveal"
                data-voice-call={showComposerVoiceCall ? "true" : "false"}
              >
                <AudioRecorder
                  state={recorderState}
                  controls={recorderControls}
                  onSend={() => void finishRecording()}
                  onCancel={handleRecordingCancel}
                  sendDisabled={speakBackPending}
                  composerMicMode={composerMicMode}
                  onComposerMicModeChange={handleComposerMicModeChange}
                  hideSpeakBack={hideSpeakBack}
                  speakBackEnabled={speakBackEnabled}
                  speakBackPending={speakBackPending}
                  onSpeakBackChange={handleSpeakBackChange}
                  continueListeningEnabled={voiceSettings.continueListeningEnabled}
                  onContinueListeningChange={handleContinueListeningChange}
                  autoSubmitEnabled={voiceSettings.autoSubmitEnabled}
                  onAutoSubmitChange={handleAutoSubmitChange}
                  autoSubmitSensitivity={voiceSettings.autoSubmitSensitivity}
                  onAutoSubmitSensitivityChange={handleAutoSubmitSensitivityChange}
                  inputDeviceId={voiceSettings.recordingInputDeviceId}
                  onInputDeviceChange={handleRecordingInputDeviceChange}
                  voiceShortcut={voiceShortcut}
                  onVoiceShortcutChange={handleVoiceShortcutChange}
                />
              </FreshHoverIntentBoundary>
            ) : (
              <div className="flex min-w-0 items-center justify-between gap-0.5 md:gap-2">
                {/* Left group: agent + model labels can shrink/truncate so the
                    rigid action buttons on the right stay on screen. min-w-0
                    is required for flex children to actually shrink below
                    their intrinsic content width. The row clips what
                    overflows it, so it reaches 4px past its slot on each side
                    and pads that back: a focus ring (3px outside its control)
                    on the first or last control stays whole, with the
                    controls where they were. */}
                <div data-composer-controls className="-mx-1 flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden px-1 md:gap-1">
                  {extra}
                  {/* One model-and-effort picker (private-repo/1p/plans/ui-shell/ B53): one
                      trigger reading "GPT-6 Sol · High", one panel with the
                      models and the effort control; a bottom sheet on a phone.
                      A chat with a coding harness gets the same picker with
                      its harness's models and the effort levels each takes
                      there (none where its harness takes no effort), once
                      they are read, and no context gauge: a harness reports
                      no usage of its own here. An Inbox entry's reply runs in
                      the entry's own reply session, so a pick here would
                      change nothing: it shows none (hideModelControls). */}
                  {hideModelControls ? null : harnessChat ? (
                    harnessModels && (harnessModels.models.length > 0 || modelState?.effectiveModel || movedTo) ? (
                      <ComposerModelControlsReveal ready={modelControlsReady}>
                        <div data-composer-model className="flex min-w-0 shrink items-center">
                          <ModelEffortPicker
                            harness={harnessModels}
                            onOpen={refreshHarnessModels}
                            disableRunOn={runOnBlocked}
                            harnessChatKey={harnessChatKey}
                            onNewChat={startNewChatWithAgent}
                            runOnLabel={movedTo ? runOnHarnessDisplayName(movedTo) : undefined}
                          />
                        </div>
                        {/* A harness chat runs on its effective account pool (chat -> project -> coder -> harness fallback): icon-only here, linking to Admin > Harnesses, or to the chat's Account pool page for an ordinary agent. */}
                        <div data-composer-pool className="flex shrink-0 items-center empty:hidden">
                          <HarnessPoolChip
                            harness={harnessModels.harness}
                            sessionKey={
                              // A harness named for an ordinary agent's chat means the chat exists, before its row is read
                              // too. Without the key the chip would name the harness's own pool, which never pays for it.
                              started || currentSessionRow || ordinaryChatHarness ? (composerSessionKey ?? null) : null
                            }
                          />
                        </div>
                      </ComposerModelControlsReveal>
                    ) : null
                  ) : !placeKnown ? (
                    // The controls' room, 28px high as they are, so nothing moves when they come.
                    <div data-composer-place-pending={!placeFailed || undefined} className="flex h-7 min-w-0 flex-1 items-center">
                      {placeFailed ? (
                        <button
                          type="button"
                          data-composer-place-failed
                          title="This chat's model couldn't be read. Click to try again."
                          onClick={readPlaceAgain}
                          className="h-7 min-w-0 truncate rounded-[9px] px-2 text-xs text-muted-foreground transition-colors hover:bg-accent"
                        >
                          Couldn&apos;t read the model.
                          {/* A phone has no room for the rest; the title says it there. */}
                          <span className="hidden sm:inline"> Try again</span>
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <ComposerModelControlsReveal ready={modelControlsReady}>
                      <div data-composer-model className="flex min-w-0 shrink items-center">
                        <ModelEffortPicker
                          currentSessionTokens={currentSessionTokens /* secret-scan-ok: chat usage count, not a credential */}
                          onCompactRequest={() => setCompactConfirmOpen(true)}
                          harness={usualHarnessModels}
                          onOpen={usualKey ? refreshUsualHarnessModels : undefined}
                          disableRunOn={runOnBlocked}
                          harnessChatKey={harnessChatKey}
                          onNewChat={startNewChatWithAgent}
                        />
                      </div>
                      {/* The account pool chip beside the model picker: which pool's accounts run this chat. Pass a
                          session key only once the chat actually exists; a blank chat's client-minted key has no
                          This chat › Account pool tab in Chat settings. */}
                      <div data-composer-pool className="flex shrink-0 items-center empty:hidden">
                        <ChatPoolChip sessionKey={started || currentSessionRow ? (composerSessionKey ?? null) : null} />
                      </div>
                      <div data-composer-gauge className={isMobile ? "hidden" : "contents"}>
                        <ContextUsageIndicator
                          sessionRow={currentSessionRow}
                          sessionKey={composerSessionKey}
                          sessionExists={Boolean(currentSessionRow)}
                          confirmOpen={compactConfirmOpen}
                          onConfirmOpenChange={setCompactConfirmOpen}
                          onNewChat={startNewChatWithAgent}
                          onCompactRequest={() => {
                            // Inject the `/compact` slash command into the composer
                            // and send it. chat.send treats `/compact` as a server-
                            // side command, acks immediately, and runs the actual
                            // compaction asynchronously (see useChatSync's
                            // sendSlashCommand).
                            handleCompactSend();
                          }}
                        />
                      </div>
                    </ComposerModelControlsReveal>
                  )}
                </div>
                <div data-composer-actions className="flex shrink-0 items-center gap-0.5 md:gap-1">
                  {dictationOpen ? (
                    <>
                      <DictationVuPill
                        phase={liveDictation.state.phase}
                        session={liveDictation.state.session}
                        phone={isMobile}
                        continueListeningActive={
                          voiceSettings.continueListeningEnabled && continueListeningSessionActiveRef.current
                        }
                        autoSendCountdownActive={liveDictation.state.autoSendCountdownActive}
                        sampleLevels={liveDictation.sampleLevels}
                        onCancel={handleCancelDictation}
                        onStop={handleStopDictation}
                        onCancelAutoSend={handleCancelAutoSendCountdown}
                      />
                      <div className="ml-auto flex items-center gap-0.5 md:ml-0 md:gap-1">
                        <SendOrCancel onSend={handleSend} />
                      </div>
                    </>
                  ) : (
                    <>
                      {!hideAttachments && (
                        <ComposerAddAttachmentButton
                          onTakePhoto={fileInputs.openCamera}
                          onChooseFiles={fileInputs.openFiles}
                          disabled={fileInputs.disabled}
                        />
                      )}
                      {!isMobile && !hideSpeakBack ? (
                        <SpeakBackButton
                          enabled={speakBackEnabled}
                          pending={speakBackPending}
                          onChange={handleSpeakBackChange}
                        />
                      ) : null}
                      {!hideVoiceMessage && loopPausedByCap ? (
                        <DictationNotice kind="paused" onClick={handleStartVoiceInput} />
                      ) : !hideVoiceMessage && stoppedAtMaxDuration ? (
                        <DictationNotice kind="max-duration" onClick={handleStartVoiceInput} />
                      ) : null}
                      {!hideVoiceMessage && (
                        <DictationMicButton
                          mode={composerMicMode}
                          phone={isMobile}
                          continueListeningEnabled={voiceSettings.continueListeningEnabled}
                          shortcutLabel={voiceShortcutLabel}
                          optionsOpen={voiceOptionsOpen}
                          onStart={handleStartVoiceInput}
                          onOpenOptions={() => setVoiceOptionsOpen(true)}
                        />
                      )}
                      {showComposerVoiceCall && (
                        <VoiceCallButton onClick={onVoiceCall} disabled={speakBackEnabled} />
                      )}
                      <div className="ml-auto flex items-center gap-0.5 md:ml-0 md:gap-1">
                        <SendOrCancel onSend={handleSend} />
                        {isMobile ? (
                          // The composer's own options, on a sliders icon so a chat page has one ⋮ and it always
                          // means this chat (mobile shell, section 04); the one sheet on a phone.
                          <RowActionsDropdown
                            sheetTitle="Composer options"
                            items={composerOptions}
                            align="end"
                            side="top"
                            arrow
                            contentClassName={inSidekickPanel ? "w-56" : "w-60"}
                            trigger={
                              <button
                                type="button"
                                className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                                aria-label="More composer options"
                              >
                                <SlidersHorizontal className="h-5 w-5" />
                              </button>
                            }
                          />
                        ) : null}
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
          </ComposerBottomBar>
        </div>
        </ComposerPrimitive.Root>
      </div>
      {/* Under the frame, not in it: who else reads a chat with an imported
          agent, or who the owner talks to in a chat another instance started,
          beside the page's own footnote to the composer. */}
      <BelowComposerRow
        leading={!started ? belowLeading : undefined}
        // Only once the chat has started (operator, 2026-09-23): on the new
        // chat page the hero line already says the agent is shared and where
        // it runs, so the composer does not repeat it.
        externalAudienceAgentName={started ? externalAudienceAgentName : null}
        footnote={footnote}
        inBand={!flat && !compact}
      />
      </div>

    </div>
  );
};
