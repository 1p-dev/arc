import { voiceUseLabels } from "./voice-uses";

/**
 * "Used for" under a row of a voice list on Admin › Voice Models (Speech,
 * Transcription, Live calls): the voice functions the row's provider or model
 * serves, the runtime's answer. A row no function can use is no row of its
 * list, so a row without uses draws nothing here.
 */
export function VoiceUsedFor({ uses }: { uses: readonly string[] | undefined }) {
  const labels = voiceUseLabels(uses);
  if (labels.length === 0) return null;
  return (
    <p className="text-xs text-muted-foreground" data-used-for={uses?.join(" ")}>
      Used for: {labels.join(", ")}
    </p>
  );
}
