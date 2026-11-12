import { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { resolveProviderFamily } from "@/components/modelProviders";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useModelPurposes, type PurposeAnswer, type PurposeProvider, type PurposeRow } from "@/gateway/modelPurposesApi";
import { ModelChoiceList, type ModelChoicePick } from "@/components/settings/model-lists/ModelChoiceList";
import { testEmbeddingModel } from "@/components/settings/model-lists/embedding-model-test";
import { NOT_USABLE_TEST_REASON } from "@/components/settings/model-lists/model-test";
import { ModelTestLine, type ModelTestState } from "@/components/settings/model-lists/ModelTestLine";
import {
  choiceKey,
  patchConfig,
  purposeGroups,
  saveErrorText,
  savedProvider,
  selectedChoice,
  settingProviderId,
} from "@/components/settings/model-lists/purposes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";

// Embedding Models: this installation's default embedding model, the one that
// turns text into embeddings so it can be compared by meaning. The code keeps
// its old name ("memory"), as does the setting it writes,
// `agents.defaults.memorySearch.{provider, model}`. Its rows, default and saved
// choice are the runtime's (`models.purposes`, `embedding`).
//
// What reads the setting (traced 2026-09-25): only the runtime's built-in
// index, which nothing in an agent's ordinary work uses. Player One switches the
// memory_search tools off, and agents search through Fold, which embeds on its
// own server. So the page claims no search, and a pick saves at once: there is
// no rebuild to warn about.
//
// Each card carries a Test button: one tiny embedding request to that model on
// its provider's connection (`embedding.probe`), answered with the model, the
// vector's length and the time, or the reason it could not embed. A test writes
// nothing and does not choose the model.
//
// FOLLOW-UP: the health line makes one paid embed call on every page load
// (`doctor.memory.status` probes the model with "ping"). A check the operator
// asks for, or a cached answer, would cost less.

type EmbeddingHealth = {
  /** The model the runtime embeds with now, as it resolves the setting. */
  model?: string;
  /**
   * `unavailable`: why there is no embedding provider, as a value. Memory search
   * embeds on a provider's connection only, so each reason is fixed on Providers.
   */
  embedding: { ok: boolean; error?: string; unavailable?: { reason: string; provider?: string } };
};

type EmbeddingConfig = {
  provider?: string;
  model?: string;
  outputDimensionality?: number;
};

type ConfigPayload = {
  config?: {
    agents?: {
      defaults?: { memorySearch?: EmbeddingConfig };
    };
  };
};

const EMBEDDING_MODELS_ASSIST_DEF = defineAssist({
  id: "settings-memory-models",
  title: "Embedding Models",
  coverage: {
    level: "partial",
    notes:
      "The assistant can explain embedding models and recommend one; choosing the installation's embedding model " +
      "is the operator's pick on this page (one config setting), and Test checks that a model embeds right now.",
  },
  summary:
    "Admin → Embedding Models: pick this installation's default embedding model, the model that turns text into " +
    "embeddings (lists of numbers that let text be compared by meaning), from the embedding models of connected " +
    "providers (plus Automatic). A pick saves at once. Embeddings made with one model can't be compared with " +
    "another's, so anything already embedded is embedded again after a change. Each model has a Test button that " +
    "sends it one tiny request and shows the model, the vector's length and the time, or why it could not embed.",
  skills: ["ui-embedding-models"],
  panel: {
    autoOpen: true,
    title: "Embedding Models",
    placeholder: "Ask about embedding models…",
    greeting: "I can explain what an embedding model does, and how the ones you can pick here differ.",
  },
  prompts: [
    {
      id: "explain-embedding-model",
      label: "Should I change my embedding model?",
      prompt:
        "Explain what an embedding model does, how the ones I can pick here differ (cost, languages, what they " +
        "embed besides text), and what changing mine would mean.",
    },
  ],
});

function providerLabel(provider: Pick<PurposeProvider, "provider" | "label">): string {
  return provider.label ?? resolveProviderFamily(provider.provider).label;
}

const INPUT_WORDS: Record<string, string> = {
  image: "images",
  audio: "audio",
  video: "video",
  document: "documents",
};

/** "3,072 dimensions", and what it embeds besides text. */
function embeddingFacts(row: PurposeRow): string[] {
  const facts: string[] = [];
  if (row.dimensions) facts.push(`${row.dimensions.toLocaleString("en-GB")} dimensions`);
  const media = (row.input ?? []).filter((kind) => kind !== "text").map((kind) => INPUT_WORDS[kind] ?? kind);
  if (media.length > 0) facts.push(`Also ${media.join(", ")}`);
  return facts;
}

/** The row a pick or the saved choice names. */
function rowFor(answer: PurposeAnswer | undefined, choice: { provider: string; id: string } | null) {
  if (!choice) return undefined;
  const provider = answer?.providers.find((entry) => entry.provider === choice.provider);
  const row = provider?.rows.find((entry) => entry.id === choice.id);
  return provider && row ? { provider, row } : undefined;
}

function useEmbeddingState() {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [health, setHealth] = useState<EmbeddingHealth | null>(null);
  const [config, setConfig] = useState<ConfigPayload["config"] | null>(null);

  const load = useCallback(async () => {
    if (status !== "connected") return;
    const [healthRes, configRes] = await Promise.all([
      gw.request("doctor.memory.status", {}),
      gw.request("config.get", {}),
    ]);
    if (healthRes.ok) setHealth(healthRes.payload as EmbeddingHealth);
    if (configRes.ok) setConfig((configRes.payload as ConfigPayload).config ?? {});
  }, [gw, status]);

  useEffect(() => {
    void load();
  }, [load]);

  return { health, config, reload: load };
}

export function MemoryModelsSection() {
  useAssistDefinition(EMBEDDING_MODELS_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  const { health, config, reload } = useEmbeddingState();
  const [saving, setSaving] = useState<string | null>(null);
  // Each card's last Test, by `provider/model`.
  const [tests, setTests] = useState<Record<string, ModelTestState>>({});

  const answer = purposes?.purposes.embedding;
  const groups = useMemo(() => {
    const all = purposeGroups(answer, { facts: embeddingFacts });
    return [...all.filter((group) => group.usable), ...all.filter((group) => !group.usable)];
  }, [answer]);
  const saved = savedProvider(answer);
  const configured = config?.agents?.defaults?.memorySearch;
  const currentName = rowFor(answer, selectedChoice(answer))?.row.name ?? health?.model ?? "The embedding model";

  const pick = useCallback(
    async (choice: ModelChoicePick | null) => {
      const current = selectedChoice(answer);
      // Picking what is already in use changes nothing, so it writes nothing.
      if (!choice && current === null && !answer?.custom) return;
      if (choice && current?.provider === choice.group.provider && current.id === choice.row.id) return;
      const target = choice ? rowFor(answer, { provider: choice.group.provider, id: choice.row.id }) : undefined;
      if (choice && !target) return;
      setSaving(target ? `${target.provider.provider}/${target.row.id}` : "automatic");
      try {
        const memorySearch = !target
          ? { provider: null, model: null, outputDimensionality: null }
          : {
              provider: settingProviderId(target.provider),
              model: target.row.id,
              // A length the new model cannot be asked for goes; one it offers stays.
              ...(configured?.outputDimensionality !== undefined &&
              !(target.row.dimensionOptions ?? []).includes(configured.outputDimensionality)
                ? { outputDimensionality: null }
                : {}),
            };
        await patchConfig(gw, { agents: { defaults: { memorySearch } } });
        await Promise.all([refresh(), reload()]);
        toast.success(target ? `Embedding model set to ${target.row.name}` : "Embedding model set to automatic");
      } catch (err) {
        toast.error(saveErrorText("the embedding model", err));
      } finally {
        setSaving(null);
      }
    },
    [answer, configured, gw, refresh, reload],
  );

  const test = useCallback(
    async (choice: ModelChoicePick) => {
      const ref = choiceKey(choice.group.provider, choice.row.id);
      setTests((prev) => ({ ...prev, [ref]: { status: "testing" } }));
      const outcome = await testEmbeddingModel(gw, choice.group.provider, choice.row.id);
      setTests((prev) => ({ ...prev, [ref]: outcome }));
    },
    [gw],
  );

  return (
    <section className="space-y-4" aria-label="Embedding models">
      <p className="text-sm text-muted-foreground">
        Embeddings made with one model can't be compared with another's, so anything already embedded is embedded
        again after a change. Agents with their own embedding setting keep theirs.
      </p>
      {health && !health.embedding.ok && health.embedding.unavailable ? (
        <Notice tone="warning" accent>
          <NoticeText>
            {health.embedding.error ?? "No embedding provider is connected, so memory search matches by text only."}{" "}
            <Link to="/admin/providers" className="underline underline-offset-2">
              Providers
            </Link>
          </NoticeText>
        </Notice>
      ) : health && !health.embedding.ok ? (
        <Notice tone="danger" accent>
          <NoticeText>
            {currentName} can't embed right now: {health.embedding.error ?? "no embedding provider is available"}.
          </NoticeText>
        </Notice>
      ) : null}
      {answer?.custom ? (
        <Notice>
          <NoticeText>
            The config names a model by hand ({configured?.provider}
            {configured?.model ? `, ${configured.model}` : ""}). Pick a model below to use it instead.
          </NoticeText>
        </Notice>
      ) : null}
      {saved?.current?.status === "not-offered" ? (
        <Notice tone="warning" accent>
          <NoticeText>
            The saved model {saved.current.saved} is not one the catalogue lists for {providerLabel(saved)}. It is
            sent as written.
          </NoticeText>
        </Notice>
      ) : null}
      {loading && !purposes ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
        </div>
      ) : error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <ModelChoiceList
          label="Embedding models"
          groups={groups}
          selected={selectedChoice(answer)}
          automatic={{
            title: "Automatic",
            description: "The first connected provider that embeds, with its default model.",
            selected: selectedChoice(answer) === null && !answer?.custom,
          }}
          onPick={(choice) => void pick(choice)}
          saving={saving}
          empty={<>No provider that embeds is connected yet. Connect one under Admin &gt; Providers.</>}
          renderFooter={(choice) => (
            <ModelTestLine
              label={`Test ${choice.row.name}, ${providerLabel(choice.group)}`}
              state={tests[choiceKey(choice.group.provider, choice.row.id)]}
              disabledReason={choice.group.usable ? undefined : (choice.group.unusableText ?? NOT_USABLE_TEST_REASON)}
              onTest={() => void test(choice)}
            />
          )}
        />
      )}
    </section>
  );
}
