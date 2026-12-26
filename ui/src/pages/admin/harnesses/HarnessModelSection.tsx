import { useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { modelListsEqual } from "@/components/model-routing";
import { SECTION_LIST_CLASS, SectionHeader } from "@/components/SectionHeader";
import { ADMIN_ACTION_BUTTON_CLASS } from "@/components/settings/AdminSettingRow";
import { Button } from "@/components/ui/button";
import { inlineChain, type HarnessPoolView } from "@/gateway/harnessPool";
import { useRoutingApi } from "@/gateway/routing";
import { useConnectedModels } from "@/monitors/hooks";
import { harnessLabel, ruleUseLine } from "./model";

/**
 * The harness's model, which is its rule's model chain: the first model is what the harness runs on, and each model's
 * provider brings its accounts into the pool. It is the routing list the agent page's Models tab draws, saved into the
 * rule `harnesses.pool.get` names (or a new one) through the ordinary routing write. A rule that picks its models some
 * other way (a named list, a role, Auto) is read here and edited in Advanced Routing.
 */
export function HarnessModelSection({
  view,
  onSave,
}: {
  view: HarnessPoolView;
  /** Writes the chain into the rule; resolves once the page has read it back, and throws when the write fails. */
  onSave: (models: string[]) => Promise<void>;
}) {
  const routingApi = useRoutingApi();
  const { models, providers } = useConnectedModels();
  const name = harnessLabel(view.harness);
  const server = inlineChain(view.rule);
  const serverKey = `${view.harness}|${JSON.stringify(server)}`;
  // The draft starts from the rule's chain and starts again whenever the rule's chain, or the harness, changes.
  const [seeded, setSeeded] = useState(serverKey);
  const [chain, setChain] = useState<string[]>(server ?? []);
  const [saving, setSaving] = useState(false);
  if (seeded !== serverKey) {
    setSeeded(serverKey);
    setChain(server ?? []);
  }

  if (server === null && view.rule) {
    const line = ruleUseLine(view.rule.use);
    return (
      <section aria-labelledby="harness-model-heading" data-harness-model className="space-y-4">
        <SectionHeader
          headingId="harness-model-heading"
          title="Model"
          testId="harness-model-header"
          description={`The model ${name} runs on.`}
        />
        <div className={SECTION_LIST_CLASS}>
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 px-4 py-4 sm:px-5">
            <p className="min-w-0 flex-1 basis-60 text-sm text-muted-foreground">
              The rule for {name} {line ?? "picks its models in its own way"}. Change it in Advanced Routing.
            </p>
            <Button asChild variant="outline" size="sm" className={ADMIN_ACTION_BUTTON_CLASS}>
              <Link to="/admin/routing?section=rules">Open Advanced Routing</Link>
            </Button>
          </div>
        </div>
      </section>
    );
  }

  const dirty = !modelListsEqual(chain, server ?? []);
  const apply = async () => {
    setSaving(true);
    try {
      await onSave(chain);
    } catch {
      // The page has already said what went wrong; the draft stays so it can be tried again.
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby="harness-model-heading" data-harness-model>
      <ModelRoutingEditor
        modelList={chain}
        onChange={setChain}
        connectedModels={models}
        connectedProviders={providers}
        saving={saving}
        showActions
        isDirty={dirty}
        onApply={() => void apply()}
        onDiscard={() => setChain(server ?? [])}
        chainKind="rule"
        // A harness fails over between accounts (the pool above), so the list's "no automatic failover" would be wrong here.
        showNoFailoverNotice={false}
        addLabel="Add a model"
        onSetSwitch={async (modelKey, value, asked) => {
          try {
            await routingApi.setModelSwitch(modelKey, value, "chat", asked);
            return true;
          } catch (error) {
            toast.error(`Couldn't change the model's switch: ${error instanceof Error ? error.message : String(error)}`);
            return false;
          }
        }}
        header={({ addModel }) => (
          <SectionHeader
            headingId="harness-model-heading"
            title="Model"
            testId="harness-model-header"
            description={`The first model is what ${name} runs on. The accounts above that belong to a model's provider are the ones that serve it.${
              view.rule ? "" : ` Until you choose one, ${name} runs on its default model.`
            }`}
            actions={addModel}
          />
        )}
      />
    </section>
  );
}
