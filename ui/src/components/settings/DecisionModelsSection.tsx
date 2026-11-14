import { useCallback, useState } from "react";
import { useGateway } from "@/gateway/hooks";
import { type PurposeListRow, useModelPurposes } from "@/gateway/modelPurposesApi";
import { KindLists } from "@/components/settings/model-lists/KindLists";
import { testDecisionModel } from "@/components/settings/model-lists/decision-model-test";
import { ModelTestLine, type ModelTestState } from "@/components/settings/model-lists/ModelTestLine";
import { listRowProviderTitle, unusableText } from "@/components/settings/model-lists/purposes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Admin > Decision Models: the models the decide tool answers with when a call
// names none, on the routing list (the routing experience, section 05, frame 3):
// "Right now", then the models used automatically in the order the judge tries
// them, the line, and the models used only when a call names them. Rows, places
// and order are the runtime's (`models.purposes`, `judgement`: `lists`); a drag
// writes the order and a move across the line one model's switch (`KindLists`).
// A provider that was never connected has no row.
//
// Each row carries a Test line: one real yes-or-no question to that model
// through the judge's own path (`judge.probe`), answered with the reply and the
// time, or the reason it could not answer. A test writes nothing.

const DECISION_ASSIST_DEF = defineAssist({
  id: "settings-decision-models",
  title: "Decision Models",
  coverage: {
    level: "partial",
    notes:
      "The assistant calls decision models with the decide tool and can explain them; ordering the decision " +
      "models on this page is the operator's choice, and Test checks that a model answers right now.",
  },
  summary:
    "Admin → Decision Models: the models the decide tool answers typed questions with when a call names " +
    "none. Right now names the model that would answer now and the one that takes over. Used automatically " +
    "is the order the judge tries them in: the first model that can serve answers, and the next takes over " +
    "when it fails. Only when you pick it is never used by itself. A provider that was never connected has " +
    "no row; a row whose account cannot serve is greyed with the fix. A call that pins a model still wins. " +
    "Each model has a Test button that sends it one real question and shows the reply and the time, or why " +
    "it could not answer.",
  skills: ["ui-decision-models"],
  panel: {
    autoOpen: true,
    title: "Decision Models",
    placeholder: "Ask about decision models…",
    greeting: "I can explain what a decision model does, and which one your agents' judge calls use.",
  },
  prompts: [
    {
      id: "explain-decision-models",
      label: "What is a decision model?",
      prompt:
        "Explain decision models: what the decide tool asks them, when an agent or a flow would use one instead of " +
        "reasoning itself, and which model my installation uses.",
    },
  ],
});

export function DecisionModelsSection() {
  useAssistDefinition(DECISION_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  // Each row's last Test, by `provider/model`.
  const [tests, setTests] = useState<Record<string, ModelTestState>>({});

  const test = useCallback(
    async (row: PurposeListRow) => {
      setTests((prev) => ({ ...prev, [row.key]: { status: "testing" } }));
      const outcome = await testDecisionModel(gw, row.provider, row.id ?? "");
      setTests((prev) => ({ ...prev, [row.key]: outcome }));
    },
    [gw],
  );

  if (error && !purposes) {
    return <p className="text-sm text-destructive">{error}</p>;
  }

  return (
    <section className="space-y-6" aria-label="Decision models">
      <KindLists
        kind="judgement"
        lists={purposes?.purposes.judgement.lists}
        loading={loading && !purposes}
        refresh={refresh}
        what="the decision models"
        use="Decisions"
        label="Decision models"
        rightNowEmpty="Nothing answers right now. Connect a provider that answers decisions on the Providers page, or move a model up."
        renderFooter={(row) => (
          <ModelTestLine
            label={`Test ${row.name}, ${listRowProviderTitle(row)}`}
            state={tests[row.key]}
            disabledReason={row.usable || row.ignored ? undefined : unusableText(row.reason)}
            onTest={() => void test(row)}
          />
        )}
      />
    </section>
  );
}
