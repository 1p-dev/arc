import type { ReactNode } from "react";
import { useRowAccountTests } from "@/components/account-test/useRowAccountTests";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { shownListRows } from "@/components/settings/model-lists/kind-rows";
import { VoiceModelButton } from "@/components/settings/model-lists/VoiceModelButton";
import { voiceModelInUse } from "@/components/settings/model-lists/voice-model-rows";
import { providerFor, providerLabel, type useVoiceModels, type VoicePurpose } from "@/components/settings/voice-model-state";
import { VoiceServicePicker } from "@/components/settings/VoiceServicePicker";
import type { PurposeListRow, PurposeLists } from "@/gateway/modelPurposesApi";
import { ReadingAloud } from "./ReadingAloud";
import { callModelNote, savedModelNote, speechUse } from "./service-words";

/**
 * What stands behind each Change on Services: the runtime's own lists (`models.purposes`), drawn by the list every
 * routing page draws, so a move, a switch, Test, Allow and Turned off write and ask exactly as they do there.
 */

export type VoiceModelsState = ReturnType<typeof useVoiceModels>;

function useCommon(state: VoiceModelsState) {
  return {
    flush: true,
    rightNow: false,
    loading: state.loading && !state.purposes,
    error: state.error,
    refresh: state.refresh,
  } as const;
}

/** Lines under a row's name; none draws nothing. */
function lines(...parts: ReactNode[]): ReactNode {
  const shown = parts.filter(Boolean);
  return shown.length > 0 ? shown.map((part, index) => <div key={index}>{part}</div>) : null;
}

/** The row that carries its service's one model choice: the model in use, else the service's first row on the list. */
function carriesModel(lists: PurposeLists | undefined, row: PurposeListRow, inUse: string | undefined): boolean {
  const mine = shownListRows(lists).filter((entry) => entry.row.provider === row.provider);
  return (mine.find((entry) => entry.row.id === inUse) ?? mine[0])?.row.key === row.key;
}

function PartHeading({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="px-5 pt-4">
      <h3 className="text-sm font-semibold text-foreground">{title}</h3>
      <p className="mt-0.5 max-w-[36rem] text-xs leading-[18px] text-muted-foreground">{children}</p>
    </div>
  );
}

/** What speaks: the services in order, each with the one model it speaks with, and the model for reading with expression. */
export function SpeaksLists({ state }: { state: VoiceModelsState }) {
  const common = useCommon(state);
  const tests = useRowAccountTests();
  const speech = state.purposes?.purposes.speech;
  return (
    <>
      <KindLists
        {...common}
        kind="spoken-replies"
        lists={speech?.lists}
        what="what speaks"
        use="Spoken replies"
        label="Speech services"
        automaticHeading="Order"
        automaticHint="The first that can speak does. Drag to change it."
        pickedHint="Never used by itself. An agent whose voice is here still speaks."
        rowUse={speechUse}
        renderStatus={(row) =>
          lines(
            callModelNote(speech, row.provider),
            savedModelNote(speech, row.provider),
            tests.status(row),
          )
        }
        renderControls={(row) => {
          const provider = providerFor(speech, row.provider);
          return (
            <>
              {provider ? (
                <VoiceModelButton
                  label="Voice model"
                  providerName={row.name}
                  provider={provider}
                  saving={state.saving !== null}
                  onPick={(model) => state.pick("speech", provider, model)}
                />
              ) : null}
              {tests.controls(row)}
            </>
          );
        }}
      />
      <ReadingAloud
        answer={state.purposes?.purposes.narration}
        saving={state.saving !== null}
        onPick={(provider, model) => state.pick("narration", provider, model)}
      />
    </>
  );
}

/** What turns speech into text: one choice for both uses, then the order of each. */
export function TextLists({ state }: { state: VoiceModelsState }) {
  const common = useCommon(state);
  const tests = useRowAccountTests();
  const transcription = state.purposes?.purposes.transcription;
  const listening = state.purposes?.purposes["realtime-transcription"];
  return (
    <>
      <div className="px-5 py-4 empty:hidden">
        <VoiceServicePicker
          transcription={transcription?.lists}
          callListening={listening?.lists}
          loading={common.loading}
          refresh={state.refresh}
        />
      </div>
      <section aria-label="Voice notes">
        <PartHeading title="Voice notes">
          Voice notes, recordings and audio files in chats. A transcriber installed on this machine, such as Whisper,
          takes Discord voice channels and the mention check on group voice notes first.
          {transcription?.custom
            ? " This installation also lists transcribers of its own in its config, and they run before these there."
            : ""}
        </PartHeading>
        <KindLists
          {...common}
          kind="transcription"
          lists={transcription?.lists}
          what="what turns voice notes into text"
          use="Transcription"
          label="Voice note models"
          automaticHeading="Order"
          automaticHint="The first that can serve does. Drag to change it."
          renderStatus={(row) => lines(tests.status(row))}
          renderControls={tests.controls}
        />
      </section>
      <section aria-label="Dictation and calls">
        <PartHeading title="Dictation and calls">
          What you dictate in the chat box, and what a standard call hears. A call stays on the service it started with.
          Phone lines always listen with OpenAI.
        </PartHeading>
        <KindLists
          {...common}
          kind="call-listening"
          lists={listening?.lists}
          what="what listens to dictation and calls"
          use="Live calls"
          label="Dictation and call models"
          automaticHeading="Order"
          automaticHint="The first that can serve does. Drag to change it."
          pickedHint="Never used by itself. An agent that listens with it still does."
          renderStatus={(row) => {
            const inUse = modelInUse(state, "realtime-transcription", row.provider);
            return lines(
              carriesModel(listening?.lists, row, inUse) && savedModelNote(listening, row.provider),
            );
          }}
          renderControls={(row) => {
            const provider = providerFor(listening, row.provider);
            if (!provider || !carriesModel(listening?.lists, row, voiceModelInUse(provider)?.id)) return null;
            return (
              <VoiceModelButton
                label="Listens with"
                showLabel
                providerName={providerLabel(provider)}
                provider={provider}
                saving={state.saving !== null}
                onPick={(model) => state.pick("realtime-transcription", provider, model)}
              />
            );
          }}
        />
      </section>
    </>
  );
}

function modelInUse(state: VoiceModelsState, purpose: VoicePurpose, provider: string): string | undefined {
  const entry = providerFor(state.purposes?.purposes[purpose], provider);
  return entry ? voiceModelInUse(entry)?.id : undefined;
}

/** Fast calls: the live models in order. */
export function FastCallLists({ state }: { state: VoiceModelsState }) {
  const common = useCommon(state);
  const realtime = state.purposes?.purposes["realtime-voice"];
  return (
    <KindLists
      {...common}
      kind="realtime"
      lists={realtime?.lists}
      what="the live models"
      use="Live calls"
      label="Live models"
      automaticHeading="Order"
      automaticHint="A fast call runs on the first that can serve, and stays on it."
      pickedHint="Never used by itself. An agent whose voice on fast calls is here still uses it."
      renderStatus={(row) =>
        lines(
          carriesModel(realtime?.lists, row, modelInUse(state, "realtime-voice", row.provider)) &&
            savedModelNote(realtime, row.provider),
        )
      }
    />
  );
}

/** The services allowed on calls: a switch for each, for every step of a call. Their order decides nothing. */
export function AllowedOnCallsLists({ state }: { state: VoiceModelsState }) {
  const common = useCommon(state);
  const tests = useRowAccountTests();
  return (
    <KindLists
      {...common}
      kind="live-voice"
      ordered={false}
      lists={state.purposes?.liveVoice?.lists}
      what="the services allowed on calls"
      use="Live calls"
      label="Services allowed on calls"
      automaticHeading="Allowed"
      automaticHint="Any call may use these, in the orders above."
      pickedHeading="Only for an agent whose voice is there"
      pickedHint="No other call uses these."
      renderStatus={(row) => lines(tests.status(row))}
      renderControls={tests.controls}
    />
  );
}
