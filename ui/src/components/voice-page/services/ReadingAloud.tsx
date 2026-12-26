import { voiceModelInUse } from "@/components/settings/model-lists/voice-model-rows";
import { providerFor, providerLabel } from "@/components/settings/voice-model-state";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import type { PurposeAnswer, PurposeProvider, PurposeRow } from "@/gateway/modelPurposesApi";
import { VoiceSettingRow } from "../VoiceSettingRow";
import { savedModelNote } from "./service-words";

/** Reading aloud with expression (narration): the model each connected service reads voiceovers and stories with. */
export function ReadingAloud({
  answer,
  saving,
  onPick,
}: {
  answer: PurposeAnswer | undefined;
  saving: boolean;
  onPick: (provider: PurposeProvider, row: PurposeRow) => void;
}) {
  const providers = (answer?.providers ?? []).filter((provider) => providerFor(answer, provider.provider));
  return (
    <>
      {providers.map((provider) => {
        const name = providerLabel(provider);
        const inUse = voiceModelInUse(provider);
        const note = savedModelNote(answer, provider.provider);
        return (
          <VoiceSettingRow
            key={provider.provider}
            name={`narration-${provider.provider}`}
            title="Reading aloud with expression"
            help={
              <>
                The {name} model for voiceovers and stories.
                {note ? <span className="block">{note}</span> : null}
              </>
            }
            control={
              <Select
                value={inUse?.id ?? ""}
                disabled={saving}
                onValueChange={(id) => {
                  const row = provider.rows.find((entry) => entry.id === id);
                  if (row) onPick(provider, row);
                }}
              >
                <SelectTrigger
                  aria-label={`Model for reading aloud with expression on ${name}`}
                  className="h-8 w-52 max-w-full text-xs [@media(pointer:coarse)]:h-11"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {provider.rows.map((row) => (
                    <SelectItem key={row.id} value={row.id}>
                      {row.name}
                      {row.id === provider.default ? " (default)" : ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
        );
      })}
    </>
  );
}
