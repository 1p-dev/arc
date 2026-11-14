import { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { useGateway } from "@/gateway/hooks";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import type { EmbeddingIndexAtStake } from "@/gateway/kindLists";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { testEmbeddingModel } from "@/components/settings/model-lists/embedding-model-test";
import type { ModelTestState } from "@/components/settings/model-lists/model-test";
import { listRowProviderTitle } from "@/components/settings/model-lists/purposes";
import { TestButton, TestResult } from "@/components/routing-list/TestControl";
import { testAnswered } from "@/components/routing-list/test-state";
import { CHIP_BASE, CHIP_NEUTRAL } from "@/components/chat/model-picker/pickerStyles";
import { RebuildDialog, SearchIndexesCard } from "@/components/settings/embedding-indexes";
import { textOnlyNotice } from "@/components/settings/embedding-index-words";
import { agentNames, builtOn, useEmbeddingState, type IndexState } from "@/components/settings/embedding-index-state";
import { cn } from "@/lib/utils";
import { Notice, NoticeText } from "@/components/ui/notice";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Embedding Models: the model a new search index is built on, on the routing list (routable model lists plan, phase 7,
// the bound kinds; the routing experience, section 05, frame 3). One line says the rule; at most one notice says when
// search has no model to embed with; one Search indexes card gives each agent's index, the model it is built on, its
// state and "Rebuild…" (Frank, 2026-11-14: "this is all messy and repetitive"). "Right now" names the model a new index
// would be built on. The upper list is the order: the first model that can serve is the one a NEW index is built on, and the row an
// index is built on says "Built on this". An index
// that is built is bound to the model that made its vectors, and never moves by itself: not when another row becomes the
// first, not when a provider is connected or switched off, and not when indexing fails (the old "fallback" setting is
// gone). Moving another row to the top asks first, since it rebuilds the index on that model; a plain warning says it bills
// the provider and that search is blind until it finishes. Rows and the order are the runtime's (`models.purposes`,
// `embedding`: `lists`); what each agent's index is built on is `memory.embedding.indexes`, and a rebuild is the
// operator's confirmed `memory.embedding.rebuild`. A drag writes the order and a move across the line one switch
// (`KindLists`, kind `embedding`); either is refused until the operator confirms when it would move an index. A provider
// that was never connected has no row.
//
// What reads the index (traced 2026-09-25): only the runtime's built-in index, which nothing in an agent's ordinary work
// uses. Player One switches the memory_search tools off, and agents search through Fold, which embeds on its own server.
// So the page claims no more than the index.
//
// Each row that can serve carries a quiet Test in its controls: one tiny embedding request to that model on its provider's
// connection (`embedding.probe`), answered on the row's status line with the model, the vector's length and the time, or
// the reason it could not embed. A test writes nothing.
//
// FOLLOW-UP: the health line makes one paid embed call on every page load (`doctor.memory.status` probes the model with
// "ping"). A check the operator asks for, or a cached answer, would cost less.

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
    "Admin → Embedding Models: the model a new search index is built on. Right now names it. Used automatically is " +
    "the order: the first model that can serve is the one a new index uses, and the row an index is built on says " +
    "Built on this. An index that is built stays on its model and never moves by itself, whatever the order " +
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

  // At most one notice, and only when the operator must act: search has no model to embed with.
  const textOnly = textOnlyNotice(health);

  return (
    <section className="space-y-6" aria-label="Embedding models">
      <p className="text-sm text-muted-foreground">
        A new search index is built on the first model that can serve. Built indexes stay on their model until you rebuild
        them.
      </p>
      {textOnly ? (
        <Notice tone="warning" accent data-text-only-notice>
          <NoticeText>
            {textOnly}{" "}
            <Link to="/admin/accounts" className="underline underline-offset-2">
              Open Accounts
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
      <SearchIndexesCard indexes={indexes} answer={answer} busy={rebuilding} onRebuild={(entry) => void rebuild(entry)} />
      {error && !purposes ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : (
        <KindLists
          kind="embedding"
          lists={answer?.lists}
          loading={loading && !purposes}
          refresh={async () => {
            await refresh();
            await reload();
          }}
          what="the embedding models"
          use="The search index"
          label="Embedding models"
          automaticHint="The first that can serve is the one a new search index is built on."
          pickedHint="Never the model of a new index by itself. Moving one up to the first place asks before it rebuilds the index."
          automaticEmpty={<>No provider that embeds is connected yet. Connect one under Admin &gt; Accounts.</>}
          rightNowEmpty="Nothing can build a new index. Connect a provider that embeds, or move a model up."
          confirmWrite={(need) => ask(need.indexes)}
          renderControls={(row) => {
            const agents = builtOn(indexes, row);
            // A model written by hand (a local file, Ollama) has no catalogue row to test, and a row whose account
            // cannot serve has no Test: its status line already says why.
            const entry = answer?.providers.find((candidate) => candidate.provider === row.provider);
            const id = row.id;
            const testable = Boolean(entry?.default && id) && (row.usable || row.ignored);
            return (
              <>
                {agents.length > 0 ? (
                  <span className={cn(CHIP_BASE, CHIP_NEUTRAL)} title={`The search index of ${agentNames(agents.map((agentId) => ({ agentId })))} is built on it`} data-built-on={row.key}>
                    Built on this
                  </span>
                ) : null}
                {testable && id ? (
                  <TestButton
                    label={`Test ${row.name}, ${listRowProviderTitle(row)}`}
                    state={tests[row.key]}
                    onTest={() => void test(row.key, row.settingId ?? row.provider, id)}
                  />
                ) : null}
              </>
            );
          }}
          renderStatus={(row) => {
            const state = tests[row.key];
            return testAnswered(state) ? <TestResult state={state} /> : null;
          }}
        />
      )}
      <RebuildDialog open={asking !== null} indexes={asking?.indexes ?? []} answer={answer} onAnswer={answerDialog} />
    </section>
  );
}
