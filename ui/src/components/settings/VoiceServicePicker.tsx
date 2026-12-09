import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { SubsectionHeader } from "@/components/SectionHeader";
import { useGateway } from "@/gateway/hooks";
import { setKindOrder } from "@/gateway/kindLists";
import type { PurposeLists } from "@/gateway/modelPurposesApi";
import { listRowProviderTitle, saveErrorText } from "@/components/settings/model-lists/purposes";
import {
  changedKinds,
  orderWithFirst,
  serviceChoices,
  serviceNow,
  type ServiceLists,
} from "@/components/settings/voice-service";

/**
 * One choice of the service that transcribes voice notes and live dictation, at the top of Admin > Voice >
 * Transcription (T-1207). It owns no setting: it puts the picked provider's rows first on the two lists below it,
 * Transcription models (voice notes) and Listening on calls and live dictation, through the same order write their
 * drag uses, and the lists redraw from the runtime. Only a provider that can serve both is offered; the others are
 * named with why. It writes no switch, so it cannot turn a row on or add spend.
 */
export function VoiceServicePicker({
  transcription,
  callListening,
  loading,
  refresh,
}: {
  transcription: PurposeLists | undefined;
  callListening: PurposeLists | undefined;
  loading: boolean;
  refresh: () => Promise<void>;
}) {
  const gateway = useGateway();
  const headingId = useId();
  const noteId = useId();
  const [busy, setBusy] = useState(false);
  const lists: ServiceLists = useMemo(
    () => ({ transcription, "call-listening": callListening }),
    [transcription, callListening],
  );
  const choices = useMemo(() => serviceChoices(lists, listRowProviderTitle), [lists]);
  const now = useMemo(() => serviceNow(lists, listRowProviderTitle), [lists]);
  const offered = choices.filter((choice) => choice.offered);
  const unavailable = choices.filter((choice) => !choice.offered);

  const pick = async (provider: string) => {
    const kinds = changedKinds(lists, provider);
    if (kinds.length === 0) return;
    setBusy(true);
    try {
      for (const kind of kinds) await setKindOrder(gateway, kind, orderWithFirst(lists[kind], provider));
      await refresh();
    } catch (err) {
      toast.error(saveErrorText("the voice service", err));
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  if (loading || (choices.length === 0 && now.state === "none")) return null;

  return (
    <section aria-labelledby={headingId} className="space-y-3" data-voice-service>
      <SubsectionHeader
        headingId={headingId}
        title="Service for voice notes and dictation"
        description="One choice for both. It puts that service first on the two lists below. Calls listen with the same list as dictation."
      />
      {offered.length > 0 ? (
        <RadioGroup
          aria-labelledby={headingId}
          aria-describedby={noteId}
          value={now.state === "same" ? now.provider : ""}
          onValueChange={(provider) => void pick(provider)}
          disabled={busy}
          className="gap-2"
        >
          {offered.map((choice) => {
            const id = `${headingId}-${choice.provider}`;
            return (
              <label key={choice.provider} htmlFor={id} className="flex items-center gap-2.5 text-sm text-foreground">
                <RadioGroupItem id={id} value={choice.provider} />
                {choice.name}
              </label>
            );
          })}
        </RadioGroup>
      ) : (
        <p className="text-sm text-muted-foreground">
          No connected service can do both voice notes and live dictation right now.
        </p>
      )}
      <p id={noteId} className="text-xs text-muted-foreground" data-voice-service-now={now.state}>
        {now.state === "same"
          ? `Voice notes and live dictation both use ${now.name}.`
          : now.state === "chunked-only"
            ? `Voice notes use ${now.name}. No live service can serve, so live dictation falls back to ${now.name} in short chunks, and calls have nothing to listen with.`
            : now.state === "mixed"
              ? `Voice notes use ${now.byKind.transcription?.name ?? "nothing"}, but live dictation and calls use ${
                  now.byKind["call-listening"]?.name ?? "nothing"
                }.${offered.length > 0 ? " Pick one above to put them on the same service." : ""}`
              : "Nothing can serve voice notes or live dictation right now."}
      </p>
      {unavailable.length > 0 ? (
        <ul className="space-y-0.5 text-xs text-muted-foreground" aria-label="Services not offered" data-voice-service-unavailable>
          {unavailable.map((choice) => (
            <li key={choice.provider}>
              <span className="text-foreground">{choice.name}</span> is not offered. {choice.why}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
