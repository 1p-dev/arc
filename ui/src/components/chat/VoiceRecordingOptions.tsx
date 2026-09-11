import { useId, useState, type ReactNode } from "react";
import { Gauge, Loader2, Mic, Repeat2, Settings2, Speech } from "lucide-react";

import { Checkbox } from "@/components/ui/checkbox";
import { ComposerActionTooltip } from "@/components/chat/ComposerActionTooltip";
import { MicrophoneSelect } from "@/components/voice/MicrophoneSelect";
import { VoiceShortcutCard } from "@/components/chat/VoiceShortcutCard";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { useAudioInputDevices } from "@/hooks/useAudioInputDevices";
import { useVoiceShortcutSupported } from "@/hooks/useVoiceShortcut";
import {
  AUTO_SUBMIT_SENSITIVITY_OPTIONS,
  type AutoSubmitSensitivity,
} from "@/lib/audio-auto-submit";
import { cn } from "@/lib/utils";
import type { VoiceShortcut } from "@/lib/voice-shortcut";
import { selectorPanelMotion } from "./selectorSource";

interface VoiceRecordingOptionsProps {
  hideSpeakBack?: boolean;
  speakBackEnabled: boolean;
  speakBackPending: boolean;
  onSpeakBackChange: (enabled: boolean) => void;
  continueListeningEnabled: boolean;
  onContinueListeningChange: (enabled: boolean) => void;
  autoSubmitEnabled: boolean;
  onAutoSubmitChange: (enabled: boolean) => void;
  autoSubmitSensitivity: AutoSubmitSensitivity;
  onAutoSubmitSensitivityChange: (sensitivity: AutoSubmitSensitivity) => void;
  inputDeviceId: string;
  onInputDeviceChange: (deviceId: string) => void;
  /** Desktop keyboard shortcut for a voice note. The card only renders where a setter is given. */
  voiceShortcut?: VoiceShortcut | null;
  onVoiceShortcutChange?: (shortcut: VoiceShortcut | null) => void;
}

interface VoiceOptionRowProps {
  id: string;
  icon: ReactNode;
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  pending?: boolean;
  onCheckedChange: (checked: boolean) => void;
}

function VoiceOptionRow({
  id,
  icon,
  title,
  description,
  checked,
  disabled = false,
  pending = false,
  onCheckedChange,
}: VoiceOptionRowProps) {
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;

  return (
    <label
      htmlFor={id}
      className={cn(
        "flex min-h-14 cursor-pointer items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-accent/70",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span id={titleId} className="block text-sm font-medium text-foreground">
          {title}
        </span>
        <span id={descriptionId} className="block text-xs leading-4 text-muted-foreground">
          {description}
        </span>
      </span>
      <span className="relative h-5 w-5 shrink-0">
        <Checkbox
          id={id}
          checked={checked}
          disabled={disabled}
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          onCheckedChange={(next) => onCheckedChange(next === true)}
          className={cn("h-5 w-5 rounded-md", pending && "invisible")}
        />
        {pending ? (
          <Loader2 className="absolute inset-0 h-5 w-5 animate-spin text-muted-foreground" />
        ) : null}
      </span>
    </label>
  );
}

/** Recorder behaviour settings grouped behind one compact action. */
export function VoiceRecordingOptions({
  hideSpeakBack = false,
  speakBackEnabled,
  speakBackPending,
  onSpeakBackChange,
  continueListeningEnabled,
  onContinueListeningChange,
  autoSubmitEnabled,
  onAutoSubmitChange,
  autoSubmitSensitivity,
  onAutoSubmitSensitivityChange,
  inputDeviceId,
  onInputDeviceChange,
  voiceShortcut = null,
  onVoiceShortcutChange,
}: VoiceRecordingOptionsProps) {
  const [open, setOpen] = useState(false);
  const id = useId();
  // The shortcut card sits beside the options rather than under them, so the
  // popover grows wider on desktop and not taller. A phone has no keyboard to
  // bind, so there the card is not rendered at all.
  const shortcutSupported = useVoiceShortcutSupported();
  const showShortcut = shortcutSupported && typeof onVoiceShortcutChange === "function";
  const selectedOption = AUTO_SUBMIT_SENSITIVITY_OPTIONS.find(
    (option) => option.id === autoSubmitSensitivity,
  ) ?? AUTO_SUBMIT_SENSITIVITY_OPTIONS[1];
  // Only subscribed while the panel is open -- a closed picker holds no
  // enumeration or devicechange listener.
  const inputDevices = useAudioInputDevices(open);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <ComposerActionTooltip
        icon={<Settings2 className="h-4 w-4" />}
        title="Voice options"
        description={hideSpeakBack
          ? "Choose how voice messages behave."
          : "Choose how voice messages and spoken replies behave."}
      >
        <PopoverTrigger asChild>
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
        </PopoverTrigger>
      </ComposerActionTooltip>

      <PopoverContent
        side="top"
        align="end"
        arrow
        collisionPadding={8}
        className={cn(
          "w-80 max-w-[calc(100vw-1rem)] p-3",
          showShortcut && "md:w-[30rem]",
          selectorPanelMotion,
        )}
      >
        <div className={cn(showShortcut && "md:grid md:grid-cols-[1fr_auto] md:gap-3")}>
        <div className="min-w-0">
        <div className="flex items-start gap-2.5 px-1">
          <Settings2 className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">Voice options</h3>
            <p className="mt-0.5 text-xs leading-4 text-muted-foreground">
              {hideSpeakBack
                ? "Choose how voice messages behave."
                : "Choose how voice messages and replies behave."}
            </p>
          </div>
        </div>

        <div className="mt-3 space-y-1 border-t pt-2">
          {!hideSpeakBack ? (
            <VoiceOptionRow
              id={`${id}-speak-back`}
              icon={<Speech className="h-4 w-4" />}
              title="Speak back"
              description="Have the agent read replies aloud."
              checked={speakBackEnabled}
              disabled={speakBackPending}
              pending={speakBackPending}
              onCheckedChange={onSpeakBackChange}
            />
          ) : null}
          <VoiceOptionRow
            id={`${id}-continue-listening`}
            icon={<Repeat2 className="h-4 w-4" />}
            title="Continue listening"
            description="Listen again after every agent reply."
            checked={continueListeningEnabled}
            onCheckedChange={onContinueListeningChange}
          />
          <VoiceOptionRow
            id={`${id}-auto-send`}
            icon={<Gauge className="h-4 w-4" />}
            title="Auto send"
            description="Send the recording after you pause."
            checked={autoSubmitEnabled}
            onCheckedChange={onAutoSubmitChange}
          />
        </div>

        {autoSubmitEnabled ? (
          <div className="mt-2 border-t px-1 pt-3">
            <div className="mb-1.5 flex items-center justify-between gap-3">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                Pause before sending
              </span>
              <span className="text-[10px] tabular-nums text-muted-foreground">
                {selectedOption.waitLabel}
              </span>
            </div>
            <div
              className="grid grid-cols-3 gap-1 rounded-lg bg-muted/60 p-1"
              role="group"
              aria-label="Pause before sending"
            >
              {AUTO_SUBMIT_SENSITIVITY_OPTIONS.map((option) => {
                const selected = option.id === autoSubmitSensitivity;
                return (
                  <button
                    key={option.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onAutoSubmitSensitivityChange(option.id)}
                    className={cn(
                      "rounded-md px-1.5 py-1.5 text-xs font-medium transition-colors",
                      selected
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            <p className="mt-2 min-h-8 text-xs leading-4 text-muted-foreground" aria-live="polite">
              {selectedOption.description}
            </p>
          </div>
        ) : null}

        {inputDevices.length > 1 ? (
          <section
            aria-labelledby={`${id}-microphone-title`}
            className="mt-2 animate-in border-t px-1 pt-3 fade-in-0 slide-in-from-bottom-2 duration-200 ease-out motion-reduce:animate-none"
          >
            <div className="mb-2 flex items-start gap-2.5">
              <Mic className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0">
                <p id={`${id}-microphone-title`} className="text-sm font-medium text-foreground">
                  Microphone
                </p>
                <p className="text-xs leading-4 text-muted-foreground">
                  Applies straight away, even mid-recording.
                </p>
              </div>
            </div>
            <MicrophoneSelect
              devices={inputDevices}
              value={inputDeviceId}
              onChange={onInputDeviceChange}
            />
          </section>
        ) : null}
        </div>
        {showShortcut ? (
          <VoiceShortcutCard
            value={voiceShortcut}
            onChange={onVoiceShortcutChange!}
            className="mt-3 w-full md:mt-0 md:w-44"
          />
        ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
