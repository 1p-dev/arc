import { useId, type ReactNode } from "react";
import { Gauge, Loader2, Mic, Repeat2, Speech } from "lucide-react";

import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { Checkbox } from "@/components/ui/checkbox";
import { MicrophoneSelect } from "@/components/voice/MicrophoneSelect";
import { VoiceShortcutOption } from "@/components/chat/VoiceShortcutOption";
import type { useAudioInputDevices } from "@/hooks/useAudioInputDevices";
import { useVoiceShortcutSupported } from "@/hooks/useVoiceShortcut";
import { AUTO_SUBMIT_SENSITIVITY_OPTIONS, type AutoSubmitSensitivity } from "@/lib/audio-auto-submit";
import { cn } from "@/lib/utils";
import type { VoiceShortcut } from "@/lib/voice-shortcut";

/**
 * Where the body is drawn: `panel`, the Voice options dialog beside the chat input (icon tiles, the checkbox at the
 * row's end, two columns on a desktop); `rows`, a Chat settings tab, as the house's settings rows on one surface (the
 * name and what it does at the left, the control at the right, as `ChatWideSettingRow` lays a row out), so its
 * controls line up with the rows it shares the surface with.
 */
export type VoiceOptionsLayout = "panel" | "rows";

/** The house's settings row text, as `ChatWideSettingRow` sets it. */
const ROW_TITLE_CLASS = "block text-sm font-medium leading-5 text-foreground";
const ROW_HELP_CLASS = "mt-0.5 block max-w-[30rem] text-xs leading-[18px] text-muted-foreground";

interface VoiceOptionRowProps {
  id: string;
  icon: ReactNode;
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  pending?: boolean;
  onCheckedChange: (checked: boolean) => void;
  layout: VoiceOptionsLayout;
  /** What belongs to the row under it (Auto send's pause), in the rows layout. */
  children?: ReactNode;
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
  layout,
  children,
}: VoiceOptionRowProps) {
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;
  const rows = layout === "rows";

  const label = (
    <label
      htmlFor={id}
      className={cn(
        rows
          ? "flex min-w-0 cursor-pointer items-center justify-between gap-x-6"
          : "flex min-h-14 cursor-pointer items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-accent/70",
        disabled && "cursor-not-allowed opacity-60",
      )}
    >
      {rows ? null : (
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span id={titleId} className={rows ? ROW_TITLE_CLASS : "block text-sm font-medium text-foreground"}>
          {title}
        </span>
        <span id={descriptionId} className={rows ? ROW_HELP_CLASS : "block text-xs leading-4 text-muted-foreground"}>
          {description}
        </span>
      </span>
      <span className="relative h-5 w-5 shrink-0" data-voice-option-control>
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
  if (!rows) return label;
  return (
    <div data-voice-option-row className="min-w-0 px-5 py-4">
      {label}
      {children ? <div className="mt-3">{children}</div> : null}
    </div>
  );
}

/** Auto send's pause before sending: three choices and what the chosen one does. */
function PauseBeforeSending({
  sensitivity,
  onChange,
  className,
}: {
  sensitivity: AutoSubmitSensitivity;
  onChange: (sensitivity: AutoSubmitSensitivity) => void;
  className?: string;
}) {
  const selectedOption =
    AUTO_SUBMIT_SENSITIVITY_OPTIONS.find((option) => option.id === sensitivity) ?? AUTO_SUBMIT_SENSITIVITY_OPTIONS[1];
  return (
    <div className={className}>
      <div className="mb-1.5 flex items-center justify-between gap-3">
        <span className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
          Pause before sending
        </span>
        <span className="text-[10px] tabular-nums text-muted-foreground">{selectedOption.waitLabel}</span>
      </div>
      <div className="grid grid-cols-3 gap-1 rounded-lg bg-muted/60 p-1" role="group" aria-label="Pause before sending">
        {AUTO_SUBMIT_SENSITIVITY_OPTIONS.map((option) => {
          const selected = option.id === sensitivity;
          return (
            <button
              key={option.id}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(option.id)}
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
  );
}

/** The microphone a voice note records from, chosen from those the browser lists. */
function MicrophoneOption({
  id,
  devices,
  value,
  onChange,
  layout,
}: {
  id: string;
  devices: ReturnType<typeof useAudioInputDevices>;
  value: string;
  onChange: (deviceId: string) => void;
  layout: VoiceOptionsLayout;
}) {
  const titleId = `${id}-microphone-title`;
  if (layout === "rows") {
    return (
      <section aria-labelledby={titleId} data-voice-option-row className="min-w-0 px-5 py-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1 basis-60">
            <p id={titleId} className={ROW_TITLE_CLASS}>
              Microphone
            </p>
            <p className={ROW_HELP_CLASS}>Applies straight away, even mid-recording.</p>
          </div>
          <MicrophoneSelect devices={devices} value={value} onChange={onChange} className="w-60 max-w-full" />
        </div>
      </section>
    );
  }
  return (
    <section
      aria-labelledby={titleId}
      className="animate-in rounded-lg px-2 py-2 fade-in-0 slide-in-from-bottom-2 duration-200 ease-out motion-reduce:animate-none"
    >
      <div className="mb-2 flex items-start gap-3">
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Mic className="h-4 w-4" />
        </span>
        <div className="min-w-0">
          <p id={titleId} className="text-sm font-medium text-foreground">
            Microphone
          </p>
          <p className="text-xs leading-4 text-muted-foreground">Applies straight away, even mid-recording.</p>
        </div>
      </div>
      <MicrophoneSelect devices={devices} value={value} onChange={onChange} />
    </section>
  );
}

export interface VoiceOptionsBodyProps {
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
  /** The microphones, which the parent lists while it is open (`useAudioInputDevices`). */
  inputDevices: ReturnType<typeof useAudioInputDevices>;
  inputDeviceId: string;
  onInputDeviceChange: (deviceId: string) => void;
  /** Desktop keyboard shortcut for a voice note. The row only renders where a setter is given. */
  voiceShortcut?: VoiceShortcut | null;
  onVoiceShortcutChange?: (shortcut: VoiceShortcut | null) => void;
  /** Where it is drawn (`VoiceOptionsLayout`); the dialog beside the chat input by default. */
  layout?: VoiceOptionsLayout;
  /** Rows of the host's own on the same surface, after these (the playback speed), in the rows layout. */
  children?: ReactNode;
}

/**
 * The voice message options themselves: Speak back, Continue listening, Auto send and its pause, the shortcut and the
 * microphone. One body for both of its homes, the Voice options dialog beside the chat input (`VoiceRecordingOptions`)
 * and Chat settings › All chats › Voice › Voice messages (Frank, 2026-11-16: "we need the voice message settings (the
 * whole thing) in the voice settings for chat modal too"), so the two never drift: two equal columns on desktop (the
 * toggles left, the shortcut and the microphone right), one column on a small screen.
 */
export function VoiceOptionsBody({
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
  inputDevices,
  inputDeviceId,
  onInputDeviceChange,
  voiceShortcut = null,
  onVoiceShortcutChange,
  layout = "panel",
  children,
}: VoiceOptionsBodyProps) {
  const id = useId();
  // A phone has no keyboard to bind, so there the shortcut row is not rendered at all.
  const shortcutSupported = useVoiceShortcutSupported();
  const showShortcut = shortcutSupported && typeof onVoiceShortcutChange === "function";
  const showMicrophone = inputDevices.length > 1;
  const twoColumn = layout === "panel" && (showShortcut || showMicrophone);
  const rows = layout === "rows";

  const toggles = (
    <>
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
          layout={layout}
        />
      ) : null}
      <VoiceOptionRow
        id={`${id}-continue-listening`}
        icon={<Repeat2 className="h-4 w-4" />}
        title="Continue listening"
        description="Listen again after every agent reply."
        checked={continueListeningEnabled}
        onCheckedChange={onContinueListeningChange}
        layout={layout}
      />
      <VoiceOptionRow
        id={`${id}-auto-send`}
        icon={<Gauge className="h-4 w-4" />}
        title="Auto send"
        description="Send the recording after you pause."
        checked={autoSubmitEnabled}
        onCheckedChange={onAutoSubmitChange}
        layout={layout}
      >
        {rows && autoSubmitEnabled ? (
          <PauseBeforeSending
            sensitivity={autoSubmitSensitivity}
            onChange={onAutoSubmitSensitivityChange}
            className="max-w-sm"
          />
        ) : null}
      </VoiceOptionRow>
      {!rows && autoSubmitEnabled ? (
        <PauseBeforeSending
          sensitivity={autoSubmitSensitivity}
          onChange={onAutoSubmitSensitivityChange}
          className="mt-1 border-t px-1 pt-3"
        />
      ) : null}
    </>
  );
  const shortcut = showShortcut ? (
    <VoiceShortcutOption value={voiceShortcut} onChange={onVoiceShortcutChange!} layout={layout} />
  ) : null;
  const microphone = showMicrophone ? (
    <MicrophoneOption
      id={id}
      devices={inputDevices}
      value={inputDeviceId}
      onChange={onInputDeviceChange}
      layout={layout}
    />
  ) : null;

  if (rows) {
    return (
      <div data-testid="voice-options-body" data-layout="rows" className={SECTION_LIST_CLASS}>
        {toggles}
        {shortcut}
        {microphone}
        {children}
      </div>
    );
  }

  return (
    <div
      data-testid="voice-options-body"
      data-layout={twoColumn ? "two-column" : "single"}
      className={cn("mt-3 border-t pt-2", twoColumn && "md:grid md:grid-cols-2 md:gap-x-6")}
    >
      <div className="space-y-1">{toggles}</div>
      {twoColumn ? (
        <div className="mt-2 space-y-1 border-t pt-2 md:mt-0 md:border-t-0 md:pt-0">
          {shortcut}
          {microphone}
        </div>
      ) : null}
    </div>
  );
}
