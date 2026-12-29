import { useCallback, useState } from "react";
import { Settings2 } from "lucide-react";

import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { VoiceOptionsBody } from "@/components/chat/VoiceOptionsBody";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { useAudioInputDevices } from "@/hooks/useAudioInputDevices";
import { useVoiceShortcutSupported } from "@/hooks/useVoiceShortcut";
import type { ComposerMicMode } from "@/contexts/VoiceSettingsContext";
import type { AutoSubmitSensitivity } from "@/lib/audio-auto-submit";
import { cn } from "@/lib/utils";
import type { VoiceShortcut } from "@/lib/voice-shortcut";

interface VoiceRecordingOptionsProps {
  /** Optional controlled open state (used when opened from the composer mic chevron / long-press). */
  open?: boolean;
  /** Omit the built-in gear trigger button when controlled externally by the composer mic. */
  hideTrigger?: boolean;
  composerMicMode?: ComposerMicMode;
  onComposerMicModeChange?: (mode: ComposerMicMode) => void;
  hideSpeakBack?: boolean;
  speakBackEnabled: boolean;
  speakBackPending: boolean;
  onSpeakBackChange: (enabled: boolean) => void;
  continueListeningEnabled: boolean;
  onContinueListeningChange: (enabled: boolean) => void;
  pauseAfterHandsFreeTurns?: boolean;
  onPauseAfterHandsFreeTurnsChange?: (enabled: boolean) => void;
  autoSubmitEnabled: boolean;
  onAutoSubmitChange: (enabled: boolean) => void;
  autoSubmitSensitivity: AutoSubmitSensitivity;
  onAutoSubmitSensitivityChange: (sensitivity: AutoSubmitSensitivity) => void;
  inputDeviceId: string;
  onInputDeviceChange: (deviceId: string) => void;
  /** Desktop keyboard shortcut for a voice note. The row only renders where a setter is given. */
  voiceShortcut?: VoiceShortcut | null;
  onVoiceShortcutChange?: (shortcut: VoiceShortcut | null) => void;
  /** The panel is modal: the recorder pauses behind it while it is open. */
  onOpenChange?: (open: boolean) => void;
}

/**
 * Recorder behaviour settings grouped behind one compact action. Opens a
 * centred modal: two equal columns on desktop (the toggles left, the shortcut
 * and the microphone right) so the panel is wide rather than tall, and one
 * column on a small screen.
 */
export function VoiceRecordingOptions({
  open: controlledOpen,
  hideTrigger = false,
  composerMicMode = "dictate",
  onComposerMicModeChange,
  hideSpeakBack = false,
  speakBackEnabled,
  speakBackPending,
  onSpeakBackChange,
  continueListeningEnabled,
  onContinueListeningChange,
  pauseAfterHandsFreeTurns = false,
  onPauseAfterHandsFreeTurnsChange,
  autoSubmitEnabled,
  onAutoSubmitChange,
  autoSubmitSensitivity,
  onAutoSubmitSensitivityChange,
  inputDeviceId,
  onInputDeviceChange,
  voiceShortcut = null,
  onVoiceShortcutChange,
  onOpenChange,
}: VoiceRecordingOptionsProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const open = controlledOpen ?? uncontrolledOpen;
  // Only subscribed while the panel is open -- a closed panel holds no
  // enumeration or devicechange listener.
  const inputDevices = useAudioInputDevices(open);
  // A phone has no keyboard to bind, so there the shortcut row is not
  // rendered at all.
  const shortcutSupported = useVoiceShortcutSupported();
  const showShortcut = shortcutSupported && typeof onVoiceShortcutChange === "function";
  const showMicrophone = inputDevices.length > 1;
  const twoColumn = showShortcut || showMicrophone;

  const handleOpenChange = useCallback((next: boolean) => {
    if (controlledOpen === undefined) {
      setUncontrolledOpen(next);
    }
    onOpenChange?.(next);
  }, [controlledOpen, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {!hideTrigger ? (
        <ComposerActionTooltip
          icon={<Settings2 className="h-4 w-4" />}
          title="Voice options"
          description={hideSpeakBack
            ? "Choose how voice input behaves."
            : "Choose how voice input and spoken replies behave."}
        >
          <DialogTrigger asChild>
            <button
              type="button"
              aria-label="Voice options"
              aria-haspopup="dialog"
              aria-expanded={open}
              className={cn(
                "flex h-8 w-8 min-h-[36px] min-w-[36px] shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors sm:min-h-0 sm:min-w-0",
                open
                  ? "bg-accent text-foreground"
                  : "hover:bg-accent hover:text-foreground",
              )}
            >
              <Settings2 className="h-4 w-4" />
            </button>
          </DialogTrigger>
        </ComposerActionTooltip>
      ) : null}

      <DialogContent
        data-testid="voice-options-dialog"
        scrolls
        bodyClassName="gap-0 p-4"
        className={cn(
          // Short viewports (a phone with the keyboard up) must scroll the body rather than clip it.
          "max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-md sm:rounded-2xl",
          twoColumn && "md:max-w-2xl",
        )}
      >
        <DialogHeader className="flex-row items-start gap-2.5 space-y-0 px-1 pr-8 text-left">
          <Settings2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <div className="min-w-0">
            <DialogTitle className="text-sm font-semibold leading-5 text-foreground">Voice options</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs leading-4 text-muted-foreground">
              {hideSpeakBack
                ? "Choose how voice input behaves."
                : "Choose how voice input and spoken replies behave."}
            </DialogDescription>
          </div>
        </DialogHeader>

        <VoiceOptionsBody
          composerMicMode={composerMicMode}
          onComposerMicModeChange={onComposerMicModeChange}
          inputDevices={inputDevices}
          hideSpeakBack={hideSpeakBack}
          speakBackEnabled={speakBackEnabled}
          speakBackPending={speakBackPending}
          onSpeakBackChange={onSpeakBackChange}
          continueListeningEnabled={continueListeningEnabled}
          onContinueListeningChange={onContinueListeningChange}
          pauseAfterHandsFreeTurns={pauseAfterHandsFreeTurns}
          onPauseAfterHandsFreeTurnsChange={onPauseAfterHandsFreeTurnsChange}
          autoSubmitEnabled={autoSubmitEnabled}
          onAutoSubmitChange={onAutoSubmitChange}
          autoSubmitSensitivity={autoSubmitSensitivity}
          onAutoSubmitSensitivityChange={onAutoSubmitSensitivityChange}
          inputDeviceId={inputDeviceId}
          onInputDeviceChange={onInputDeviceChange}
          voiceShortcut={voiceShortcut}
          onVoiceShortcutChange={onVoiceShortcutChange}
        />
      </DialogContent>
    </Dialog>
  );
}
