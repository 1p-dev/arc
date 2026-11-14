import type { ReactNode } from "react";
import type { PurposeAnswer, PurposeProvider, PurposeRow } from "@/gateway/modelPurposesApi";
import { VoiceModelButton } from "@/components/settings/model-lists/VoiceModelButton";
import { liveCallSpeech } from "@/components/settings/model-lists/voice-model-rows";
import { providerFor, providerLabel, type VoicePurpose } from "@/components/settings/voice-model-state";
import { Notice, NoticeText } from "@/components/ui/notice";

/** What the Voice Models tabs draw around their lists: a saved pick that changed, and one model per provider under a list. */

/** What each provider's saved pick turned into, where it is not simply in use. */
export function SavedPickNotes({ answers }: { answers: Array<PurposeAnswer | undefined> }) {
  const notes = answers.flatMap((answer) =>
    (answer?.providers ?? []).flatMap((provider) => {
      const current = provider.current;
      if (!current || current.status === "current") return [];
      const row = provider.rows.find((entry) => entry.id === current.row);
      return [
        current.status === "replaced"
          ? `${providerLabel(provider)}: the saved ${current.saved} was replaced by ${row?.name ?? current.row}.`
          : `${providerLabel(provider)}: the saved ${current.saved} is no longer offered for this, so ${row?.name ?? "the default"} is used.`,
      ];
    }),
  );
  if (notes.length === 0) return null;
  return (
    <Notice tone="warning" accent>
      <NoticeText>
        <ul className="space-y-1">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </NoticeText>
    </Notice>
  );
}

/**
 * Where a provider's voice model is one a live call cannot stream, so its
 * calls speak with another (`liveCallSpeech`): on Speech, that the model is
 * for spoken replies only; on Live calls, why a call speaks with another.
 */
export function LiveCallSpeechNotes({ answer, tab }: { answer: PurposeAnswer | undefined; tab: "speech" | "calls" }) {
  const notes = (answer?.providers ?? []).flatMap((provider) => {
    if (!providerFor(answer, provider.provider)) return [];
    const { row, replaced } = liveCallSpeech(provider);
    if (!replaced) return [];
    const name = providerLabel(provider);
    const calls = row ? `so its calls speak with ${row.name}` : "and none of its models can, so its calls cannot speak";
    return [
      tab === "speech"
        ? `${name} speaks replies with ${replaced.name}. A live call cannot stream it, ${calls}.`
        : `On Speech, ${name} speaks with ${replaced.name}, which a live call cannot stream, ${calls}.`,
    ];
  });
  if (notes.length === 0) return null;
  return (
    <Notice data-live-call-speech={tab}>
      <NoticeText>
        <ul className="space-y-1">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </NoticeText>
    </Notice>
  );
}

/** Under a list: one model per provider with an account, for a job the list's order does not choose (narration, Fast voice). */
export function PerProviderPicks({
  id,
  title,
  description,
  label,
  purpose,
  answer,
  saving,
  onPick,
}: {
  id: string;
  title: string;
  description: ReactNode;
  label: string;
  purpose: VoicePurpose;
  answer: PurposeAnswer | undefined;
  saving: string | null;
  onPick: (purpose: VoicePurpose, provider: PurposeProvider, row: PurposeRow) => void;
}) {
  const providers = (answer?.providers ?? []).filter((provider) => providerFor(answer, provider.provider));
  return (
    <section className="space-y-3" aria-labelledby={id} data-voice-picks={purpose}>
      <div>
        <h2 id={id} className="text-base font-semibold">
          {title}
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      </div>
      {providers.length === 0 ? (
        <p className="text-sm text-muted-foreground">No connected voice provider offers a model for this.</p>
      ) : (
        <ul className="divide-y divide-border rounded-2xl bg-card shadow-surface">
          {providers.map((provider) => (
            <li key={provider.provider} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-4 py-2.5 text-sm">
              <span className="font-medium">{providerLabel(provider)}</span>
              <VoiceModelButton
                label={label}
                providerName={providerLabel(provider)}
                provider={provider}
                saving={saving !== null}
                onPick={(row) => onPick(purpose, provider, row)}
              />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
