import { useState } from "react";
import { Loader2, X } from "lucide-react";
import { FRAME_PHONE } from "@/components/chat-settings/frame-layout";
import { PANEL_BAND_BUTTON } from "@/components/panels/panel-controls-slot";
import { SECTION_LIST_CLASS } from "@/components/SectionHeader";
import { ShellTouchReach } from "@/components/shell/corner-segments";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup } from "@/components/ui/radio-group";
import { useSurface } from "@/hooks/use-surface";
import { cn } from "@/lib/utils";
import { changedWithProvider, clearedWithStandardVoice } from "./agent-voice-words";
import type { AgentVoiceNow } from "./useAgentVoiceNow";
import { useStandardVoiceChoice } from "./useStandardVoiceChoice";
import { useVoiceSample } from "./useVoiceSample";
import { VoiceChoiceRow } from "./VoiceChoiceRow";
import { VoiceLibrary } from "./VoiceLibrary";

/** The first choice's value; no provider's voice id holds a colon. */
const STANDARD = "standard:";

const FRAME_DESKTOP =
  "flex h-[min(42.5rem,calc(100dvh-6rem))] max-h-none w-[min(40rem,calc(100vw-4rem))] max-w-none flex-col gap-0 overflow-hidden rounded-[20px] border-0 bg-background p-0 shadow-floating sm:rounded-[20px]";

/**
 * The list of voices an agent can have, over whatever opened it (the Voice page, the agent's page, Chat settings):
 * Standard voice first, then a provider's voices to search, filter and hear. Nothing is saved until the button names the
 * chosen voice and is pressed.
 */
export function ChangeVoiceDialog({
  agentName,
  now,
  open,
  onOpenChange,
}: {
  agentName: string;
  now: AgentVoiceNow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const desktop = useSurface().desktop;
  const setOpen = (next: boolean) => {
    // A look at another provider's voices ends with the window.
    if (!next) now.voice.showOwnProvider();
    onOpenChange(next);
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        showCloseButton={false}
        safeArea={desktop ? undefined : "foot"}
        className={desktop ? FRAME_DESKTOP : FRAME_PHONE}
        data-change-voice
        data-assist-surface={`Voice › ${agentName}’s voice`}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 px-6 pt-5">
          <div className="min-w-0">
            <DialogTitle className="text-xl font-semibold leading-8 text-foreground">{agentName}’s voice</DialogTitle>
            <DialogDescription className="text-xs leading-4 text-muted-foreground">
              {now.fastCalls === undefined
                ? "For this agent, in every chat."
                : now.fastCalls
                  ? "For its spoken replies, in every chat. Its fast calls have a voice of their own."
                  : "For its spoken replies and calls, in every chat."}
            </DialogDescription>
          </div>
          <DialogClose asChild>
            <button type="button" aria-label="Close" className={cn(PANEL_BAND_BUTTON, "relative")}>
              <X aria-hidden="true" className="h-4 w-4" />
              <ShellTouchReach />
            </button>
          </DialogClose>
        </div>
        <ChangeVoiceBody now={now} onDone={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

/** The choice and its button. Mounted with the window, so each opening starts from the voice in use. */
function ChangeVoiceBody({ now, onDone }: { now: AgentVoiceNow; onDone: () => void }) {
  const { voice } = now;
  const standard = useStandardVoiceChoice(now);
  const { config, ownVoice, saving } = voice;
  const current = ownVoice ? (config.ttsVoiceId ?? "") : STANDARD;
  const [chosen, setChosen] = useState(current);
  const player = useVoiceSample();

  const chosenVoice = voice.voices.find((entry) => entry.voiceId === chosen);
  const changed = chosen !== current && (chosen === STANDARD || Boolean(chosenVoice));
  const alsoChanges = !changed
    ? undefined
    : chosen === STANDARD
      ? clearedWithStandardVoice(config)
      : changedWithProvider(config, voice.provider, now.speaksOn);

  const save = async () => {
    const saved = chosen === STANDARD ? await voice.followLists() : await voice.saveVoice(chosen);
    if (saved) onDone();
  };

  return (
    <>
      <RadioGroup
        aria-label="Voice"
        value={chosen}
        onValueChange={setChosen}
        disabled={saving}
        className="flex min-h-0 flex-1 flex-col gap-3 px-6 pt-4"
      >
        <div className={cn(SECTION_LIST_CLASS, "shrink-0 overflow-hidden")}>
          <VoiceChoiceRow
            value={STANDARD}
            name="Standard voice"
            line={standard.line}
            selected={chosen === STANDARD}
            sample={standard.sample}
            player={player}
          />
        </div>
        <VoiceLibrary
          voice={voice}
          chosen={chosen}
          player={player}
          onProvider={(provider) => {
            player.stop();
            // A voice is its provider's: another list starts again from the voice in use.
            if (chosen !== STANDARD) setChosen(current);
            voice.chooseProvider(provider);
          }}
        />
      </RadioGroup>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-4 gap-y-2 border-t border-border px-6 py-3">
        {alsoChanges ? (
          <p role="status" data-also-changes className="min-w-0 flex-1 basis-60 text-xs leading-[18px] text-muted-foreground">
            {alsoChanges}
          </p>
        ) : null}
        <div className="flex min-w-0 items-center gap-2">
          <Button type="button" variant="ghost" className="h-9" onClick={onDone}>
            Cancel
          </Button>
          <Button type="button" className="h-9 min-w-0" disabled={!changed || saving} onClick={() => void save()}>
            {saving ? <Loader2 aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin" /> : null}
            <span className="truncate">
              {!changed ? "Use this voice" : chosen === STANDARD ? "Use standard voice" : `Use ${chosenVoice?.name}`}
            </span>
          </Button>
        </div>
      </div>
    </>
  );
}
