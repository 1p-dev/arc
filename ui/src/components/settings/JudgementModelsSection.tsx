import { useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import { useGateway } from "@/gateway/hooks";
import { useModelPurposes } from "@/gateway/modelPurposesApi";
import { ModelChoiceList, type ModelChoicePick } from "@/components/settings/model-lists/ModelChoiceList";
import {
  choiceKey,
  patchConfig,
  purposeGroups,
  saveErrorText,
  savedProvider,
  selectedChoice,
} from "@/components/settings/model-lists/purposes";
import { defineAssist } from "@/site-assist/schema";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

// Admin > Judgement Models: the model the judge tool answers with when a
// call names none. Rows, defaults and the saved choice are the runtime's
// (`models.purposes`, `judgement`: the catalogue's judgement rows of the
// providers the judge can call). A pick writes `agents.defaults.judgementModel`
// (`provider/model`); Automatic clears it, so the judge takes the catalogue's
// leading judgement model of the first usable provider. The judge reads the
// pick only while its provider is connected and switched on.

const NEEDS_PROVIDER = "Needs a judgement provider connected under Admin > Providers.";
// Automatic takes the first usable provider's default; a provider whose models are all offered only by choice has none.
const AUTOMATIC_HAS_NONE =
  "Automatic has no judgement provider to use. Pick a model below to use it, or connect a judgement provider under Admin > Providers.";

const JUDGEMENT_ASSIST_DEF = defineAssist({
  id: "settings-judgement-models",
  title: "Judgement Models",
  coverage: {
    level: "partial",
    notes:
      "The assistant calls judgement models with the judge tool and can explain them; choosing the installation's " +
      "judgement model on this page is the operator's pick (one config setting).",
  },
  summary:
    "Admin → Judgement Models: the model the judge tool answers typed questions with when a call names " +
    "none, a group per judgement provider, or Automatic (the catalogue's lead). Providers not connected are " +
    "greyed out with the reason. A call that pins a model still wins.",
  skills: ["ui-judgement-models"],
  panel: {
    autoOpen: true,
    title: "Judgement Models",
    placeholder: "Ask about judgement models…",
    greeting: "I can explain what a judgement model does, and which one your agents' judge calls use.",
  },
  prompts: [
    {
      id: "explain-judgement-models",
      label: "What is a judgement model?",
      prompt:
        "Explain judgement models: what the judge tool asks them, when an agent or a flow would use one instead of " +
        "reasoning itself, and which model my installation uses.",
    },
  ],
});

export function JudgementModelsSection() {
  useAssistDefinition(JUDGEMENT_ASSIST_DEF, "tab");
  const gw = useGateway();
  const { purposes, loading, error, refresh } = useModelPurposes();
  const [saving, setSaving] = useState<string | null>(null);
  const answer = purposes?.purposes.judgement;
  const groups = useMemo(() => {
    const all = purposeGroups(answer);
    return [...all.filter((group) => group.usable), ...all.filter((group) => !group.usable)];
  }, [answer]);
  const saved = savedProvider(answer);
  const anyUsable = groups.some((group) => group.usable);
  const automaticRuns = groups.some((group) => group.usable && group.defaultId);

  const apply = useCallback(
    async (pick: ModelChoicePick | null) => {
      const ref = pick ? choiceKey(pick.group.provider, pick.row.id) : null;
      setSaving(ref ?? "automatic");
      try {
        await patchConfig(gw, { agents: { defaults: { judgementModel: ref } } });
        await refresh();
        toast.success(pick ? `Judgements will be made with ${pick.row.name}` : "Judgement model set to automatic");
      } catch (err) {
        toast.error(saveErrorText("the judgement model", err));
      } finally {
        setSaving(null);
      }
    },
    [gw, refresh],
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
    <section className="space-y-4" aria-labelledby="judgement-models-heading">
      <div>
        <h2 id="judgement-models-heading" className="text-lg font-semibold">
          Judgement model
        </h2>
        <p className="text-sm text-muted-foreground mt-1">
          The model your agents and automations ask typed questions about a piece of text (which option fits, where
          it sits on a scale, whether a statement is true), answered with probabilities in well under a second. A
          call that names its own model still uses that one.
        </p>
      </div>
      {groups.length > 0 && !automaticRuns ? (
        <p className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
          {anyUsable ? AUTOMATIC_HAS_NONE : NEEDS_PROVIDER}
        </p>
      ) : null}
      {saved?.current?.status === "replaced" ? (
        <p className="rounded-md border border-[hsl(var(--status-warn)/0.3)] p-3 text-xs text-[hsl(var(--status-warn))]">
          The saved model {saved.current.saved} was replaced by{" "}
          {saved.rows.find((row) => row.id === saved.current?.row)?.name ?? saved.current.row}, which is used instead.
        </p>
      ) : null}
      {saved?.current?.status === "not-offered" ? (
        <p className="rounded-md border border-[hsl(var(--status-warn)/0.3)] p-3 text-xs text-[hsl(var(--status-warn))]">
          The saved model {saved.current.saved} is not one the catalogue lists, so the judge may not use it. Pick one
          here, or choose Automatic.
        </p>
      ) : null}
      <ModelChoiceList
        label="Judgement models"
        groups={groups}
        selected={selectedChoice(answer)}
        automatic={{
          title: "Automatic",
          description: "The catalogue's leading judgement model, on the first judgement provider that is connected.",
          // A saved model the catalogue does not list is still sent, so Automatic is not what runs.
          selected: selectedChoice(answer) === null && saved?.current?.status !== "not-offered",
        }}
        onPick={(pick) => void apply(pick)}
        saving={saving}
        empty={<>{NEEDS_PROVIDER}</>}
      />
    </section>
  );
}
