import { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { useGateway } from "@/gateway/hooks";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { ListScopeNote } from "@/components/settings/ListScopeNote";
import { testEmbeddingModel } from "@/components/settings/model-lists/embedding-model-test";
import type { ModelTestState } from "@/components/settings/model-lists/model-test";
import { listRowProviderTitle } from "@/components/settings/model-lists/purposes";
import { activeBillingMeaningIndexRow, meaningIndexTurnOffNote } from "@/components/routing-list/copy";
import { TestButton, TestResult } from "@/components/routing-list/TestControl";
import { testAnswered } from "@/components/routing-list/test-state";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Embedding Models: the order of the embedding models, on the routing list (routable model lists plan, phase 7; the
// routing experience, section 05, frame 3). Whatever in Player One turns text into vectors takes the first model that
// can serve, and an index it builds keeps the model it was built on (runtime/src/embeddings/binding.ts). Rows and the
// order are the runtime's (`models.purposes`, `embedding`: `lists`); a drag writes the order and a move across the line
// one switch (`KindLists`, kind `embedding`). A provider that was never connected has no row.
//
// The per-agent memory index this page used to order models for was removed on 2026-11-15, with its Search indexes card
// and rebuilds. The order now serves the agents' `embeddings` tool, and "Search chats by meaning", which starts on the
// first model here and then stays on it. Its switch, progress and rebuild live on its own page under Admin › Memory
// (`/admin/chat-meaning`, pages/admin/AdminChatMeaning.tsx); this page keeps one line linking there
// (private-repo/1p/plans/semantic-chat-search).
//
// Each row that can serve carries a quiet Test in its controls: one tiny embedding request to that model on its provider's
// connection (`embedding.probe`), answered on the row's status line with the model, the vector's length and the time, or
// the reason it could not embed. A test writes nothing.

const EMBEDDING_MODELS_ASSIST_DEF = defineAssist({
  id: "settings-memory-models",
  title: "Memory search",
  coverage: {
    level: "partial",
    notes:
      "The assistant can explain embedding models and recommend one; the order of the embedding models is the operator's " +
      "choice on this page, and Test checks that a model embeds right now.",
  },
  summary:
    "Admin → Routing & Models → Other Uses → Memory search: the order of the embedding models. Right now names the model in use. Used " +
    "automatically is the order: the agents' embeddings tool takes the first model that can serve, and Search chats " +
    "by meaning starts on it, then keeps the model it was built on until the operator confirms a rebuild on its own " +
    "page (Admin → Memory → Search chats by meaning), which a line here links to. Each model has a Test button that " +
    "sends it one tiny request and shows the model, the vector's length and the time, or why it could not embed.",
  skills: ["ui-embedding-models"],
  panel: {
    autoOpen: true,
    title: "Memory search",
    placeholder: "Ask about embedding models…",
    greeting: "I can explain what an embedding model does, and how the ones you can pick here differ.",
  },
  prompts: [
    {
      id: "explain-embedding-model",
      label: "Should I change my embedding model?",
      prompt:
        "Explain what an embedding model does, how the ones I can pick here differ (cost, languages, what they " +
        "embed besides text), and what changing the first one would mean.",
    },
  ],
});

export function MemoryModelsSection() {
  useAssistDefinition(EMBEDDING_MODELS_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  // Each row's last Test, by its key.
  const [tests, setTests] = useState<Record<string, ModelTestState>>({});

  const answer = purposes?.purposes.embedding;
  const meaningIndexBelow = activeBillingMeaningIndexRow(answer?.lists) !== undefined;

  const test = useCallback(
    async (key: string, provider: string, model: string) => {
      setTests((prev) => ({ ...prev, [key]: { status: "testing" } }));
      const outcome = await testEmbeddingModel(gw, provider, model);
      setTests((prev) => ({ ...prev, [key]: outcome }));
    },
    [gw],
  );

  return (
    <section className="space-y-6" aria-label="Embedding models">
      <div className="space-y-1 text-sm text-muted-foreground">
        <p>The order of the embedding models. Agents' embeddings tool uses the first one that can serve.</p>
        <ListScopeNote scope="embedding-models">
          Anything already built with an embedding model keeps that model, whatever this order says.
        </ListScopeNote>
        <p data-chat-meaning-link>
          Search chats by meaning starts on the first model here.{" "}
          <Link
            to="/admin/chat-meaning"
            className="font-medium text-foreground underline-offset-4 hover:underline focus-visible:underline focus-visible:outline-none"
          >
            Manage it →
          </Link>
        </p>
      </div>
      <KindLists
        kind="embedding"
        lists={answer?.lists}
        loading={loading && !purposes}
        error={error}
        refresh={refresh}
          what="the embedding models"
          use="Memory search"
          label="Embedding models"
          automaticHint="The first that can serve is the one used."
          pickedHint={meaningIndexBelow ? "" : "Never used by itself."}
          automaticEmpty={<>No provider that embeds is connected yet. Connect one under Admin &gt; Accounts &amp; Pools.</>}
          rightNowEmpty="Nothing can embed right now. Connect a provider that embeds, or move a model up."
          turnOffNote={(row) =>
            row.meaningIndex
              ? meaningIndexTurnOffNote(Boolean(answer?.lists?.routable.some((other) => other.usable && other.key !== row.key)))
              : undefined
          }
          renderControls={(row) => {
            // A model written by hand (Ollama, a custom connection) has no catalogue row to test, and a row whose
            // account cannot serve has no Test: its status line already says why.
            const entry = answer?.providers.find((candidate) => candidate.provider === row.provider);
            const id = row.id;
            const testable = Boolean(entry?.default && id) && (row.usable || row.ignored);
            return testable && id ? (
              <TestButton
                label={`Test ${row.name}, ${listRowProviderTitle(row)}`}
                state={tests[row.key]}
                onTest={() => void test(row.key, row.settingId ?? row.provider, id)}
              />
            ) : null;
          }}
          renderStatus={(row) => {
            const state = tests[row.key];
            return testAnswered(state) ? <TestResult state={state} /> : null;
          }}
        />
    </section>
  );
}
