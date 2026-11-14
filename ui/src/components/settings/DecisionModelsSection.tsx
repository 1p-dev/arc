import { useCallback, useState } from "react";
import { Loader2 } from "lucide-react";
import { useGateway } from "@/gateway/hooks";
import { type PurposeListRow, useModelPurposes } from "@/gateway/modelPurposesApi";
import { KindLists, listRowProviderTitle } from "@/components/settings/model-lists/KindLists";
import { testDecisionModel } from "@/components/settings/model-lists/decision-model-test";
import { ModelTestLine, type ModelTestState } from "@/components/settings/model-lists/ModelTestLine";
import { unusableText } from "@/components/settings/model-lists/purposes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";
import { Notice, NoticeText } from "@/components/ui/notice";

// Admin > Decision Models: the models the decide tool answers with when a call
// names none, as two lists (routable model lists plan, phase 4). The upper list
// is the order the judge tries them in: the first model that can serve answers,
// and the next takes over when it fails. The lower list is never picked by
// itself, and still answers a call that names its model. Rows and the order are
// the runtime's (`models.purposes`, `judgement`: `lists`); a move writes both
// lists (`routing.kind.set`), and Reset returns the catalogue's order. A switched
// off provider or an ignored model is passed over, and says so.
//
// Each row carries a Test button: one real yes-or-no question to that model
// through the judge's own path (`judge.probe`), answered with the reply and the
// time, or the reason it could not answer. A test writes nothing.

const NEEDS_PROVIDER = "Needs a decision model provider connected under Admin > Providers.";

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
    "none, in two lists. The routable list is the order the judge tries them in: the first model that can " +
    "serve answers, and the next takes over when it fails. The Not routable list is never picked by itself. " +
    "Rows whose provider cannot serve are greyed with the reason. A call that pins a model still wins. Each " +
    "model has a Test button that sends it one real question and shows the reply and the time, or why it " +
    "could not answer.",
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
  const lists = purposes?.purposes.judgement.lists;
  const anyRow = (lists?.routable.length ?? 0) + (lists?.notRoutable.length ?? 0) > 0;
  const serves = lists?.routable.some((row) => row.usable) ?? false;

  const test = useCallback(
    async (row: PurposeListRow) => {
      setTests((prev) => ({ ...prev, [row.key]: { status: "testing" } }));
      const outcome = await testDecisionModel(gw, row.provider, row.id ?? "");
      setTests((prev) => ({ ...prev, [row.key]: outcome }));
    },
    [gw],
  );

  if (loading && !purposes) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading models…
      </div>
    );
  }
  if (error && !purposes) {
    return <p className="text-sm text-destructive">{error}</p>;
  }

  return (
    <section className="space-y-4" aria-labelledby="decision-models-heading">
      <div>
        <h2 id="decision-models-heading" className="text-lg font-semibold">
          Decision models
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          The models your agents and automations ask typed questions about a piece of text (which option fits, where
          it sits on a scale, whether a statement is true), answered with probabilities in well under a second. The
          first model in the routable list that can serve answers, and the next one does when it fails. A call that
          names its own model still uses that one.
        </p>
      </div>
      {!anyRow || !serves ? (
        <Notice>
          <NoticeText>{NEEDS_PROVIDER}</NoticeText>
        </Notice>
      ) : null}
      <KindLists
        kind="judgement"
        lists={lists}
        refresh={refresh}
        what="the decision models"
        routableHint="Tried first to last. The first model that can serve answers, and the next one takes over when it fails."
        notRoutableHint="Never picked by itself or as a failover. Still answers a call that names it."
        renderFooter={(row) => (
          <ModelTestLine
            label={`Test ${row.name}, ${listRowProviderTitle(row)}`}
            state={tests[row.key]}
            disabledReason={row.usable ? undefined : row.ignored ? undefined : unusableText(row.reason)}
            onTest={() => void test(row)}
          />
        )}
      />
    </section>
  );
}
