import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { resolveProviderFamily } from "@/components/modelProviders";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { useModelPurposes, type PurposeProvider, type PurposeRow } from "@/gateway/modelPurposesApi";
import { ModelChoiceList, type ModelChoicePick } from "@/components/settings/model-lists/ModelChoiceList";
import {
  patchConfig,
  purposeGroups,
  saveErrorText,
  savedProvider,
  selectedChoice,
  settingProviderId,
} from "@/components/settings/model-lists/purposes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Memory Models: the model memory search embeds your agents' memory with,
// `agents.defaults.memorySearch.{provider, model}`. Its rows, default and saved
// choice are the runtime's (`models.purposes`, `embedding`). A different model
// means a different vector space, so every agent's memory index is rebuilt:
// the page asks first, and says what the rebuild costs. Nothing here changes
// the setting on its own, so an index is never rebuilt by accident.

type MemoryIndexStatus = {
  agentId: string;
  provider?: string;
  model?: string;
  files?: number;
  chunks?: number;
  dims?: number;
  embedding: { ok: boolean; error?: string };
};

type MemorySearchConfig = {
  provider?: string;
  model?: string;
  outputDimensionality?: number;
};

type ConfigPayload = {
  config?: {
    agents?: {
      defaults?: { memorySearch?: MemorySearchConfig };
      list?: Array<{ id?: string; memorySearch?: MemorySearchConfig }>;
    };
  };
};

type Pending = { provider: PurposeProvider; row: PurposeRow } | "automatic";

const MEMORY_MODELS_ASSIST_DEF = defineAssist({
  id: "settings-memory-models",
  title: "Memory Models",
  coverage: {
    level: "partial",
    notes:
      "The assistant searches memory with its tools; choosing the embedding model is the operator's pick on this " +
      "page (one config setting), and changing it rebuilds every agent's memory index.",
  },
  summary:
    "Admin → Memory Models: pick the model memory search embeds with, from the embedding models of connected " +
    "providers (plus Automatic). A change asks first, because it rebuilds every agent's memory index: until the " +
    "rebuild finishes, memory search finds by keywords only.",
  skills: ["ui-memory-models"],
  panel: {
    autoOpen: true,
    title: "Memory Models",
    placeholder: "Ask about memory models…",
    greeting: "I can explain which model memory search uses, and what changing it would rebuild.",
  },
  prompts: [
    {
      id: "explain-memory-model",
      label: "Should I change my memory model?",
      prompt:
        "Explain the embedding model my memory search uses, what a different one would change, and what a " +
        "rebuild of the memory index costs me.",
    },
  ],
});

function providerLabel(provider: PurposeProvider): string {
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

function useMemoryState() {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [index, setIndex] = useState<MemoryIndexStatus | null>(null);
  const [config, setConfig] = useState<ConfigPayload["config"] | null>(null);

  const load = useCallback(async () => {
    if (status !== "connected") return;
    const [indexRes, configRes] = await Promise.all([
      gw.request("doctor.memory.status", {}),
      gw.request("config.get", {}),
    ]);
    if (indexRes.ok) setIndex(indexRes.payload as MemoryIndexStatus);
    if (configRes.ok) setConfig((configRes.payload as ConfigPayload).config ?? {});
  }, [gw, status]);

  useEffect(() => {
    void load();
  }, [load]);

  return { index, config, reload: load };
}

export function MemoryModelsSection() {
  useAssistDefinition(MEMORY_MODELS_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  const { index, config, reload } = useMemoryState();
  const [pending, setPending] = useState<Pending | null>(null);
  const [saving, setSaving] = useState<string | null>(null);

  const answer = purposes?.purposes.embedding;
  const groups = useMemo(() => {
    const all = purposeGroups(answer, { facts: embeddingFacts });
    return [...all.filter((group) => group.usable), ...all.filter((group) => !group.usable)];
  }, [answer]);
  const saved = savedProvider(answer);
  const configured = config?.agents?.defaults?.memorySearch;
  const ownSetting = (config?.agents?.list ?? []).filter(
    (agent) => agent.memorySearch?.provider !== undefined || agent.memorySearch?.model !== undefined,
  ).length;

  const pick = useCallback(
    (choice: ModelChoicePick | null) => {
      const current = selectedChoice(answer);
      const automaticNow = current === null && !answer?.custom;
      // Picking what is already in use changes nothing, so it asks nothing.
      if (!choice) {
        if (!automaticNow) setPending("automatic");
        return;
      }
      if (current?.provider === choice.group.provider && current.id === choice.row.id) return;
      const provider = answer?.providers.find((entry) => entry.provider === choice.group.provider);
      const row = provider?.rows.find((entry) => entry.id === choice.row.id);
      if (provider && row) setPending({ provider, row });
    },
    [answer],
  );

  const confirm = useCallback(async () => {
    if (!pending) return;
    const target = pending;
    setPending(null);
    setSaving(target === "automatic" ? "automatic" : `${target.provider.provider}/${target.row.id}`);
    try {
      const memorySearch =
        target === "automatic"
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
      toast.success(
        target === "automatic"
          ? "Memory search set to automatic. The memory index is being rebuilt."
          : `Memory search now embeds with ${target.row.name}. The memory index is being rebuilt.`,
      );
    } catch (err) {
      toast.error(saveErrorText("the memory model", err));
    } finally {
      setSaving(null);
    }
  }, [configured, gw, pending, refresh, reload]);

  const newDims =
    pending && pending !== "automatic"
      ? configured?.outputDimensionality !== undefined &&
        (pending.row.dimensionOptions ?? []).includes(configured.outputDimensionality)
        ? configured.outputDimensionality
        : pending.row.dimensions
      : undefined;

  return (
    <section className="space-y-4" aria-labelledby="memory-models-heading">
      <div>
        <h2 id="memory-models-heading" className="text-lg font-semibold">
          Memory search
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          The model memory search embeds your agents' memory notes with (each agent's MEMORY.md and memory files),
          so they can find them by meaning. Changing it rebuilds every agent's memory index. Agents with their own
          memory search setting keep theirs.
        </p>
      </div>
      {index ? <IndexLine index={index} /> : null}
      {answer?.custom ? (
        <p className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
          Memory search uses a model set by hand in the config ({configured?.provider}
          {configured?.model ? `, ${configured.model}` : ""}). Pick a model below to use it instead.
        </p>
      ) : null}
      {saved?.current?.status === "not-offered" ? (
        <p className="rounded-md border border-[hsl(var(--status-warn)/0.3)] p-3 text-xs text-[hsl(var(--status-warn))]">
          The saved model {saved.current.saved} is not one the catalogue lists for {providerLabel(saved)}. Memory
          search sends it as written.
        </p>
      ) : null}
      {loading && !purposes ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
        </div>
      ) : error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <ModelChoiceList
          label="Memory embedding models"
          groups={groups}
          selected={selectedChoice(answer)}
          automatic={{
            title: "Automatic",
            description: "The first connected provider that embeds, with its default model.",
            selected: selectedChoice(answer) === null && !answer?.custom,
          }}
          onPick={pick}
          saving={saving}
          empty={<>No provider that embeds is connected yet. Connect one under Admin &gt; Providers.</>}
        />
      )}
      <AlertDialog
        open={pending !== null}
        onOpenChange={(open) => {
          if (!open) setPending(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pending === "automatic"
                ? "Let memory search choose its model?"
                : pending
                  ? `Embed memory with ${pending.row.name}?`
                  : ""}
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm">
                <p>
                  Every agent's memory index is rebuilt with the new model.
                  {index?.chunks !== undefined
                    ? ` The main agent's memory holds ${index.chunks.toLocaleString("en-GB")} chunks from ${(index.files ?? 0).toLocaleString("en-GB")} files, and each is embedded again. Large memories can take a while.`
                    : " Large memories can take a while."}
                </p>
                <p>Until the rebuild finishes, memory search finds notes by their words only, not their meaning.</p>
                {newDims !== undefined && index?.dims !== undefined && newDims !== index.dims ? (
                  <p>
                    The new model's vectors have {newDims.toLocaleString("en-GB")} dimensions and the current index's
                    have {index.dims.toLocaleString("en-GB")}, so none of the current vectors can be kept.
                  </p>
                ) : null}
                {ownSetting > 0 ? (
                  <p>
                    {ownSetting === 1
                      ? "One agent has its own memory search setting and is not changed."
                      : `${ownSetting} agents have their own memory search setting and are not changed.`}
                  </p>
                ) : null}
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void confirm()}>Rebuild the index</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function IndexLine({ index }: { index: MemoryIndexStatus }) {
  if (!index.embedding.ok) {
    return (
      <p className="rounded-md border border-destructive/30 p-3 text-xs text-destructive">
        Memory search cannot embed right now: {index.embedding.error ?? "no embedding provider is available"}.
      </p>
    );
  }
  if (!index.model) return null;
  return (
    <p className="text-xs text-muted-foreground">
      The main agent's memory index is built with {index.model}
      {index.chunks !== undefined ? `: ${index.chunks.toLocaleString("en-GB")} chunks` : ""}
      {index.dims !== undefined ? `, ${index.dims.toLocaleString("en-GB")} dimensions` : ""}.
    </p>
  );
}
