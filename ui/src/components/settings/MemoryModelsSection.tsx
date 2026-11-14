import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { useGateway, useGatewayStatus } from "@/gateway/hooks";
import { type PurposeAnswer, useModelPurposes } from "@/gateway/modelPurposesApi";
import type { EmbeddingIndexAtStake, EmbeddingModelRef } from "@/gateway/kindLists";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { testEmbeddingModel } from "@/components/settings/model-lists/embedding-model-test";
import { ModelTestLine, type ModelTestState } from "@/components/settings/model-lists/ModelTestLine";
import { listRowProviderTitle, unusableText } from "@/components/settings/model-lists/purposes";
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
import { Button } from "@/components/ui/button";
import { Notice, NoticeText } from "@/components/ui/notice";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { toast } from "sonner";

// Embedding Models: the model a new search index is built on, as two lists (routable model lists plan, phase 7, the
// bound kinds). The upper list is the order: the first model that can serve is the one a NEW index is built on. An index
// that is built is bound to the model that made its vectors, and never moves by itself: not when another row becomes the
// first, not when a provider is connected or switched off, and not when indexing fails (the old "fallback" setting is
// gone). Moving another row to the top asks first, since it rebuilds the index on that model; a plain warning says it bills
// the provider and that search is blind until it finishes. Rows and the order are the runtime's (`models.purposes`,
// `embedding`: `lists`); what each agent's index is built on is `memory.embedding.indexes`, and a rebuild is the
// operator's confirmed `memory.embedding.rebuild`. A write is `routing.kind.set` (embeddings is its kind `embedding`).
//
// What reads the index (traced 2026-09-25): only the runtime's built-in index, which nothing in an agent's ordinary work
// uses. Player One switches the memory_search tools off, and agents search through Fold, which embeds on its own server.
// So the page claims no more than the index.
//
// Each row carries a Test button: one tiny embedding request to that model on its provider's connection
// (`embedding.probe`), answered with the model, the vector's length and the time, or the reason it could not embed. A test
// writes nothing.
//
// FOLLOW-UP: the health line makes one paid embed call on every page load (`doctor.memory.status` probes the model with
// "ping"). A check the operator asks for, or a cached answer, would cost less.

type EmbeddingHealth = {
  /** The model the runtime embeds with now, as it resolves the setting. */
  model?: string;
  /**
   * `unavailable`: why there is no embedding provider, as a value. Memory search embeds on a provider's connection only,
   * so each reason is fixed on Providers.
   */
  embedding: { ok: boolean; error?: string; unavailable?: { reason: string; provider?: string } };
};

/** One agent's memory index, as `memory.embedding.indexes` answers. */
type IndexState = {
  agentId: string;
  built: EmbeddingModelRef | null;
  wants: EmbeddingModelRef | null;
  /** The agent names its own embedding model, so the list does not decide it. */
  own: boolean;
  state: "none" | "current" | "differs" | "rebuilding";
  lastError?: string;
};

const EMBEDDING_MODELS_ASSIST_DEF = defineAssist({
  id: "settings-memory-models",
  title: "Embedding Models",
  coverage: {
    level: "partial",
    notes:
      "The assistant can explain embedding models and recommend one; the order of the embedding models is the operator's " +
      "choice on this page, a rebuild of a search index on another model is the operator's confirmation, and Test checks " +
      "that a model embeds right now.",
  },
  summary:
    "Admin → Embedding Models: the model a new search index is built on, in two lists. The first model that can serve is " +
    "the one a new index uses. An index that is built stays on its model and never moves by itself, whatever the order " +
    "says, and an indexing error never rebuilds it on another model. Moving another model to the top asks first, because " +
    "it rebuilds the index on that model, bills the provider and leaves search blind until it finishes. Each model " +
    "has a Test button that sends it one tiny request and shows the model, the vector's length and the time, or why it " +
    "could not embed.",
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

/** The model as the page names it: the catalogue's name for the row, else its id. */
function modelName(answer: PurposeAnswer | undefined, ref: EmbeddingModelRef | null): string {
  if (!ref) return "no model";
  const provider = answer?.providers.find((entry) => entry.provider === ref.provider || entry.settingId === ref.provider);
  return provider?.rows.find((row) => row.id === ref.model)?.name ?? ref.model;
}

function agentNames(agents: ReadonlyArray<{ agentId: string }>): string {
  const names = agents.map((entry) => entry.agentId);
  return names.length > 2 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join(" and ");
}

function useEmbeddingState() {
  const gw = useGateway();
  const { status } = useGatewayStatus();
  const [health, setHealth] = useState<EmbeddingHealth | null>(null);
  const [indexes, setIndexes] = useState<IndexState[]>([]);

  const loadIndexes = useCallback(async () => {
    if (status !== "connected") return;
    const res = await gw.request("memory.embedding.indexes", {});
    if (res.ok) setIndexes(((res.payload as { indexes?: IndexState[] } | undefined)?.indexes ?? []) as IndexState[]);
  }, [gw, status]);

  const load = useCallback(async () => {
    if (status !== "connected") return;
    const [healthRes] = await Promise.all([gw.request("doctor.memory.status", {}), loadIndexes()]);
    if (healthRes.ok) setHealth(healthRes.payload as EmbeddingHealth);
  }, [gw, status, loadIndexes]);

  useEffect(() => {
    void load();
  }, [load]);

  const running = indexes.some((entry) => entry.state === "rebuilding");
  // A rebuild runs in the background: the page reads the indexes again until it is done (not the health line, which is a paid call).
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => void loadIndexes(), 4000);
    return () => window.clearInterval(timer);
  }, [running, loadIndexes]);

  return { health, indexes, reload: load };
}

/** What the operator confirms: the models, the agents, the bill and the blind search, in plain words. */
function RebuildDialog({
  open,
  indexes,
  answer,
  onAnswer,
}: {
  open: boolean;
  indexes: Array<Pick<EmbeddingIndexAtStake, "agentId" | "built" | "wants">>;
  answer: PurposeAnswer | undefined;
  onAnswer: (yes: boolean) => void;
}) {
  const to = indexes[0]?.wants ?? null;
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onAnswer(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Rebuild the search index on {modelName(answer, to)}?</AlertDialogTitle>
          <AlertDialogDescription>
            The search index of {agentNames(indexes)} is built on{" "}
            {indexes.map((entry) => modelName(answer, entry.built)).join(", ")}. Moving it embeds every file again with{" "}
            {modelName(answer, to)}, which bills the provider for all of it. Search is blind until the rebuild
            finishes. An index never moves model any other way.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => onAnswer(false)}>Keep the current model</AlertDialogCancel>
          <AlertDialogAction onClick={() => onAnswer(true)}>Rebuild on {modelName(answer, to)}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** An index that is on another model than the list leads with, or is being rebuilt, or whose rebuild failed. */
function IndexNotices({
  indexes,
  answer,
  busy,
  onRebuild,
}: {
  indexes: IndexState[];
  answer: PurposeAnswer | undefined;
  busy: boolean;
  onRebuild: (entry: IndexState) => void;
}) {
  const rebuilding = indexes.filter((entry) => entry.state === "rebuilding");
  const differing = indexes.filter((entry) => entry.state === "differs");
  return (
    <>
      {rebuilding.length > 0 ? (
        <Notice tone="info" accent>
          <NoticeText>
            <Loader2 className="mr-1 inline h-3.5 w-3.5 animate-spin" aria-hidden />
            Rebuilding the search index of {agentNames(rebuilding)} on {modelName(answer, rebuilding[0].wants)}. Search
            is blind until it finishes.
          </NoticeText>
        </Notice>
      ) : null}
      {differing.map((entry) => (
        <Notice key={entry.agentId} tone="warning" accent data-index-differs={entry.agentId}>
          <NoticeText>
            The search index of {entry.agentId} is built on {modelName(answer, entry.built)}, and{" "}
            {entry.own ? "its own setting asks for" : "this list leads with"} {modelName(answer, entry.wants)}. It stays on{" "}
            {modelName(answer, entry.built)} until you rebuild it.
            {entry.lastError ? ` The last rebuild failed: ${entry.lastError}` : ""}
          </NoticeText>
          <div className="mt-2">
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onRebuild(entry)}>
              Rebuild on {modelName(answer, entry.wants)}…
            </Button>
          </div>
        </Notice>
      ))}
    </>
  );
}

export function MemoryModelsSection() {
  useAssistDefinition(EMBEDDING_MODELS_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  const { health, indexes, reload } = useEmbeddingState();
  // Each row's last Test, by its key.
  const [tests, setTests] = useState<Record<string, ModelTestState>>({});
  // The asking: the indexes a write or a rebuild would move, and the answer the dialog gives back.
  const [asking, setAsking] = useState<{
    indexes: Array<Pick<EmbeddingIndexAtStake, "agentId" | "built" | "wants">>;
    resolve: (yes: boolean) => void;
  } | null>(null);
  const [rebuilding, setRebuilding] = useState(false);

  const answer = purposes?.purposes.embedding;
  // The first model that can serve, which a new index is built on, for the line that says it cannot embed.
  const placedFirst = answer?.lists?.routable.find((row) => row.usable);

  const ask = useCallback(
    (at: Array<Pick<EmbeddingIndexAtStake, "agentId" | "built" | "wants">>) =>
      new Promise<boolean>((resolve) => setAsking({ indexes: at, resolve })),
    [],
  );
  const answerDialog = useCallback(
    (yes: boolean) => {
      asking?.resolve(yes);
      setAsking(null);
    },
    [asking],
  );

  const rebuild = useCallback(
    async (entry: IndexState) => {
      if (!entry.wants || !(await ask([entry]))) return;
      setRebuilding(true);
      try {
        // The index and the model the dialog showed: the runtime refuses if either has moved on since.
        const res = await gw.request("memory.embedding.rebuild", {
          confirmed: true,
          agentId: entry.agentId,
          provider: entry.wants.provider,
          model: entry.wants.model,
        });
        if (!res.ok) throw new Error(res.error?.message ?? "The rebuild did not start");
        await reload();
      } catch (err) {
        toast.error(`Couldn't start the rebuild: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setRebuilding(false);
      }
    },
    [ask, gw, reload],
  );

  const test = useCallback(
    async (key: string, provider: string, model: string) => {
      setTests((prev) => ({ ...prev, [key]: { status: "testing" } }));
      const outcome = await testEmbeddingModel(gw, provider, model);
      setTests((prev) => ({ ...prev, [key]: outcome }));
    },
    [gw],
  );

  return (
    <section className="space-y-4" aria-label="Embedding models">
      <p className="text-sm text-muted-foreground">
        The first model that can serve is the one a new search index is built on. An index that is built stays on its model:
        it never moves when another model becomes the first, when a provider connects or goes, or when indexing fails.
        Agents with their own embedding setting keep theirs.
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
            {placedFirst?.name ?? health.model ?? "The embedding model"} can't embed right now: {health.embedding.error ?? "no embedding provider is available"}.
          </NoticeText>
        </Notice>
      ) : null}
      <IndexNotices indexes={indexes} answer={answer} busy={rebuilding} onRebuild={(entry) => void rebuild(entry)} />
      {loading && !purposes ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
        </div>
      ) : error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <KindLists
          kind="embedding"
          lists={answer?.lists}
          refresh={async () => {
            await refresh();
            await reload();
          }}
          what="the embedding models"
          routableHint="The first model that can serve is the one a new search index is built on. A model that cannot serve is passed over for a new index only: an index that is built stays on its model."
          notRoutableHint="Never the model of a new index by itself. Moving one up to the first place asks before it rebuilds the index."
          routableEmpty={<>No provider that embeds is connected yet. Connect one under Admin &gt; Providers.</>}
          confirmWrite={(need) => ask(need.indexes)}
          renderFooter={(row) => {
            // A model written by hand (a local file, Ollama) has no catalogue row to test.
            const entry = answer?.providers.find((candidate) => candidate.provider === row.provider);
            if (!entry?.default || !row.id) return null;
            const id = row.id;
            return (
              <ModelTestLine
                label={`Test ${row.name}, ${listRowProviderTitle(row)}`}
                state={tests[row.key]}
                disabledReason={row.usable ? undefined : row.ignored ? undefined : unusableText(row.reason)}
                onTest={() => void test(row.key, row.settingId ?? row.provider, id)}
              />
            );
          }}
        />
      )}
      <RebuildDialog open={asking !== null} indexes={asking?.indexes ?? []} answer={answer} onAnswer={answerDialog} />
    </section>
  );
}
